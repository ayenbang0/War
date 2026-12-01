/**
 * net-session: lockstep session checks over an in-memory transport pair.
 *
 * tools/lockstep.ts proves one order stream run twice stays identical; this
 * proves the SESSION delivers that: two Worlds driven through LockstepSession
 * over a controllable-latency link stay hash-identical every tick, a stalled
 * peer blocks the barrier (and recovery heals it), corruption trips the hash
 * exchange, close surfaces onPeerLost, stale batches halt the session through
 * onError (never a throw out of the transport), other epochs' traffic is
 * dropped (rematches), a dropped and reconnected link resumes hash-identical,
 * and the army / ping / ticker helpers work.
 *
 * No network: MemoryLink holds every message until pump() runs, so latency,
 * holds, drops and closes are fully scripted. Only the ping and ticker checks
 * at the end use real timers. Exits non-zero on failure.
 */

import { World } from "../src/sim/world.ts";
import { hashWorld } from "../src/sim/hash.ts";
import { provingGround } from "../src/content/levels/proving-ground.ts";
import { UNIT_TYPES, type UnitTypeId } from "../src/content/unit-types.ts";
import { TILE_SIZE } from "../src/sim/terrain.ts";
import * as M from "../src/sim/math.ts";
import type { Order, OrderBody } from "../src/sim/orders.ts";
import {
  answerPings,
  DeploymentSession,
  inputDelayForRtt,
  LockstepSession,
  measureRtt,
  sendArmy,
  sendReady,
  sendSetup,
  waitForArmy,
  waitForReady,
  waitForSetup,
} from "../src/net/session.ts";
import { startTicker } from "../src/net/ticker.ts";
import type { Transport, TransportState, Unsubscribe, WireMessage } from "../src/net/transport.ts";

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
function add(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
}

// -- deterministic player brains (outside the sim, like real players) --------

function makeRand(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return (s >>> 0) / 4294967296;
  };
}

// -- in-memory transport pair -------------------------------------------------

class MemoryLink {
  now = 0;
  latency: () => number = () => 0;
  frozen = false;
  private pending: { at: number; seq: number; to: MemoryTransport; msg: WireMessage }[] = [];
  private seq = 0;
  private lastAt = new Map<MemoryTransport, number>();

  enqueue(from: MemoryTransport, to: MemoryTransport, msg: WireMessage): void {
    const earliest = this.now + this.latency();
    const prev = this.lastAt.get(from) ?? Number.NEGATIVE_INFINITY;
    const at = earliest < prev ? prev : earliest;
    this.lastAt.set(from, at);
    this.pending.push({ at, seq: this.seq++, to, msg });
  }

  /**
   * Lose everything in flight, both ways: what a dying data channel does to
   * the suffix it never delivered. What already arrived stays a prefix.
   */
  dropInFlight(): number {
    const lost = this.pending.length;
    this.pending = [];
    this.lastAt.clear();
    return lost;
  }

  /** Lose only what is in flight TO `to`: a one-way loss. */
  dropInFlightTo(to: MemoryTransport): number {
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => p.to !== to);
    return before - this.pending.length;
  }

  /** Deliver every due message in (at, seq) order: reliable and per-sender ordered. */
  pump(): number {
    if (this.frozen) return 0;
    this.pending.sort((a, b) => a.at - b.at || a.seq - b.seq);
    let n = 0;
    for (;;) {
      const i = this.pending.findIndex((p) => p.at <= this.now);
      if (i < 0) break;
      const found = this.pending[i];
      if (found === undefined) break;
      this.pending.splice(i, 1);
      n++;
      found.to.receive(found.msg);
    }
    return n;
  }
}

/**
 * One end of the link. Mirrors the Trystero transport's contract: while
 * `reconnecting`, sends queue and flush on comeBack(), then onReconnect fires;
 * expire() is the grace running out (onClose fires on this end).
 */
class MemoryTransport implements Transport {
  readonly selfId: string;
  readonly remoteId: string;
  state: TransportState = "open";
  reconnectDeadline: number | null = null;
  private peer: MemoryTransport | null = null;
  private readonly handlers = new Set<(msg: WireMessage) => void>();
  private readonly closers = new Set<() => void>();
  private readonly reconnecters = new Set<() => void>();
  private readonly queued: WireMessage[] = [];
  private done = false;
  private readonly link: MemoryLink;
  /** Every message delivered to this end, by type (to prove replays happened). */
  readonly received = new Map<string, number>();

  constructor(selfId: string, remoteId: string, link: MemoryLink) {
    this.selfId = selfId;
    this.remoteId = remoteId;
    this.link = link;
  }

  attach(peer: MemoryTransport): void {
    this.peer = peer;
  }

  send(msg: WireMessage): void {
    if (this.done) throw new Error("send on closed transport");
    if (this.peer === null) throw new Error("no peer attached");
    if (this.state === "reconnecting") {
      this.queued.push(msg);
      return;
    }
    this.link.enqueue(this, this.peer, msg);
  }

  onReconnect(handler: () => void): Unsubscribe {
    this.reconnecters.add(handler);
    return () => {
      this.reconnecters.delete(handler);
    };
  }

  /** The remote dropped (pair with link.dropInFlight()): sends queue from here. */
  goDown(deadline: number): void {
    this.state = "reconnecting";
    this.reconnectDeadline = deadline;
  }

  /** Re-paired: flush queued sends, then tell the subscribers. */
  comeBack(): void {
    this.state = "open";
    this.reconnectDeadline = null;
    for (const msg of this.queued.splice(0, this.queued.length)) this.send(msg);
    for (const h of [...this.reconnecters]) h();
  }

  /** The grace ran out on this end: gone for good. */
  expire(): void {
    if (this.done) return;
    this.done = true;
    this.state = "closed";
    this.reconnectDeadline = null;
    for (const h of [...this.closers]) h();
  }

  onMessage(handler: (msg: WireMessage) => void): Unsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  onClose(handler: () => void): Unsubscribe {
    this.closers.add(handler);
    return () => {
      this.closers.delete(handler);
    };
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.state = "closed";
    this.peer?.peerGone();
  }

