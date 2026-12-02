/**
 * practice-check: a full practice match headless, human vs the in-process bot.
 *
 * If this fails: the practice link (src/versus/practice.ts) no longer mirrors
 * a real guest -- the human and bot worlds forked (desync), the bot never
 * built its world (deployment never started), the bot's soldiers never moved
 * (the machine is a statue), a rematch did not start a fresh epoch, or
 * dispose() left a timer running (this script would hang instead of exiting).
 *
 * What it does: round 0 with a real LockstepSession over the link and no
 * human orders, 600 ticks; then a host rematch to round 1 and 300 more ticks.
 * Both worlds are built by `versusBattleWorld` (the same function the live
 * battle and the bot build from), so every tick hash must agree.
 */
import { versusBattleWorld } from "../src/app/versus-battle.ts";
import { suggestVersusArmy, validateVersusSetup, type VersusSetup } from "../src/content/versus.ts";
import type { ArmyList } from "../src/content/army.ts";
import { hashWorld } from "../src/sim/hash.ts";
import { DeploymentSession, sendArmy, sendSetup } from "../src/net/session.ts";
import { createPracticeLink, practiceBotArmy, type PracticeLink } from "../src/versus/practice.ts";

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const add = (name: string, ok: boolean, detail = ""): void => {
  checks.push({ name, ok, detail });
};
const same = (x: unknown, y: unknown): boolean => JSON.stringify(x) === JSON.stringify(y);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const DIFFICULTY = "sergeant" as const;
const setup0 = validateVersusSetup({ mapId: "proving-ground", modeId: "rout", seed: 11, budget: 100 });

// -- 0. the bot's list is deterministic in (seed, round) ----------------------

// Two builds from the same setup must field the same companies: the human
// builds its world from this function, so a wobble here forks every match.
add("bot army deterministic", same(practiceBotArmy(setup0), practiceBotArmy({ ...setup0 })));
// A rematch should not field the identical list twice.
add(
  "bot army varies by round",
  !same(practiceBotArmy(setup0), practiceBotArmy({ ...setup0, round: 1 })),
  JSON.stringify(practiceBotArmy(setup0).squads),
);

// An unknown difficulty must fail at link creation, not deep in a world build.
{
  let threw = "";
  try {
    createPracticeLink(setup0, { difficulty: "bogus" as unknown as never }).dispose();
  } catch (err) {
    threw = err instanceof Error ? err.message : String(err);
  }
  add("unknown difficulty refused", threw.includes("unknown difficulty"), threw);
}

// -- 1. one world's step cost, for the record --------------------------------

// The bot is a second full world sim per tick. This times one so the double
// cost is a number, not a feeling (see the conclusion at the bottom).
{
  const built = versusBattleWorld(setup0, [suggestVersusArmy(setup0, "maneuver"), practiceBotArmy(setup0)], {
    difficulty: DIFFICULTY, aiPlayers: [1],
  });
  built.world.flushSetup();
  built.world.deploying = false;
  const t0 = Date.now();
  const N = 200;
  for (let i = 0; i < N && built.world.outcome === null; i++) built.world.step();
  const dt = Date.now() - t0;
  console.log(
    "practice-check: " + built.world.tick + " solo ticks in " + dt + "ms (" + (dt / Math.max(1, built.world.tick)).toFixed(3) +
    "ms/tick incl. machine thinking)",
  );
}

// -- 2. play an epoch headlessly ----------------------------------------------

type EpochPlay = {
  started: boolean;
  startDetail: string;
  ticks: number;
  compared: number;
  badTick: number;
  botTick: number;
  moved: number;
  desync: string;
  failed: string;
  outcome: string;
  botOutcome: string;
};

