/**
 * versus-check: the versus shell's headless contract.
 *
 * Setup validation, seat assignment and a full two-peer versus match over an
 * in-memory transport pair (same MemoryLink design as tools/net-session.ts,
 * copied because importing that file would run its suite). Both peers build
 * their world from one validated VersusSetup, deploy real setup orders, then
 * issue real battle orders every few ticks until the match ends -- and every
 * tick's hash must match, or the lockstep the product depends on is broken.
 */

import { battleWorld, type BattleConfig } from "../src/app/battle-config.ts";
import { COMMANDERS } from "../src/content/commanders.ts";
import {
  VERSUS_BUDGET_MAX,
  VERSUS_BUDGET_MIN,
  VERSUS_INPUT_DELAY_DEFAULT,
  VERSUS_INPUT_DELAY_MAX,
  VERSUS_INPUT_DELAY_MIN,
  VERSUS_MAPS,
  VERSUS_MODES,
  validateVersusSetup,
  suggestVersusArmy,
  versusLevel,
  type VersusSetup,
} from "../src/content/versus.ts";
import { hashWorld } from "../src/sim/hash.ts";
import type { OrderBody } from "../src/sim/orders.ts";
import type { World } from "../src/sim/world.ts";
import {
  DeploymentSession,
  inputDelayForRtt,
  LockstepSession,
  MAX_INPUT_DELAY,
  MIN_INPUT_DELAY,
} from "../src/net/session.ts";
import { isHost, type Transport, type Unsubscribe, type WireMessage } from "../src/net/transport.ts";

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
function add(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
}

// -- in-memory transport pair (tools/net-session.ts design) ------------------

class MemoryLink {
  now = 0;
  private pending: { at: number; seq: number; to: MemoryTransport; msg: WireMessage }[] = [];
  private seq = 0;

  enqueue(to: MemoryTransport, msg: WireMessage): void {
    this.pending.push({ at: this.now, seq: this.seq++, to, msg });
  }