  receive(msg: WireMessage): void {
    if (this.done) return;
    this.received.set(msg.t, (this.received.get(msg.t) ?? 0) + 1);
    for (const h of [...this.handlers]) h(msg);
  }

  peerGone(): void {
    if (this.done) return;
    this.state = "closed";
    for (const h of [...this.closers]) h();
  }
}

function makePair(): { link: MemoryLink; a: MemoryTransport; b: MemoryTransport } {
  const link = new MemoryLink();
  const a = new MemoryTransport("a", "b", link);
  const b = new MemoryTransport("b", "a", link);
  a.attach(b);
  b.attach(a);
  return { link, a, b };
}

// -- identical worlds, identical group ids ------------------------------------

const ARMY: readonly UnitTypeId[] = [
  "line", "line", "line", "archer", "archer",
  "skirmisher", "skirmisher", "horse", "guard", "scout",
];

function buildWorld(): World {
  const w = new World({
    seed: provingGround.seed,
    tilesWide: provingGround.tilesWide,
    tilesHigh: provingGround.tilesHigh,
    duration: 15 * 60,
    soldierCapacity: 2048,
    aiPlayers: [],
  });
  for (const zone of provingGround.deployment) {
    for (let i = 0; i < ARMY.length; i++) {
      const type = ARMY[i] as UnitTypeId;
      const bx = (zone.x + 3 + (i % 4) * 5) * TILE_SIZE;
      const by = (zone.y + 5 + ((i / 4) | 0) * 9) * TILE_SIZE;
      for (let k = 0; k < UNIT_TYPES[type].soldiers; k++) {
        w.spawnSoldier(
          zone.player, type,
          bx + (k % 5) * 14, by + ((k / 5) | 0) * 14,
          zone.player === 0 ? 0 : M.PI,
        );
      }
    }
  }
  return w;
}

/** Form four groups a side in a fixed order; both peers get the same ids. */
function formGroups(w: World): number[][] {
  const ids: number[][] = [[], []];
  for (const player of [0, 1]) {
    const men = w.soldiersOf(player);
    const per = Math.ceil(men.length / 4);
    for (let g = 0; g < 4; g++) {
      const slice = men.slice(g * per, (g + 1) * per);
      if (slice.length === 0) continue;
      const group = w.createGroup(player, slice);
      if (group) ids[player]?.push(group.id);
    }
  }
  return ids;
}

function scriptIssue(
  rand: () => number,
  session: LockstepSession,
  groups: number[][],
  player: number,
): void {
  const tick = session.world.tick;
  if (tick % 6 !== 0 && tick % 6 !== 3) return;
  const pool = groups[player] ?? [];
  if (pool.length === 0) return;
  const gid = pool[Math.floor(rand() * pool.length) % pool.length] as number;
  const g = session.world.groupById(gid);
  if (!g) return;
  const dx = (rand() - 0.5) * 1600;
  const dy = (rand() - 0.5) * 1600;
  const body: OrderBody = rand() < 0.6
    ? { kind: "move", squad: gid, path: [g.anchorX + dx, g.anchorY + dy] }
    : { kind: "hold", squad: gid, x: g.anchorX, y: g.anchorY, radius: 80 };
  session.issue(body);
}

/** Pump then step each side once; returns false once both reach target. */
function round(
  link: MemoryLink,
  sa: LockstepSession,
  sb: LockstepSession,
  target: number,
  hashesA: Map<number, string>,
  hashesB: Map<number, string>,
): boolean {
  link.now++;
  link.pump();
  let live = false;
  if (sa.world.tick < target) {
    live = true;
    if (sa.canAdvance()) {
      sa.step();
      hashesA.set(sa.world.tick, hashWorld(sa.world));
    }
  }
  if (sb.world.tick < target) {
    live = true;
    if (sb.canAdvance()) {
      sb.step();
      hashesB.set(sb.world.tick, hashWorld(sb.world));
    }
  }
  return live;
}

function checkHashesEqual(
  name: string,
  hashesA: Map<number, string>,
  hashesB: Map<number, string>,
  upto: number,
): void {
  // A missing hash means that peer never simulated the tick: same failure.
  let bad = -1;
  for (let t = 1; t <= upto; t++) {
    if (hashesA.get(t) !== hashesB.get(t)) {
      bad = t;
      break;
    }
  }
  add(name, bad < 0, bad < 0 ? upto + " ticks compared" : "first mismatch at tick " + bad);
}

// -- 1. identical hashes under delayed delivery -------------------------------

// A barrier that never engages would pass vacuously, so this test holds back
// deliveries in scheduled freezes and counts the rounds a peer could not
// advance: the hashes only mean something if the barrier actually bit.
{
  const { link, a, b } = makePair();
  const randLink = makeRand(41);
  link.latency = () => Math.floor(randLink() * 3);
  const wa = buildWorld();
  const wb = buildWorld();
  const ga = formGroups(wa);
  const gb = formGroups(wb);
  const sa = new LockstepSession(a, wa);
  const sb = new LockstepSession(b, wb);
  const randA = makeRand(1234);
  const randB = makeRand(987);
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  const TICKS = 120;
  let stalls = 0;
  let guard = 0;
  let rounds = 0;
  while ((sa.world.tick < TICKS || sb.world.tick < TICKS) && guard++ < 200000) {
    rounds++;
    if (sa.world.tick < TICKS) scriptIssue(randA, sa, ga, 0);
    if (sb.world.tick < TICKS) scriptIssue(randB, sb, gb, 1);
    link.now++;
    if (rounds % 30 < 25) link.pump();
    if (sa.world.tick < TICKS && sa.canAdvance()) {
      sa.step();
      hashesA.set(sa.world.tick, hashWorld(wa));
    } else if (sa.world.tick < TICKS) stalls++;
    if (sb.world.tick < TICKS && sb.canAdvance()) {
      sb.step();
      hashesB.set(sb.world.tick, hashWorld(wb));
    } else if (sb.world.tick < TICKS) stalls++;
  }
  add("host owns player 0", sa.player === 0 && sb.player === 1);
  add(
    "both peers reach tick " + TICKS + " under delayed delivery",
    sa.world.tick === TICKS && sb.world.tick === TICKS,
    "a=" + sa.world.tick + " b=" + sb.world.tick,
  );
  add("the barrier actually stalled a peer", stalls > 0, stalls + " stalled rounds");
  checkHashesEqual("identical hash every tick under delayed delivery", hashesA, hashesB, TICKS);
  sa.dispose();
  sb.dispose();
}