/** Run one epoch of a practice link: human session, no human orders, bot AI. */
async function playEpoch(link: PracticeLink, setup: VersusSetup, humanArmy: ArmyList, maxTicks: number): Promise<EpochPlay> {
  const round = setup.round ?? 0;
  const built = versusBattleWorld(setup, [humanArmy, practiceBotArmy(setup)], {
    difficulty: DIFFICULTY, aiPlayers: [1],
  });
  const world = built.world;
  // The human's list crosses the same link the app uses; the bot builds from it.
  const resend = sendArmy(link.human, round, humanArmy);
  const deployment = new DeploymentSession(link.human, world, { player: 0, epoch: round, inputDelay: setup.inputDelay });
  const empty: EpochPlay = {
    started: false, startDetail: "", ticks: 0, compared: 0, badTick: -1, botTick: -1, moved: 0, desync: "", failed: "",
    outcome: "", botOutcome: "",
  };
  // The app readies from a user click, long after both sides subscribed. Ready
  // only once the bot has built (and subscribed): a deploy sent before the
  // bot's deployment exists is lost, and the epoch never starts.
  let guard = 0;
  while (link.botWorld() === null && guard++ < 1000) await sleep(5);
  if (link.botWorld() === null) {
    empty.startDetail = "bot never built its world";
    resend();
    deployment.dispose();
    return empty;
  }
  deployment.markReady();
  guard = 0;
  while (!deployment.canStart() && guard++ < 1000) await sleep(5);
  if (!deployment.canStart()) {
    empty.startDetail = "deployment never held both lists";
    resend();
    deployment.dispose();
    return empty;
  }
  const play: EpochPlay = { ...empty, started: true };
  const session = deployment.start({
    onDesync: (tick, local, remote) => {
      play.desync = "tick " + tick + ": " + (local >>> 0).toString(16) + " vs " + (remote >>> 0).toString(16);
    },
    onPeerLost: () => {
      if (!play.failed) play.failed = "peer lost";
    },
    onError: (reason) => {
      if (!play.failed) play.failed = reason;
    },
  });
  // The list arrived; stop the reconnect resends (per sendArmy's contract).
  resend();
  guard = 0;
  while (link.botWorld() === null && guard++ < 1000) await sleep(5);
  const botStart = link.botWorld();
  if (botStart === null) {
    play.startDetail = "bot never built its world";
    session.dispose();
    return { ...play, started: false };
  }
  const snapX = botStart.soldiers.x.slice();
  const snapY = botStart.soldiers.y.slice();
  const humanHashes = new Map<number, string>();
  let iter = 0;
  for (;;) {
    let steps = 0;
    while (
      steps < 8 && session.canAdvance() && !session.done && !session.desynced && !session.failed && !session.peerLost
    ) {
      session.step();
      steps++;
      humanHashes.set(world.tick, hashWorld(world));
    }
    if (session.done || session.desynced || session.failed || session.peerLost) break;
    if (world.tick >= maxTicks) break;
    if (iter++ > 120000) {
      play.failed = "human stalled at tick " + world.tick;
      break;
    }
    // Yield every lap: the bot's batches arrive on microtasks, and a tight
    // loop that never yields would starve them and stall itself.
    await sleep(0);
  }
  play.ticks = world.tick;
  play.outcome = world.outcome === null ? "" : world.outcome.winner + "/" + world.outcome.reason;
  // Let the bot catch up to the human's last tick, then compare every hash
  // tick both sides recorded. A fork anywhere shows up as a mismatch here
  // (and the sessions' own exchange would have desynced first).
  guard = 0;
  for (;;) {
    const bw = link.botWorld();
    if (bw === null || bw.tick >= world.tick || bw.outcome !== null) break;
    if (play.desync || session.desynced) break;
    if (guard++ > 3000) break;
    await sleep(5);
  }
  const botHashes = link.botHashes();
  for (const [t, h] of humanHashes) {
    const b = botHashes.get(t);
    if (b === undefined) continue;
    play.compared++;
    if (b !== h) {
      play.badTick = t;
      break;
    }
  }
  const bw = link.botWorld();
  play.botTick = bw === null ? -1 : bw.tick;
  if (bw !== null) {
    play.botOutcome = bw.outcome === null ? "" : bw.outcome.winner + "/" + bw.outcome.reason;
    let moved = 0;
    for (const m of bw.soldiersOf(1)) {
      moved += Math.abs(bw.soldiers.x[m] - snapX[m]) + Math.abs(bw.soldiers.y[m] - snapY[m]);
    }
    play.moved = moved;
  }
  session.dispose();
  return play;
}

