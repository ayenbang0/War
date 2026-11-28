/**
 * net-session: lockstep session checks over an in-memory transport pair.
 *
 * tools/lockstep.ts proves one order stream run twice stays identical; this
 * proves the SESSION delivers that: two Worlds driven through LockstepSession
 * over a controllable-latency link stay hash-identical every tick, a stalled
 * peer blocks the barrier (and recovery heals it), corruption trips the hash
 * exchange, close surfaces onPeerLost, and stale batches throw loudly.
 *
 * No network, no timers: MemoryLink holds every message until pump() runs, so
 * latency, holds, and closes are fully scripted. Exits non-zero on failure.
 */

import { World } from "../src/sim/world.ts";
import { hashWorld } from "../src/sim/hash.ts";
import { provingGround } from "../src/content/levels/proving-ground.ts";
import { UNIT_TYPES, type UnitTypeId } from "../src/content/unit-types.ts";
import { TILE_SIZE } from "../src/sim/terrain.ts";
import * as M from "../src/sim/math.ts";
import type { Order, OrderBody } from "../src/sim/orders.ts";
import { DeploymentSession, LockstepSession, sendReady, sendSetup, waitForReady, waitForSetup } from "../src/net/session.ts";
import type { Transport, Unsubscribe, WireMessage } from "../src/net/transport.ts";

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

class MemoryTransport implements Transport {
  readonly selfId: string;
  readonly remoteId: string;
  private peer: MemoryTransport | null = null;
  private readonly handlers = new Set<(msg: WireMessage) => void>();
  private readonly closers = new Set<() => void>();
  private done = false;
  private readonly link: MemoryLink;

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
    this.link.enqueue(this, this.peer, msg);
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
    this.peer?.peerGone();
  }

  receive(msg: WireMessage): void {
    if (this.done) return;
    for (const h of [...this.handlers]) h(msg);
  }

  peerGone(): void {
    if (this.done) return;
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

// -- 5. stale batches throw loudly --------------------------------------------

// Swallowing orders for an applied tick would silently fork the two worlds:
// one peer re-applies (or drops) history the other has already simulated.
{
  const { link, a, b } = makePair();
  const wa = buildWorld();
  const wb = buildWorld();
  formGroups(wa);
  formGroups(wb);
  const sa = new LockstepSession(a, wa);
  const sb = new LockstepSession(b, wb);
  // Silence unused warnings: this pair exists so the stale sends below have
  // a real sender; the match itself only needs a few live ticks first.
  void sb;
  for (let i = 0; i < 5; i++) {
    link.now++;
    link.pump();
    if (sa.canAdvance()) sa.step();
    if (sb.canAdvance()) sb.step();
  }
  let threw = 0;
  try {
    b.send({ t: "orders", tick: 0, orders: [] });
    link.pump();
  } catch {
    threw++;
  }
  const stale: Order = {
    kind: "hold", squad: 1, x: 0, y: 0, radius: 10, tick: 2, player: 1, seq: 999,
  };
  try {
    b.send({ t: "orders", tick: 2, orders: [stale] });
    link.pump();
  } catch {
    threw++;
  }
  add("orders for an applied tick throw", threw === 2, threw + "/2 threw");
  add("the session survives a rejected batch", sa.canAdvance());
  sa.dispose();
  sb.dispose();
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


console.log("");
console.log("net-session");
for (const c of checks) {
  console.log("  " + (c.ok ? "PASS  " : "FAIL  ") + c.name + (c.detail ? "  <- " + c.detail : ""));
}
console.log("");
const failed = checks.filter((c) => !c.ok);
console.log(failed.length === 0 ? "net-session verified" : "NET-SESSION BROKEN");
process.exit(failed.length === 0 ? 0 : 1);