// -- 2. a stalled peer blocks advance, then recovers --------------------------

// If B could advance past A's last broadcast tick + delay, the barrier would
// be decorative: B would simulate ticks whose orders A had no chance to meet.
{
  const { link, a, b } = makePair();
  const wa = buildWorld();
  const wb = buildWorld();
  const ga = formGroups(wa);
  const gb = formGroups(wb);
  const sa = new LockstepSession(a, wa);
  const sb = new LockstepSession(b, wb);
  const randA = makeRand(7);
  const randB = makeRand(9);
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  let guard = 0;
  while ((sa.world.tick < 10 || sb.world.tick < 10) && guard++ < 10000) {
    scriptIssue(randA, sa, ga, 0);
    scriptIssue(randB, sb, gb, 1);
    if (!round(link, sa, sb, 10, hashesA, hashesB)) break;
  }
  // Freeze A's app: no issues, no steps, no broadcasts. B keeps going.
  guard = 0;
  while (sb.canAdvance() && guard++ < 1000) {
    scriptIssue(randB, sb, gb, 1);
    link.now++;
    link.pump();
    sb.step();
    hashesB.set(sb.world.tick, hashWorld(wb));
  }
  add(
    "a stalled peer blocks the barrier exactly at delay",
    !sb.canAdvance() && sb.world.tick === sa.world.tick + sa.inputDelay,
    "a=" + sa.world.tick + " b=" + sb.world.tick + " delay=" + sa.inputDelay,
  );
  // Recover: A steps again and both finish together, hashes intact.
  guard = 0;
  while ((sa.world.tick < 40 || sb.world.tick < 40) && guard++ < 10000) {
    scriptIssue(randA, sa, ga, 0);
    scriptIssue(randB, sb, gb, 1);
    if (!round(link, sa, sb, 40, hashesA, hashesB)) break;
  }
  add(
    "both peers recover to tick 40 after the stall",
    sa.world.tick === 40 && sb.world.tick === 40,
    "a=" + sa.world.tick + " b=" + sb.world.tick,
  );
  checkHashesEqual("identical hash every tick across the stall", hashesA, hashesB, 40);
  sa.dispose();
  sb.dispose();
}

// -- 3. corruption is caught within one hash interval -------------------------

// A desync check that only fires eventually is a dashboard, not a guard: the
// corrupted peer would keep simulating (and broadcasting) a forked battle.
{
  const { link, a, b } = makePair();
  const INTERVAL = 5;
  const seenA: number[] = [];
  const seenB: number[] = [];
  const wa = buildWorld();
  const wb = buildWorld();
  formGroups(wa);
  formGroups(wb);
  const sa = new LockstepSession(a, wa, {
    hashInterval: INTERVAL,
    onDesync: (tick) => {
      seenA.push(tick);
    },
  });
  const sb = new LockstepSession(b, wb, {
    hashInterval: INTERVAL,
    onDesync: (tick) => {
      seenB.push(tick);
    },
  });
  let guard = 0;
  while ((sa.world.tick < 8 || sb.world.tick < 8) && guard++ < 10000) {
    link.now++;
    link.pump();
    if (sa.canAdvance()) sa.step();
    if (sb.canAdvance()) sb.step();
  }
  const nudgeAt = sb.world.tick;
  wb.soldiers.x[0] += 0.0001;
  guard = 0;
  while ((seenA.length === 0 || seenB.length === 0) && guard++ < 500) {
    link.now++;
    link.pump();
    if (sa.canAdvance()) sa.step();
    if (sb.canAdvance()) sb.step();
  }
  const within = (seen: number[]): boolean =>
    seen.length === 1 && seen[0] as number > nudgeAt &&
    (seen[0] as number) - nudgeAt <= INTERVAL;
  add("both peers report the desync", seenA.length === 1 && seenB.length === 1,
    "a=" + seenA.join(",") + " b=" + seenB.join(","));
  add("desync surfaces within one hash interval", within(seenA) && within(seenB),
    "nudged at " + nudgeAt + ", reported at " + seenA.join(",") + "/" + seenB.join(","));
  add("halted sessions refuse to advance", !sa.canAdvance() && !sb.canAdvance());
  let threw = 0;
  try {
    sa.step();
  } catch {
    threw++;
  }
  try {
    sb.step();
  } catch {
    threw++;
  }
  // Stepping past a desync would fork the battle further; the hard stop must throw.
  add("step() after a desync throws", threw === 2);
  sa.dispose();
  sb.dispose();
}

// -- 4. remote close surfaces onPeerLost --------------------------------------

// A silent peer death would leave the match stepping against a ghost: the
// barrier would simply never fill and the game would hang with no reason.
{
  const { link, a, b } = makePair();
  let lostA = false;
  let lostB = false;
  const sa = new LockstepSession(a, buildWorld(), {
    onPeerLost: () => {
      lostA = true;
    },
  });
  const sb = new LockstepSession(b, buildWorld(), {
    onPeerLost: () => {
      lostB = true;
    },
  });
  formGroups(sa.world);
  formGroups(sb.world);
  for (let i = 0; i < 3; i++) {
    link.now++;
    link.pump();
    if (sa.canAdvance()) sa.step();
    if (sb.canAdvance()) sb.step();
  }
  a.close();
  add("remote close fires onPeerLost once", lostB && !lostA);
  add("a lost peer blocks the barrier", !sb.canAdvance());
  sa.dispose();
  sb.dispose();
}

// -- 5. stale batches halt the session, without throwing --------------------