const link = createPracticeLink(setup0, { difficulty: DIFFICULTY });
// The bot is the guest: the human must be the host (seat 0).
add("human is the host", link.human.selfId < link.human.remoteId, link.human.selfId + " vs " + link.human.remoteId);

const humanArmy0 = suggestVersusArmy(setup0, "maneuver");
const e0 = await playEpoch(link, setup0, humanArmy0, 600);
add("round 0 deployment completes", e0.started, e0.startDetail);
add("round 0 never desyncs", e0.started && e0.desync === "" && e0.badTick < 0, e0.desync || ("tick " + e0.badTick));
add("round 0 never fails", e0.started && e0.failed === "", e0.failed);
add("round 0 hashes compared on both worlds", e0.compared > 10, e0.compared + " ticks");
add("round 0 bot keeps up", e0.started && e0.botTick >= e0.ticks, "bot " + e0.botTick + " human " + e0.ticks);
// The machine must actually command: its soldiers move from where they stood.
add("round 0 bot acts (seat 1 moves)", e0.moved > 0, "moved " + e0.moved.toFixed(0));
if (e0.outcome !== "") {
  // Both worlds ran the same deterministic battle: same winner, same reason.
  add("round 0 same outcome both worlds", e0.outcome === e0.botOutcome, e0.outcome + " vs " + e0.botOutcome);
} else {
  add("round 0 stays in sync with no outcome yet", e0.ticks >= 600, e0.ticks + " ticks");
}

// -- 3. rematch: a fresh epoch on the same link -------------------------------

const setup1 = validateVersusSetup({ ...setup0, seed: 87, round: 1 });
{
  const prev = link.botWorld();
  // The host's setup tears the finished epoch down; the world goes away first.
  sendSetup(link.human, setup1);
  let guard = 0;
  while (link.botWorld() === prev && guard++ < 1000) await sleep(5);
  add("rematch tears the old epoch down", link.botWorld() === null || link.botWorld() !== prev);
}
const humanArmy1 = suggestVersusArmy(setup1, "defensive");
const e1 = await playEpoch(link, setup1, humanArmy1, 300);
add("round 1 deployment completes", e1.started, e1.startDetail);
add("round 1 never desyncs", e1.started && e1.desync === "" && e1.badTick < 0, e1.desync || ("tick " + e1.badTick));
add("round 1 hashes compared on both worlds", e1.compared > 5, e1.compared + " ticks");
add("round 1 bot acts (seat 1 moves)", e1.moved > 0, "moved " + e1.moved.toFixed(0));
if (e1.outcome !== "") {
  add("round 1 same outcome both worlds", e1.outcome === e1.botOutcome, e1.outcome + " vs " + e1.botOutcome);
}

// -- 4. dispose stops everything ----------------------------------------------

{
  const hashCount = link.botHashes().size;
  link.dispose();
  await sleep(150);
  add("dispose drops the bot world", link.botWorld() === null);
  add("dispose stops the bot ticker", link.botHashes().size === hashCount, hashCount + " hashes");
  add("dispose closes the link", link.human.state === "closed");
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
  console.log((c.ok ? "  ok   " : "  FAIL ") + c.name + (c.detail ? "  (" + c.detail + ")" : ""));
}
console.log("practice-check: " + (checks.length - failed) + "/" + checks.length + " passed");
if (failed > 0) process.exit(1);
