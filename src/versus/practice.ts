/**
 * Practice: a headless bot peer living in-process, behind a Transport.
 *
 * Online, the human's Transport carries a real guest over WebRTC; here the
 * other end is a bot in this same page (or Node process) that mirrors exactly
 * what a guest would do: it answers pings, trades armies per round, runs a
 * real DeploymentSession (staging nothing, marking ready at once) and then a
 * real LockstepSession stepped by the same ticker the client uses, on a world
 * built by the same `versusBattleWorld` the human side builds from. Because
 * both worlds run the sim's own ArmyAI for seat 1 with the same difficulty,
 * they stay in lockstep with no extra messages -- the session barrier is what
 * paces the bot, so it can neither run ahead of the human nor stall them.
 *
 * The bot's whole second-world cost is one extra sim step per tick, taken
 * only when the barrier lets a tick through; it builds no view, no renderer
 * and no fog drawing of its own (fog fields inside world.step are sim state,
 * identical on both peers).
 *
 * Contract: `createPracticeLink` returns the human end. The human MUST be the
 * host (`human.selfId < remoteId`), i.e. seat 0, and drives rematches exactly
 * like online (sendSetup with round + 1); the bot tears the finished epoch
 * down and starts the next world on the same link. The bot sends its army
 * only AFTER receiving the human's for a round -- the human subscribes for
 * armies when the picker opens, which is always before the bot could answer,
 * so no army can be missed (a send racing a later subscriber is lost).
 */

import { versusBattleWorld } from "../app/versus-battle.ts";
import { DIFFICULTIES, type DifficultyId } from "../content/difficulty.ts";
import { DOCTRINE_IDS } from "../content/doctrines.ts";
import { PRACTICE_DIFFICULTY_DEFAULT } from "../content/practice.ts";
import { suggestVersusArmy, validateVersusArmy, validateVersusSetup, type VersusSetup } from "../content/versus.ts";
import type { ArmyList } from "../content/army.ts";
import { hashWorld } from "../sim/hash.ts";
import type { World } from "../sim/world.ts";
import {
  answerPings,
  DeploymentSession,
  LockstepSession,
  sendArmy,
  waitForArmy,
} from "../net/session.ts";
import { startTicker, type Ticker } from "../net/ticker.ts";
import type { Transport, TransportState, Unsubscribe, WireMessage } from "../net/transport.ts";

/** The bot's list for a setup: deterministic in (seed, round), so rematches vary. */
export function practiceBotArmy(setup: VersusSetup): ArmyList {
  const known = validateVersusSetup(setup);
  const doctrine = DOCTRINE_IDS[(known.seed + (known.round ?? 0)) % DOCTRINE_IDS.length] ?? "maneuver";
  return suggestVersusArmy(known, doctrine);
}

/** An in-memory pair that behaves like the harness's Mem: fresh JSON per task. */
class PracticeTransport implements Transport {
  private peer_: PracticeTransport | null = null;
  private readonly handlers = new Set<(msg: WireMessage) => void>();
  private readonly closers = new Set<() => void>();
  private done = false;
  readonly reconnectDeadline = null;
  readonly selfId: string;
  readonly remoteId: string;
  constructor(selfId: string, remoteId: string) {
    this.selfId = selfId;
    this.remoteId = remoteId;
  }

  get state(): TransportState {
    return this.done ? "closed" : "open";
  }

  attach(peer: PracticeTransport): void {
    this.peer_ = peer;
  }

  send(msg: WireMessage): void {
    if (this.done) throw new Error("practice: send on a closed link");
    const peer = this.peer_;
    if (peer === null) throw new Error("practice: link has no peer");
    // Fresh JSON on a later task, never by reference: the human side must
    // behave exactly as it does over a real link.
    const copy = JSON.parse(JSON.stringify(msg)) as WireMessage;
    queueMicrotask(() => {
      if (!peer.done) for (const h of [...peer.handlers]) h(copy);
    });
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
    const peer = this.peer_;
    this.done = true;
    for (const h of [...this.closers]) h();
    peer?.close();
  }
}

export type PracticeLink = {
  /** The human end: seat 0, the host. Install it as the match transport. */
  readonly human: Transport;
  /** Stop the bot's ticker and sessions and close both ends. Idempotent. */
  dispose(): void;
  /** The bot's live world, or null between epochs. For tests and inspection. */
  botWorld(): World | null;
  /** The bot's world hash at each of its hash ticks in the current epoch. */
  botHashes(): ReadonlyMap<number, string>;
};

/**
 * Open a practice link for `initial` (round 0). The bot plays seat 1 with the
 * machine commanding at `difficulty`.
 *
 * Postcondition: the returned human transport is open and the bot has
 * subscribed for round 0's armies, so anything the human sends from here on
 * is received.
 */