// Swallowing orders for an applied tick would silently fork the two worlds:
// one peer re-applies (or drops) history the other has already simulated.
// But a throw here would escape into the transport's callback (Trystero
// swallows it) and freeze the game with no UI: the violation must halt the
// session and reach onError instead.
{
  const { link, a, b } = makePair();
  const wa = buildWorld();
  const wb = buildWorld();
  formGroups(wa);
  formGroups(wb);
  const errors: string[] = [];
  const sa = new LockstepSession(a, wa, { onError: (reason) => errors.push(reason) });
  const sb = new LockstepSession(b, wb);
  for (let i = 0; i < 5; i++) {
    link.now++;
    link.pump();
    if (sa.canAdvance()) sa.step();
    if (sb.canAdvance()) sb.step();
  }
  let threw = 0;
  try {
    b.send({ t: "orders", m: 0, tick: 0, orders: [] });
    link.pump();
  } catch {
    threw++;
  }
  add("a stale batch never throws out of the transport", threw === 0);
  add("a stale batch halts the session through onError",
    sa.failed && errors.length === 1 && !sa.canAdvance() && !sa.desynced,
    "failed=" + sa.failed + " errors=" + JSON.stringify(errors));
  const stale: Order = {
    kind: "hold", squad: 1, x: 0, y: 0, radius: 10, tick: 2, player: 1, seq: 999,
  };
  try {
    b.send({ t: "orders", m: 0, tick: 2, orders: [stale] });
    link.pump();
  } catch {
    threw++;
  }
  add("onError fires once, and later traffic is ignored", errors.length === 1 && threw === 0,
    errors.length + " errors, " + threw + " threw");
  let stepThrew = false;
  try {
    sa.step();
  } catch {
    stepThrew = true;
  }
  add("step() on a failed session throws (caller bug, not a callback)", stepThrew);
  add("failureReason names the violation", (sa.failureReason ?? "").includes("tick 0"), sa.failureReason ?? "null");
  sa.dispose();
  sb.dispose();
}

// A gap in the ordered stream means batches were lost (a drop only one side
// noticed): the session asks for a replay instead of failing -- but a peer
// that keeps skipping the tick through repeated replays is broken. A
// duplicate deployment before any resume is a violation, reported the same way.
{
  const { link, a, b } = makePair();
  const wa = buildWorld();
  formGroups(wa);
  const errors: string[] = [];
  const sa = new LockstepSession(a, wa, { onError: (reason) => errors.push(reason) });
  const asked: number[] = [];
  b.onMessage((msg) => {
    if (msg.t === "resume") asked.push(msg.have);
  });
  b.send({ t: "orders", m: 0, tick: 4, orders: [] });
  b.send({ t: "orders", m: 0, tick: 5, orders: [] });
  link.pump();
  link.pump();
  add("a batch past a gap asks for a replay instead of failing",
    !sa.failed && asked.length === 1 && asked[0] === 3 && sa.reconnecting,
    "asked=" + JSON.stringify(asked) + " " + errors.join("; "));
  // The "peer" answers every ask but never carries tick 3.
  for (let i = 0; i < 4; i++) {
    b.send({ t: "resume", m: 0, have: 3 });
    b.send({ t: "orders", m: 0, tick: 4, orders: [] });
    link.pump();
    link.pump();
  }
  add("a peer that skips the tick through three replays halts the session",
    sa.failed && errors.length === 1 && asked.length === 3, "asked " + asked.length + ": " + errors.join("; "));
  sa.dispose();
  const wd = buildWorld();
  wd.deploying = true;
  const depErrors: string[] = [];
  const da = new DeploymentSession(a, wd, { onError: (reason) => depErrors.push(reason) });
  b.send({ t: "deployed", m: 0, orders: [] });
  b.send({ t: "deployed", m: 0, orders: [] });
  let threw = false;
  try {
    link.pump();
  } catch {
    threw = true;
  }
  add("a duplicate deployment halts deployment through onError",
    !threw && da.failed && !da.canStart() && depErrors.length === 1, depErrors.join("; "));
  da.dispose();
}

// -- 6. setup/ready handshake -------------------------------------------------

{
  const { link, a, b } = makePair();
  let guestThrew = 0;
  let hostThrew = 0;
  try {
    sendSetup(b, { seed: 1 });
  } catch {
    guestThrew++;
  }
  try {
    sendReady(a);
  } catch {
    hostThrew++;
  }
  add("only the host sends setup and only the guest sends ready", guestThrew === 1 && hostThrew === 1);
  const setup = { seed: provingGround.seed, map: "proving-ground" };
  const seen = waitForSetup(b);
  sendSetup(a, setup);
  link.pump();
  const got = await seen;
  const ready = waitForReady(a);
  sendReady(b);
  link.pump();
  await ready;
  add("guest receives the host setup", JSON.stringify(got) === JSON.stringify(setup));
}

// -- 7. deployment handshake: setup from both sides, one identical start -----