  pump(): number {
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
  /** This link never drops (tools/net-session.ts covers reconnects). */
  readonly state = "open" as const;
  readonly reconnectDeadline = null;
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
    this.link.enqueue(this.peer, msg);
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

  onReconnect(): Unsubscribe {
    return () => {};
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

function makePair(
  first: string,
  second: string,
): { link: MemoryLink; a: MemoryTransport; b: MemoryTransport } {
  const link = new MemoryLink();
  const a = new MemoryTransport(first, second, link);
  const b = new MemoryTransport(second, first, link);
  a.attach(b);
  b.attach(a);
  return { link, a, b };
}

// -- 1. setup validation ------------------------------------------------------

// A garbage setup that built instead of throwing would fork the two peers'
// worlds at the source: same ids, same code, different battles, first hash
// check red.
{
  const good = validateVersusSetup({ mapId: "proving-ground", modeId: "rout", seed: 12345, budget: 140 });
  add("a legal setup validates",
    good.mapId === "proving-ground" && good.modeId === "rout" && good.seed === 12345 && good.budget === 140);
  const garbage: unknown[] = [
    null,
    undefined,
    "proving-ground",
    [],
    {},
    { mapId: "no-such-map", modeId: "rout", seed: 1, budget: 140 },
    { mapId: "proving-ground", modeId: "siege", seed: 1, budget: 140 },
    { mapId: "proving-ground", modeId: "rout", seed: -1, budget: 140 },
    { mapId: "proving-ground", modeId: "rout", seed: 1.5, budget: 140 },
    { mapId: "proving-ground", modeId: "rout", seed: 0x100000000, budget: 140 },
    { mapId: "proving-ground", modeId: "rout", seed: "7", budget: 140 },
    { mapId: "proving-ground", modeId: "rout", seed: 7, budget: VERSUS_BUDGET_MIN - 1 },
    { mapId: "proving-ground", modeId: "rout", seed: 7, budget: VERSUS_BUDGET_MAX + 1 },
    { mapId: "proving-ground", modeId: "rout", seed: 7, budget: 140.5 },
    { mapId: "proving-ground", modeId: "rout", seed: 7 },
    { mapId: "proving-ground", seed: 7, budget: 140 },
  ];
  let threw = 0;
  for (const g of garbage) {
    try {
      validateVersusSetup(g);
    } catch {
      threw++;
    }
  }
  add("garbage setups throw", threw === garbage.length, threw + "/" + garbage.length + " threw");

  // Both peers must run one input delay, so the setup carries it; an old
  // setup without one plays at the default, and nonsense never builds.
  add("a setup without inputDelay gets the default",
    good.inputDelay === VERSUS_INPUT_DELAY_DEFAULT && VERSUS_INPUT_DELAY_DEFAULT === 3);
  const withDelay = validateVersusSetup({ mapId: "open-field", modeId: "rout", seed: 1, budget: 140, inputDelay: 7 });
  add("a legal inputDelay survives validation", withDelay.inputDelay === 7);
  const badDelays: unknown[] = [0, 2, 11, 3.5, "4", null, -3];
  let delayThrew = 0;
  for (const inputDelay of badDelays) {
    try {
      validateVersusSetup({ mapId: "open-field", modeId: "rout", seed: 1, budget: 140, inputDelay });
    } catch {
      delayThrew++;
    }
  }
  add("out-of-range inputDelays throw", delayThrew === badDelays.length, delayThrew + "/" + badDelays.length);
  // The host's pick from a measured rtt must always validate on the guest.
  let allLegal = MIN_INPUT_DELAY === VERSUS_INPUT_DELAY_MIN && MAX_INPUT_DELAY === VERSUS_INPUT_DELAY_MAX;
  for (const rtt of [null, 0, 37, 120, 333, 900, 4000, 1e9]) {
    try {
      validateVersusSetup({ mapId: "open-field", modeId: "rout", seed: 1, budget: 140, inputDelay: inputDelayForRtt(rtt) });
    } catch {
      allLegal = false;
    }
  }
  add("every rtt-picked inputDelay validates (session and setup bounds agree)", allLegal);
}

// -- 2. seats come from the transport, not from who clicked first ------------

// Two peers that both believed they were player 0 would deploy into each
// other's zones and command each other's armies while each HUD swore blind.
{
  const seatOf = (t: Transport): number => (isHost(t) ? 0 : 1);
  const pair = makePair("aaaa", "bbbb");
  const orderly = seatOf(pair.a) === 0 && seatOf(pair.b) === 1;
  const flipped = makePair("zzzz", "aaaa");
  const named = seatOf(flipped.a) === 1 && seatOf(flipped.b) === 0;
  add("player index follows isHost in both orderings", orderly && named);
  pair.a.close();
  pair.b.close();
  flipped.a.close();
  flipped.b.close();
}

// -- 3. every map x mode builds fair ------------------------------------------

// Unmirrored zones hand one side the closer hill; an over-budget derivation
// hands one side a bigger army. This builds all nine combinations and checks
// the mirroring directly.
{
  let built = 0;
  let mirrored = 0;
  let checked = 0;
  for (const m of VERSUS_MAPS) {
    for (const v of VERSUS_MODES) {
      const setup = validateVersusSetup({ mapId: m.id, modeId: v.id, seed: 99, budget: 140 });
      const level = versusLevel(setup);
      built++;
      const zones = level.deployment.filter((z) => z.player === 0 || z.player === 1);
      for (const z of zones) {
        checked++;
        const other = zones.find((o) => o.player === 1 - z.player && o.y === z.y && o.h === z.h);
        if (other && z.x + z.w + other.x === level.tilesWide && z.w === other.w) mirrored++;
      }
    }
  }
  add("all nine map/mode setups build", built === VERSUS_MAPS.length * VERSUS_MODES.length);
  add("deployment zones mirror across the centre line", mirrored === checked, mirrored + "/" + checked);
  let legal = 0;
  let suggested = 0;
  for (const m of VERSUS_MAPS) {
    for (const v of VERSUS_MODES) {
      for (const budget of [60, 100, 140, 180, 300]) {
        suggested++;
        const setup = validateVersusSetup({ mapId: m.id, modeId: v.id, seed: 5, budget });
        try {
          suggestVersusArmy(setup);
          legal++;
        } catch {
          /* counted as a miss */
        }
      }
    }
  }
  add("every suggested army is legal for its budget", legal === suggested, legal + "/" + suggested);
}

// -- 4. two peers, one setup, identical hashes to an outcome -----------------

// The product's core promise: two machines, one setup, real orders both ways,
// and the battles never fork -- every tick hash-identical, same winner.
{
  const setup: VersusSetup = validateVersusSetup({
    mapId: "open-field",
    modeId: "rout",
    seed: 0xc0ffee,
    budget: 60,
    // Not the default: both sessions must take it from the setup.
    inputDelay: 5,
  });
  // Two different picked armies, as the picker would send them.
  const picked = [suggestVersusArmy(setup, "aggressive"), suggestVersusArmy(setup, "defensive")] as const;
  const config: BattleConfig = {
    mode: "battle",
    level: versusLevel(setup),
    armies: [picked[0], picked[1]],
    commander: COMMANDERS.badger,
    difficulty: "captain",
    abilities: [picked[0].abilities ?? [], picked[1].abilities ?? []],
  };
  const buildPeer = (): World => battleWorld(config, { aiPlayers: [] }).world;
  const wa = buildPeer();
  const wb = buildPeer();
  add("identical setups build identical worlds", hashWorld(wa) === hashWorld(wb));

  const { link, a, b } = makePair("aaaa", "bbbb");
  const da = new DeploymentSession(a, wa, { player: 0, inputDelay: setup.inputDelay });
  const db = new DeploymentSession(b, wb, { player: 1, inputDelay: setup.inputDelay });

  // Real setup orders through the real staging path: group, place, form.
  const stage = (d: DeploymentSession, w: World, player: number): void => {
    const men = w.soldiersOf(player);
    const per = Math.ceil(men.length / 2);
    const slices: number[][] = [];
    for (let g = 0; g < 2; g++) {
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
      const nudge = player === 0 ? 60 : -60;
      d.deploy({ kind: "place", squad: i + 1, x: cx / slice.length + nudge, y: cy / slice.length });
      d.deploy({ kind: "formation", squad: i + 1, shape: "wedge" });
    });
  };
  stage(da, wa, 0);
  stage(db, wb, 1);
  da.markReady();
  db.markReady();
  let guard = 0;
  while ((!da.canStart() || !db.canStart()) && guard++ < 100) {
    link.now++;
    link.pump();
  }
  add("both peers hold both setup lists", da.canStart() && db.canStart());
  const sa = da.start();
  const sb = db.start();
  add("both peers apply the same deployment", hashWorld(wa) === hashWorld(wb));
  add("both sessions run at the setup's inputDelay", sa.inputDelay === 5 && sb.inputDelay === 5,
    "a=" + sa.inputDelay + " b=" + sb.inputDelay);

  // Both sides command for real: each drives its own groups at the enemy.
  const poolsOf = (w: World): number[][] => {
    const pools: number[][] = [[], []];
    for (const g of w.groups) pools[g.player]?.push(g.id);
    return pools;
  };
  const poolsA = poolsOf(wa);
  const poolsB = poolsOf(wb);
  const drive = (session: LockstepSession, pools: number[][], player: number): void => {
    if (session.world.tick % 12 !== 0) return;
    const pool = pools[player] ?? [];
    const foe = session.world.soldiersOf(1 - player);
    if (pool.length === 0 || foe.length === 0) return;
    const gid = pool[session.world.tick / 12 % pool.length] as number;
    const g = session.world.groupById(gid);
    if (!g) return;
    let fx = 0;
    let fy = 0;
    for (const m of foe) {
      fx += session.world.soldiers.x[m];
      fy += session.world.soldiers.y[m];
    }
    const body: OrderBody = {
      kind: "move",
      squad: gid,
      path: [fx / foe.length, fy / foe.length],
    };
    session.issue(body);
  };
  const hashA = new Map<number, string>();
  const hashB = new Map<number, string>();
  guard = 0;
  for (;;) {
    drive(sa, poolsA, 0);
    drive(sb, poolsB, 1);
    link.now++;
    link.pump();
    if (sa.canAdvance()) {
      sa.step();
      hashA.set(sa.world.tick, hashWorld(wa));
    }
    if (sb.canAdvance()) {
      sb.step();
      hashB.set(sb.world.tick, hashWorld(wb));
    }
    if (sa.world.outcome && sb.world.outcome) break;
    if (guard++ > 30000) break;
  }
  const ticks = Math.min(sa.world.tick, sb.world.tick);
  let bad = -1;
  for (let t = 1; t <= ticks; t++) {
    if (hashA.get(t) !== hashB.get(t)) {
      bad = t;
      break;
    }
  }
  add("identical hash every tick of a commanded match", bad < 0 && ticks > 0,
    bad < 0 ? ticks + " ticks compared" : "first mismatch at tick " + bad);
  add("both peers reach the same outcome",
    sa.world.outcome !== null && sb.world.outcome !== null &&
    sa.world.outcome.winner === sb.world.outcome.winner &&
    sa.world.outcome.reason === sb.world.outcome.reason,
    sa.world.outcome === null
      ? "no outcome after " + sa.world.tick + " ticks"
      : "winner=" + sa.world.outcome.winner + " reason=" + sa.world.outcome.reason +
        " at tick " + sa.world.tick);
  sa.dispose();
  sb.dispose();
  a.close();
  b.close();
}

console.log("");
console.log("versus-check");
for (const c of checks) {
  console.log("  " + (c.ok ? "PASS  " : "FAIL  ") + c.name + (c.detail ? "  <- " + c.detail : ""));
}
console.log("");
const failed = checks.filter((c) => !c.ok);
console.log(failed.length === 0 ? "versus-check verified" : "VERSUS-CHECK BROKEN");
process.exit(failed.length === 0 ? 0 : 1);