export function createPracticeLink(initial: VersusSetup, opts: { difficulty?: DifficultyId } = {}): PracticeLink {
  const difficulty = opts.difficulty ?? PRACTICE_DIFFICULTY_DEFAULT;
  if (!Object.prototype.hasOwnProperty.call(DIFFICULTIES, difficulty)) {
    throw new Error("practice: unknown difficulty " + String(difficulty));
  }
  const setup0 = validateVersusSetup(initial);

  const human = new PracticeTransport("practice-human", "practice-machine");
  const bot = new PracticeTransport("practice-machine", "practice-human");
  human.attach(bot);
  bot.attach(human);

  let gone = false;
  let stopping = false;
  let current = setup0;
  let world: World | null = null;
  let deployment: DeploymentSession | null = null;
  let session: LockstepSession | null = null;
  let ticker: Ticker | null = null;
  const hashes = new Map<number, string>();
  const unsubs: Unsubscribe[] = [];
  unsubs.push(answerPings(bot));

  /** Drop the epoch's sessions. The link ticker lives on across rematches. */
  const stopEpoch = (): void => {
    deployment?.dispose();
    deployment = null;
    session?.dispose();
    session = null;
    world = null;
  };

  /** Halt the bot for good (protocol violation or worse); dispose() still works. */
  const halt = (): void => {
    if (stopping) return;
    stopping = true;
    ticker?.();
    ticker = null;
    stopEpoch();
  };

  const tick = (): void => {
    if (gone || stopping) return;
    if (deployment !== null) {
      if (deployment.failed || deployment.peerLost) {
        halt();
        return;
      }
      if (!deployment.ready && deployment.canStart()) {
        // The human's list arrived (they subscribed at battle open, long
        // before this runs): answering now cannot be missed, while answering
        // at army time would land before the human subscribed and be lost.
        try {
          deployment.markReady();
        } catch (err) {
          console.error("practice: deployment failed:", err);
          halt();
          return;
        }
      }
      if (deployment.canStart()) {
        try {
          session = deployment.start({
            onDesync: () => halt(),
            onPeerLost: () => halt(),
            onError: () => halt(),
          });
        } catch {
          // start() throws only when the handshake was never completed (a
          // caller-side bug): there is no epoch to continue.
          halt();
          return;
        }
        deployment = null;
      }
      return;
    }
    const s = session;
    const w = world;
    if (s === null || w === null) return;
    if (s.desynced || s.failed || s.peerLost || s.done) {
      if (!s.done) halt();
      return;
    }
    // The barrier paces the bot: it steps only ticks the human's batches
    // allow, so it can never run ahead. Five steps cap one wakeup's CPU.
    let steps = 0;
    while (steps < 5 && s.canAdvance() && !s.done && !s.desynced && !s.failed && !s.peerLost) {
      s.step();
      steps++;
    }
    const reached = w.tick;
    if (!s.done && reached % s.hashInterval === 0 && !hashes.has(reached)) {
      hashes.set(reached, hashWorld(w));
    }
  };

  const startEpoch = (setup: VersusSetup): void => {
    if (gone || stopping) return;
    stopEpoch();
    hashes.clear();
    current = setup;
    const round = setup.round ?? 0;
    const army = practiceBotArmy(setup);
    // The bot answers the human's list; it never sends first (a send racing
    // a later waitForArmy subscriber is lost, and the picker subscribes only
    // once it opens, always before the bot could answer this).
    void waitForArmy(bot, round).then(
      (raw) => {
        if (gone || stopping || (current.round ?? 0) !== round) return;
        let humanArmy: ArmyList;
        try {
          humanArmy = validateVersusArmy(raw, setup.budget);
        } catch (err) {
          // Unreachable through the real picker (it validates before sending).
          console.error("practice: refusing the human army:", err);
          halt();
          return;
        }
        if (gone || stopping || (current.round ?? 0) !== round) return;
        try {
          // Answer the human's list now that it is in: the picker subscribes
          // when it opens, always before this runs, so it cannot be missed.
          sendArmy(bot, round, army);
        } catch {
          // The link closed mid-answer; dispose() deals with the rest.
          return;
        }
        // Same function the human side builds from: same config, same AI
        // seats, same difficulty, so the hashes must agree every interval.
        const built = versusBattleWorld(setup, [humanArmy, army], { difficulty, aiPlayers: [1] });
        world = built.world;
        deployment = new DeploymentSession(bot, built.world, {
          player: 1,
          epoch: round,
          inputDelay: setup.inputDelay,
        });
        // The machine stages no setup orders; tick() marks it ready once the
        // human's list is in, so the answer cannot predate their subscription.
      },
      () => {
        // The link closed while waiting: dispose() deals with the rest.
      },
    );
    if (ticker === null) ticker = startTicker(tick);
  };

  unsubs.push(
    bot.onMessage((msg) => {
      if (gone || msg.t !== "setup") return;
      let next: VersusSetup;
      try {
        next = validateVersusSetup(msg.setup);
      } catch {
        return;
      }
      if ((next.round ?? 0) <= (current.round ?? 0)) return;
      startEpoch(next);
    }),
  );

  startEpoch(setup0);

  return {
    human,
    dispose: () => {
      if (gone) return;
      gone = true;
      for (const u of unsubs) u();
      unsubs.length = 0;
      ticker?.();
      ticker = null;
      stopEpoch();
      try {
        human.close();
      } catch {
        // Already closed by the human side.
      }
    },
    botWorld: () => world,
    botHashes: () => hashes,
  };
}