// Staging outside the queue is the whole point: nothing may apply one peer's
// setup alone, and an app loop stepping the deploying world must not drain
// half a deployment. This starts from deploying worlds, checks the guards,
// lets A run ahead so its session messages buffer on B's deployment, then
// proves both peers reach tick 60 hash-identical.
{
  const stageDeployment = (d: DeploymentSession, w: World, player: number): void => {
    const men = w.soldiersOf(player);
    const per = Math.ceil(men.length / 4);
    const slices: number[][] = [];
    for (let g = 0; g < 4; g++) {
      const slice = men.slice(g * per, (g + 1) * per);
      if (slice.length > 0) slices.push(slice);
    }
    const s = w.soldiers;
    slices.forEach((slice, i) => {
      d.deploy({ kind: "group", men: slice, token: i + 1 });
    });
    slices.forEach((slice, i) => {
      let cx = 0;
      let cy = 0;
      for (const m of slice) {
        cx += s.x[m];
        cy += s.y[m];
      }
      const nudge = player === 0 ? 120 : -120;
      d.deploy({ kind: "place", squad: i + 1, x: cx / slice.length + nudge, y: cy / slice.length });
      d.deploy({ kind: "formation", squad: i + 1, shape: "square" });
    });
  };
  const poolsOf = (w: World): number[][] => {
    const pools: number[][] = [[], []];
    for (const g of w.groups) pools[g.player]?.push(g.id);
    return pools;
  };
  const { link, a, b } = makePair();
  link.latency = () => 0;
  const wa = buildWorld();
  wa.deploying = true;
  const wb = buildWorld();
  wb.deploying = true;
  // A deployment session on a live world is a bug in the caller: loud.
  let threwLive = 0;
  try {
    new DeploymentSession(a, buildWorld());
  } catch {
    threwLive++;
  }
  add("deployment needs a deploying world", threwLive === 1);
  const da = new DeploymentSession(a, wa);
  const db = new DeploymentSession(b, wb);
  stageDeployment(da, wa, 0);
  stageDeployment(db, wb, 1);
  // Neither side may start on its own list alone, nor without broadcasting:
  // the peer would wait for a list that never comes.
  let threwEarly = 0;
  try {
    db.start();
  } catch {
    threwEarly++;
  }
  db.markReady();
  link.pump();
  try {
    da.start();
  } catch {
    threwEarly++;
  }
  add("start() needs both lists and a broadcast", threwEarly === 2);
  da.markReady();
  let guard = 0;
  while ((!da.canStart() || !db.canStart()) && guard++ < 100) {
    link.now++;
    link.pump();
  }
  add("both peers hold both setup lists", da.canStart() && db.canStart());
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  const sa = da.start();
  const startHash = hashWorld(wa);
  add("start() ends deployment at tick 0", !wa.deploying && sa.world.tick === 0);
  // A runs ahead before B starts: three ticks (the whole pre-filled barrier),
  // then it must stall on B's silence while its batches buffer on B.
  const randA = makeRand(5150);
  const poolsA = poolsOf(wa);
  for (let i = 0; i < 3; i++) {
    scriptIssue(randA, sa, poolsA, 0);
    link.now++;
    link.pump();
    if (sa.canAdvance()) {
      sa.step();
      hashesA.set(sa.world.tick, hashWorld(wa));
    }
  }
  add("the early peer stalls past the pre-filled barrier", sa.world.tick === 3 && !sa.canAdvance(),
    "tick=" + sa.world.tick);
  const sb = db.start();
  add("both peers apply the same deployment", hashWorld(wb) === startHash,
    "a=" + startHash + " b=" + hashWorld(wb));
  const randB = makeRand(999);
  const poolsB = poolsOf(wb);
  guard = 0;
  while ((sa.world.tick < 60 || sb.world.tick < 60) && guard++ < 10000) {
    scriptIssue(randA, sa, poolsA, 0);
    scriptIssue(randB, sb, poolsB, 1);
    if (!round(link, sa, sb, 60, hashesA, hashesB)) break;
  }
  add("both peers reach tick 60 after a deployed start",
    sa.world.tick === 60 && sb.world.tick === 60,
    "a=" + sa.world.tick + " b=" + sb.world.tick);
  checkHashesEqual("identical hash every tick after a deployed start", hashesA, hashesB, 60);
  sa.dispose();
  sb.dispose();
}


// -- shared helpers for the epoch / reconnect checks ---------------------------

/** Four groups a side, placed and formed: the same staging section 7 uses. */
function stageSetup(d: DeploymentSession, w: World, player: number): void {
  const men = w.soldiersOf(player);
  const per = Math.ceil(men.length / 4);
  const slices: number[][] = [];
  for (let g = 0; g < 4; g++) {
    const slice = men.slice(g * per, (g + 1) * per);
    if (slice.length > 0) slices.push(slice);
  }
  const s = w.soldiers;
  slices.forEach((slice, i) => {
    d.deploy({ kind: "group", men: slice, token: i + 1 });
  });
  slices.forEach((slice, i) => {
    let cx = 0;
    let cy = 0;
    for (const m of slice) {
      cx += s.x[m];
      cy += s.y[m];
    }
    d.deploy({ kind: "place", squad: i + 1, x: cx / slice.length + (player === 0 ? 90 : -90), y: cy / slice.length });
  });
}

function groupPools(w: World): number[][] {
  const pools: number[][] = [[], []];
  for (const g of w.groups) pools[g.player]?.push(g.id);
  return pools;
}

/** Drive both sessions with scripted orders until both reach `target` (or the guard trips). */
function driveTo(
  link: MemoryLink,
  sa: LockstepSession,
  sb: LockstepSession,
  target: number,
  rands: [() => number, () => number],
  hashesA: Map<number, string>,
  hashesB: Map<number, string>,
): void {
  const poolsA = groupPools(sa.world);
  const poolsB = groupPools(sb.world);
  let guard = 0;
  while ((sa.world.tick < target || sb.world.tick < target) && guard++ < 20000) {
    if (sa.world.tick < target && !sa.failed) scriptIssue(rands[0], sa, poolsA, 0);
    if (sb.world.tick < target && !sb.failed) scriptIssue(rands[1], sb, poolsB, 1);
    if (!round(link, sa, sb, target, hashesA, hashesB)) break;
  }
}

/** Two deploying worlds staged, readied, exchanged and started: live sessions at tick 0. */
function startedPair(
  link: MemoryLink,
  a: MemoryTransport,
  b: MemoryTransport,
  epoch: number,
  opts: { onErrorA?: (r: string) => void; onErrorB?: (r: string) => void; hashInterval?: number } = {},
): { sa: LockstepSession; sb: LockstepSession } {
  const wa = buildWorld();
  wa.deploying = true;
  const wb = buildWorld();
  wb.deploying = true;
  const da = new DeploymentSession(a, wa, { epoch, onError: opts.onErrorA });
  const db = new DeploymentSession(b, wb, { epoch, onError: opts.onErrorB });
  stageSetup(da, wa, 0);
  stageSetup(db, wb, 1);
  da.markReady();
  db.markReady();
  let guard = 0;
  while ((!da.canStart() || !db.canStart()) && guard++ < 100) {
    link.now++;
    link.pump();
  }
  const extra = opts.hashInterval !== undefined ? { hashInterval: opts.hashInterval } : {};
  return { sa: da.start(extra), sb: db.start(extra) };
}

// -- 8. other epochs' traffic is dropped, silently ------------------------------

// The epoch is the whole rematch fix: a message stamped for another match
// must neither land in this one nor count as a violation.
{
  const { link, a, b } = makePair();
  const errors: string[] = [];
  const sa = new LockstepSession(a, buildWorld(), { epoch: 2, onError: (r) => errors.push(r) });
  formGroups(sa.world);
  b.send({ t: "orders", m: 1, tick: 3, orders: [] });
  b.send({ t: "orders", m: 3, tick: 0, orders: [] });
  b.send({ t: "hash", m: 1, tick: 0, hash: 1 });
  b.send({ t: "resume", m: 1, have: 0 });
  b.send({ t: "deployed", m: 2, orders: [] });
  b.send({ t: "army", m: 2, army: { anything: true } });
  link.pump();
  add("other epochs' orders, hashes and resumes are dropped without an error",
    !sa.failed && errors.length === 0 && sa.epoch === 2, errors.join("; "));
  // The session still takes its own epoch's batches normally.
  for (let i = 0; i < 3; i++) sa.step();
  b.send({ t: "orders", m: 2, tick: 3, orders: [] });
  link.pump();
  add("the session's own epoch still flows after foreign traffic", sa.canAdvance() && !sa.failed);
  let threw = false;
  try {
    new LockstepSession(a, buildWorld(), { epoch: -1 });
  } catch {
    threw = true;
  }
  add("a negative epoch is a caller error", threw);
  sa.dispose();
}

// -- 9. rematch contamination ---------------------------------------------------

// The bug: one peer reaches the end of a match and starts the rematch while
// the other is still stepping the old match and sending batches past it.
// Those batches used to land in the new DeploymentSession's early buffer and
// the new LockstepSession threw "duplicate remote orders". With epochs they
// are dropped and the rematch runs clean.
{
  const { link, a, b } = makePair();
  const first = startedPair(link, a, b, 0);
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  driveTo(link, first.sa, first.sb, 20, [makeRand(11), makeRand(12)], hashesA, hashesB);
  // A's match "ends" here; B runs on as far as A's last batches allow,
  // flushing its own batches for ticks well past A's end.
  first.sa.dispose();
  let ranOn = 0;
  while (first.sb.canAdvance()) {
    first.sb.step();
    ranOn++;
  }
  // A is already deploying the rematch while B's old batches are in flight.
  const errors: string[] = [];
  const wa = buildWorld();
  wa.deploying = true;
  const da = new DeploymentSession(a, wa, { epoch: 1, onError: (r) => errors.push(r) });
  link.now++;
  link.pump();
  first.sb.dispose();
  const wb = buildWorld();
  wb.deploying = true;
  const db = new DeploymentSession(b, wb, { epoch: 1, onError: (r) => errors.push(r) });
  stageSetup(da, wa, 0);
  stageSetup(db, wb, 1);
  da.markReady();
  db.markReady();
  for (let i = 0; i < 5; i++) {
    link.now++;
    link.pump();
  }
  const sa = da.start({ onError: (r) => errors.push(r) });
  const sb = db.start({ onError: (r) => errors.push(r) });
  const h2a = new Map<number, string>();
  const h2b = new Map<number, string>();
  driveTo(link, sa, sb, 60, [makeRand(21), makeRand(22)], h2a, h2b);
  add("the old match's tail was really in flight", ranOn >= 1 && (a.received.get("orders") ?? 0) > 0,
    ranOn + " ticks run on");
  add("a rematch after a stale tail raises no error", errors.length === 0 && !sa.failed && !sb.failed,
    errors.join("; "));
  add("the rematch reaches tick 60 on both peers", sa.world.tick === 60 && sb.world.tick === 60,
    "a=" + sa.world.tick + " b=" + sb.world.tick);
  checkHashesEqual("identical hash every tick of the rematch", h2a, h2b, 60);
  sa.dispose();
  sb.dispose();
}

// -- 10. a dropped link reconnects and resumes mid-match -------------------------

// The drop loses whatever was in flight both ways, sends during the outage
// are held, and the two ends learn of the reconnect at different moments (B's
// resume request can arrive before B's own reconnect event). Every batch must
// still arrive exactly once in effect, duplicates must be shrugged off, and
// the worlds must stay identical through hash ticks lost in the drop.
{
  const { link, a, b } = makePair();
  const randLink = makeRand(77);
  link.latency = () => Math.floor(randLink() * 3);
  const errors: string[] = [];
  const desyncs: number[] = [];
  const { sa, sb } = startedPair(link, a, b, 0, {
    onErrorA: (r) => errors.push("a: " + r),
    onErrorB: (r) => errors.push("b: " + r),
    hashInterval: 4,
  });
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  const rands: [() => number, () => number] = [makeRand(31), makeRand(32)];
  driveTo(link, sa, sb, 30, rands, hashesA, hashesB);
  // Withhold delivery while both keep stepping (and sending) to the barrier...
  link.frozen = true;
  for (let i = 0; i < 6; i++) {
    if (sa.canAdvance()) {
      scriptIssue(rands[0], sa, groupPools(sa.world), 0);
      sa.step();
      hashesA.set(sa.world.tick, hashWorld(sa.world));
    }
    if (sb.canAdvance()) {
      scriptIssue(rands[1], sb, groupPools(sb.world), 1);
      sb.step();
      hashesB.set(sb.world.tick, hashWorld(sb.world));
    }
  }
  // ...then the channel dies with all of that undelivered.
  link.frozen = false;
  const lost = link.dropInFlight();
  a.goDown(Date.now() + 14_000);
  b.goDown(Date.now() + 14_000);
  const sawReconnecting = sa.reconnecting && sb.reconnecting && !sa.peerLost;
  const secs = sa.reconnectSecondsLeft;
  // While down nothing arrives; neither side may advance past what it holds.
  for (let i = 0; i < 5; i++) {
    link.now++;
    link.pump();
    if (sa.canAdvance()) sa.step();
    if (sb.canAdvance()) sb.step();
  }
  const stalled = !sa.canAdvance() && !sb.canAdvance();
  // A re-pairs first; its resume reaches B before B's own reconnect event.
  a.comeBack();
  const aHolding = sa.reconnecting;
  for (let i = 0; i < 3; i++) {
    link.now++;
    link.pump();
  }
  b.comeBack();
  driveTo(link, sa, sb, 150, rands, hashesA, hashesB);
  add("the drop really lost messages in flight", lost > 0, lost + " lost");
  add("sessions report reconnecting with a countdown while down",
    sawReconnecting && secs !== null && secs >= 13 && secs <= 14, "secs=" + secs);
  add("the barrier holds while the link is down", stalled);
  add("a re-paired side holds until the peer's resume", aHolding);
  add("both peers reach tick 150 after the reconnect", sa.world.tick === 150 && sb.world.tick === 150,
    "a=" + sa.world.tick + " b=" + sb.world.tick);
  add("no protocol error or desync across the reconnect",
    errors.length === 0 && desyncs.length === 0 && !sa.desynced && !sb.desynced, errors.join("; "));
  add("resumes were exchanged both ways",
    (a.received.get("resume") ?? 0) >= 1 && (b.received.get("resume") ?? 0) >= 1,
    "a got " + a.received.get("resume") + ", b got " + b.received.get("resume"));
  add("neither side is still reconnecting", !sa.reconnecting && !sb.reconnecting);
  checkHashesEqual("identical hash every tick across the reconnect", hashesA, hashesB, 150);
  // Duplicates after a resume are expected (replays overlap what was in
  // flight) and must be ignored, not treated as a violation.
  b.send({ t: "orders", m: 0, tick: 40, orders: [] });
  b.send({ t: "hash", m: 0, tick: 40, hash: 123 });
  link.pump();
  add("duplicate batches after a resume are ignored", !sa.failed && !sa.desynced, sa.failureReason ?? "");
  add("send history stays bounded by the peer's progress", sa.historySize < 40 && sb.historySize < 40,
    "a=" + sa.historySize + " b=" + sb.historySize);
  sa.dispose();
  sb.dispose();
}

// -- 10b. a drop only one side noticed ------------------------------------------

// B never sees the drop, and only B's traffic was lost: B holds A's batches,
// steps on, and sends live batches past the ones the drop took. A must read
// that gap as loss and recover by resume rather than halt on "skipped tick"
// (the case a randomized run of this suite found).
{
  const { link, a, b } = makePair();
  const errors: string[] = [];
  const { sa, sb } = startedPair(link, a, b, 0, {
    onErrorA: (r) => errors.push("a: " + r),
    onErrorB: (r) => errors.push("b: " + r),
    hashInterval: 5,
  });
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  const rands: [() => number, () => number] = [makeRand(51), makeRand(52)];
  driveTo(link, sa, sb, 25, rands, hashesA, hashesB);
  link.frozen = true;
  for (let i = 0; i < 3; i++) {
    for (const [s, h] of [[sa, hashesA], [sb, hashesB]] as const) {
      if (!s.canAdvance()) continue;
      s.step();
      h.set(s.world.tick, hashWorld(s.world));
    }
  }
  link.frozen = false;
  const lost = link.dropInFlightTo(a);
  a.goDown(Date.now() + 20_000);
  const before = sb.world.tick;
  // B, oblivious, receives A's batches and steps on past the lost ones.
  for (let i = 0; i < 4; i++) {
    link.now++;
    link.pump();
    if (sb.canAdvance()) {
      sb.step();
      hashesB.set(sb.world.tick, hashWorld(sb.world));
    }
  }
  const ranOn = sb.world.tick - before;
  a.comeBack();
  driveTo(link, sa, sb, 90, rands, hashesA, hashesB);
  add("B kept sending past the batches the drop lost", lost > 0 && ranOn > 0, lost + " lost, B ran on " + ranOn);
  add("a one-sided drop recovers without a protocol error", errors.length === 0, errors.join("; "));
  add("both peers reach tick 90 after a one-sided drop", sa.world.tick === 90 && sb.world.tick === 90,
    "a=" + sa.world.tick + " b=" + sb.world.tick);
  checkHashesEqual("identical hash every tick across a one-sided drop", hashesA, hashesB, 90);
  sa.dispose();
  sb.dispose();
}

// -- 11. a drop across the deployment handover -----------------------------------

// A starts as soon as it holds B's list and steps ahead; its deployment list
// and first batches die in the drop, so B (still deploying) never got them.
// The resume must replay A's `deployed` as well as its batches, from A's
// LIVE session, into B's DEPLOYMENT session.
{
  const { link, a, b } = makePair();
  const errors: string[] = [];
  const wa = buildWorld();
  wa.deploying = true;
  const wb = buildWorld();
  wb.deploying = true;
  const da = new DeploymentSession(a, wa, { onError: (r) => errors.push("a: " + r) });
  const db = new DeploymentSession(b, wb, { onError: (r) => errors.push("b: " + r) });
  stageSetup(da, wa, 0);
  stageSetup(db, wb, 1);
  db.markReady();
  link.now++;
  link.pump();
  da.markReady();
  const sa = da.start();
  const startHash = hashWorld(wa);
  const hashesA = new Map<number, string>();
  const hashesB = new Map<number, string>();
  for (let i = 0; i < 3; i++) {
    if (!sa.canAdvance()) continue;
    sa.step();
    hashesA.set(sa.world.tick, hashWorld(wa));
  }
  const lost = link.dropInFlight();
  a.goDown(Date.now() + 20_000);
  b.goDown(Date.now() + 20_000);
  const waitingB = db.reconnecting && !db.canStart();
  b.comeBack();
  a.comeBack();
  for (let i = 0; i < 4; i++) {
    link.now++;
    link.pump();
  }
  add("the drop took A's deployment list with it", lost >= 4 && waitingB, lost + " lost");
  add("the resume replays the deployment list into the deploying peer", db.canStart() && !db.failed,
    db.failureReason ?? "");
  const sb = db.start();
  add("both peers apply the same deployment after the replay", hashWorld(wb) === startHash);
  driveTo(link, sa, sb, 60, [makeRand(41), makeRand(42)], hashesA, hashesB);
  add("both reach tick 60 after a drop mid-handover", sa.world.tick === 60 && sb.world.tick === 60,
    "a=" + sa.world.tick + " b=" + sb.world.tick);
  add("no protocol error across the handover drop", errors.length === 0 && !sa.failed && !sb.failed,
    errors.join("; "));
  checkHashesEqual("identical hash every tick after a drop mid-handover", hashesA, hashesB, 60);
  sa.dispose();
  sb.dispose();
}

// -- 12. the grace runs out --------------------------------------------------------

{
  const { link, a, b } = makePair();
  let lostA = 0;
  let lostB = 0;
  const { sa, sb } = startedPair(link, a, b, 0);
  const pa = new LockstepSession(a, sa.world, { onPeerLost: () => lostA++ });
  const pb = new LockstepSession(b, sb.world, { onPeerLost: () => lostB++ });
  sa.dispose();
  sb.dispose();
  link.dropInFlight();
  a.goDown(Date.now() + 1);
  b.goDown(Date.now() + 1);
  const notYet = lostA === 0 && lostB === 0 && !pa.peerLost;
  a.expire();
  b.expire();
  add("a drop is not the end until the grace runs out", notYet);
  add("an expired grace fires onPeerLost once per side", lostA === 1 && lostB === 1 && pa.peerLost && !pa.canAdvance(),
    "a=" + lostA + " b=" + lostB);
  add("a lost peer is no longer 'reconnecting'", !pa.reconnecting && pa.reconnectSecondsLeft === null);
  pa.dispose();
  pb.dispose();
}

// -- 13. army exchange ------------------------------------------------------------

{
  const { link, a, b } = makePair();
  const settledWithin = <T>(p: Promise<T>): Promise<{ value?: T; error?: unknown; timedOut?: true }> =>
    Promise.race([
      p.then((value) => ({ value }), (error: unknown) => ({ error })),
      new Promise<{ timedOut: true }>((r) => setTimeout(() => r({ timedOut: true }), 50)),
    ]);
  const want = waitForArmy(b, 1);
  sendArmy(a, 0, { doctrine: "stale" });
  const stopResend = sendArmy(a, 1, { doctrine: "maneuver", squads: ["line"] });
  link.pump();
  const got = await settledWithin(want);
  add("waitForArmy takes its own epoch's army and skips others",
    JSON.stringify(got.value) === JSON.stringify({ doctrine: "maneuver", squads: ["line"] }),
    JSON.stringify(got));
  stopResend();
  // An army lost in a drop is sent again on reconnect.
  const want2 = waitForArmy(b, 2);
  const stop2 = sendArmy(a, 2, { doctrine: "shock" });
  link.dropInFlight();
  a.goDown(Date.now() + 20_000);
  b.goDown(Date.now() + 20_000);
  a.comeBack();
  b.comeBack();
  link.pump();
  const got2 = await settledWithin(want2);
  add("an army lost in a drop is re-sent on reconnect", JSON.stringify(got2.value) === JSON.stringify({ doctrine: "shock" }),
    JSON.stringify(got2));
  stop2();
  const want3 = waitForArmy(b, 3);
  a.close();
  const got3 = await settledWithin(want3);
  add("waitForArmy rejects when the peer is gone for good", got3.error instanceof Error, JSON.stringify(got3));
}

// -- 14. ping / pong and the input delay -------------------------------------------

{
  const table: Array<[number | null, number]> = [
    [null, 3], [0, 3], [40, 3], [100, 3], [150, 4], [250, 5], [400, 6], [600, 8], [1000, 10], [5000, 10],
  ];
  const wrong = table.filter(([rtt, want]) => inputDelayForRtt(rtt) !== want);
  add("inputDelay = clamp(ceil((rtt/2)/50) + 2, 3, 10)", wrong.length === 0,
    wrong.map(([rtt, want]) => rtt + "ms -> " + inputDelayForRtt(rtt) + " want " + want).join(", "));

  const { link, a, b } = makePair();
  answerPings(b);
  // Real timers here: the link delivers each message one simulated step later.
  const pumpTimer = setInterval(() => {
    link.now++;
    link.pump();
  }, 2);
  const rtt = await measureRtt(a, { samples: 3, timeoutMs: 500 });
  add("measureRtt times round trips against answerPings", rtt !== null && rtt >= 0 && rtt < 500, "rtt=" + rtt);
  const lonely = makePair();
  const none = await measureRtt(lonely.a, { samples: 2, attempts: 2, timeoutMs: 20 });
  add("measureRtt yields null when nobody answers", none === null, "got " + none);
  clearInterval(pumpTimer);
  add("pings and pongs both crossed the link", (b.received.get("ping") ?? 0) >= 3 && (a.received.get("pong") ?? 0) >= 3);
}

// -- 15. the background-tab ticker (Node: the setInterval fallback) ----------------

{
  let ticks = 0;
  let threwOnce = false;
  const stop = startTicker(() => {
    ticks++;
    if (ticks === 2) {
      threwOnce = true;
      throw new Error("a tick that throws must not stop the clock");
    }
  }, 100);
  const quietError = console.error;
  console.error = () => {};
  await new Promise((r) => setTimeout(r, 260));
  console.error = quietError;
  stop();
  const atStop = ticks;
  await new Promise((r) => setTimeout(r, 60));
  add("without Worker the ticker falls back to setInterval", stop.kind === "interval", stop.kind);
  add("the ticker ticks at about its rate and survives a throwing tick",
    threwOnce && atStop >= 10 && atStop <= 40, atStop + " ticks in 260ms at 100 Hz");
  add("stopping the ticker stops the ticks", ticks === atStop, atStop + " -> " + ticks);
  let threw = false;
  try {
    startTicker(() => {}, 0);
  } catch {
    threw = true;
  }
  add("a non-positive rate is refused", threw);
}

console.log("");
console.log("net-session");
for (const c of checks) {
  console.log("  " + (c.ok ? "PASS  " : "FAIL  ") + c.name + (c.detail ? "  <- " + c.detail : ""));
}
console.log("");
const failed = checks.filter((c) => !c.ok);
console.log(failed.length === 0 ? "net-session verified" : "NET-SESSION BROKEN");
process.exit(failed.length === 0 ? 0 : 1);
