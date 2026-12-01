/**
 * Deterministic lockstep session over a Transport.
 *
 * Two peers run the SAME World: every tick each peer broadcasts the orders it
 * issued for one future tick (possibly none -- the barrier needs the silence
 * too) and neither peer simulates tick T until it holds BOTH players' orders
 * for T. Orders issued at tick t take effect at t + inputDelay, which is what
 * gives a live player's keystrokes time to reach the other peer before the
 * tick that needs them. The first inputDelay ticks are pre-filled as empty on
 * both sides, so the match can start stepping immediately.
 *
 * The caller owns the clock: pump the transport, then call step() while
 * canAdvance() is true. (net/ticker.ts gives a clock that keeps running in a
 * background tab.)
 *
 * Deployment is a handshake phase before the session: while the world is
 * deploying, each peer stages setup orders in a DeploymentSession and sends
 * them as one `deployed` list. When both lists are held each peer applies
 * both identically, ends deployment, and start() hands back a live
 * LockstepSession at tick 0. In net mode the commander must stage through
 * deploy() and never call world.flushSetup() itself: flushing locally would
 * apply one peer's setup outside the barrier both peers share.
 *
 * Match epochs: every match-scoped message carries the epoch `m` of the match
 * it belongs to (0 for the first match on a transport, +1 per rematch), and
 * a session silently drops every other epoch. That is what keeps a batch the
 * peer sent for ticks past the last match's outcome out of the next match.
 *
 * Failure policy. Caller mistakes (stepping without the barrier, issuing
 * after the session halted, starting without both lists) throw: they are
 * bugs in the app loop, which is where they surface. Protocol violations by
 * the PEER (a duplicate, stale or out-of-order batch, an order stamped for
 * the wrong tick or player) arrive inside the transport's callbacks, where a
 * throw would be swallowed and leave the game frozen with no UI; they halt
 * the session instead (`failed`, `failureReason`) and report once via
 * `onError`. A hash mismatch halts the session too (`desynced`, onDesync).
 *
 * Reconnects: when the transport drops and comes back (transport.ts), each
 * side sends `resume { have }` -- the next of the peer's orders batches it
 * still needs -- and holds its own sends until the peer's resume arrives.
 * The answer to a resume is a replay, from this match's send history, of the
 * deployment list, every orders batch from `have` on and the hashes that may
 * have been lost with them. Batches and hashes that arrive twice after a
 * resume are dropped quietly; before any resume they are still violations.
 */

import { hashWorld } from "../sim/hash.ts";
import type { Order, OrderBody } from "../sim/orders.ts";
import type { World } from "../sim/world.ts";
import { isHost, type Transport, type Unsubscribe, type WireMessage } from "./transport.ts";

/** Ticks of grace between issuing an order and the tick it takes effect. */
export const DEFAULT_INPUT_DELAY = 3;
/** Bounds for an input delay picked from a measured round trip ({@link inputDelayForRtt}). */
export const MIN_INPUT_DELAY = 3;
export const MAX_INPUT_DELAY = 10;
/** Milliseconds per sim tick (the sim runs at a fixed 20 Hz). */
export const TICK_MS = 50;
/** How often peers compare world hashes, in ticks. */
export const DEFAULT_HASH_INTERVAL = 20;
/** Replays asked for one missing batch before a gap counts as a protocol violation. */
const MAX_GAP_REPLAYS = 3;

/** The epoch on match-scoped messages; undefined for the rest. */
function epochOf(msg: WireMessage): number | undefined {
  switch (msg.t) {
    case "orders":
    case "hash":
    case "deployed":
    case "resume":
    case "army":
      return msg.m;
    default:
      return undefined;
  }
}

function checkEpoch(epoch: number): number {
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error("lockstep: epoch must be an integer >= 0, got " + epoch);
  }
  return epoch;
}

/**
 * What one peer has sent in the current match, and the hold-and-replay half
 * of the resume exchange. Owned by the DeploymentSession and handed to the
 * LockstepSession at start(), so a reconnect during either phase (or across
 * the handover) replays everything the peer may have lost.
 *
 * History is pruned as the peer proves receipt: its orders batch for tick T
 * is flushed only after it simulated T - inputDelay, which needed OUR batch
 * for T - inputDelay, so everything we sent before that batch has arrived.
 */
class MatchOutbox {
  readonly transport: Transport;
  readonly epoch: number;
  /** Our deployment list, kept whole: a peer still deploying may need it again. */
  private deployed: WireMessage | null = null;
  /** Orders batches by tick, in send (= tick) order. */
  private readonly orders = new Map<number, WireMessage>();
  /** Hashes by tick, in send order. */
  private readonly hashes = new Map<number, WireMessage>();
  /** We sent a resume and hold our sends until the peer's resume answers it. */
  holding = false;
  /** A resume happened in this match: duplicates are expected from now on. */
  resumed = false;
  /**
   * How far before `have` lost hashes can reach: the input delay once a
   * LockstepSession owns this history; 0 while deploying (no hashes yet).
   */
  hashWindow = 0;
  /** The peer's resume `have`, received while our own link still read as down: answered on reconnect. */
  private pending: number | null = null;

  constructor(transport: Transport, epoch: number) {
    this.transport = transport;
    this.epoch = epoch;
  }

  /** Sends go out only on an open link with no resume pending; history keeps them either way. */
  private emit(msg: WireMessage): void {
    if (this.transport.state === "open" && !this.holding) this.transport.send(msg);
  }

  sendDeployed(orders: readonly Order[]): void {
    const msg: WireMessage = { t: "deployed", m: this.epoch, orders };
    this.deployed = msg;
    this.emit(msg);
  }

  sendOrders(tick: number, orders: readonly Order[]): void {
    const msg: WireMessage = { t: "orders", m: this.epoch, tick, orders };
    this.orders.set(tick, msg);
    this.emit(msg);
  }

  sendHash(tick: number, hash: number): void {
    const msg: WireMessage = { t: "hash", m: this.epoch, tick, hash };
    this.hashes.set(tick, msg);
    this.emit(msg);
  }

  /** How many orders batches and hashes are kept for replay (for tests). */
  get historySize(): number {
    return this.orders.size + this.hashes.size;
  }

  /** The peer holds our batches up to `received`: forget what can never be asked for again. */
  prune(received: number, inputDelay: number): void {
    for (const tick of this.orders.keys()) {
      if (tick > received) break;
      this.orders.delete(tick);
    }
    for (const tick of this.hashes.keys()) {
      if (tick > received - inputDelay) break;
      this.hashes.delete(tick);
    }
  }

  /**
   * Our link came back: say what we still need, and hold sends until the
   * peer answers. If the peer's resume already arrived (it reconnected
   * first and its request beat our reconnect event), that IS the answer:
   * replay for it now and do not hold, since the peer -- holding itself --
   * will answer ours with its replay but no further resume.
   */
  beginResume(have: number): boolean {
    if (this.transport.state !== "open") return false;
    this.resumed = true;
    this.transport.send({ t: "resume", m: this.epoch, have });
    const pending = this.pending;
    this.pending = null;
    if (pending === null) {
      this.holding = true;
      return true;
    }
    this.holding = false;
    this.replay(pending);
    return true;
  }

  /**
   * The peer's resume: replay what it may have lost, in send order, and end
   * our hold. If we were not holding (the peer saw a drop we never saw, or
   * its resume beat our own reconnect event) we answer with our own resume
   * so the exchange runs both ways; a holding side never answers, which is
   * what ends the exchange.
   *
   * A resume that arrives while our own link still reads as down (the
   * peer re-paired first) cannot be answered yet; it waits for our own
   * reconnect event (beginResume).
   */
  answerResume(have: number, ourHave: number): void {
    this.resumed = true;
    if (this.transport.state !== "open") {
      if (this.pending === null || have < this.pending) this.pending = have;
      return;
    }
    const wasHolding = this.holding;
    this.holding = false;
    if (!wasHolding) this.transport.send({ t: "resume", m: this.epoch, have: ourHave });
    this.replay(have);
  }

  /**
   * Resend our deployment, our batches from `have` on, and the hashes that
   * may have been lost with them: our hash for H went out between our
   * batches H - 1 + delay and H + delay, so a peer missing batch `have` may
   * have lost every hash from have - delay on.
   */
  private replay(have: number): void {
    if (this.deployed !== null) this.transport.send(this.deployed);
    for (const [tick, msg] of this.orders) {
      if (tick >= have) this.transport.send(msg);
    }
    for (const [tick, msg] of this.hashes) {
      if (tick >= have - this.hashWindow) this.transport.send(msg);
    }
  }
}

export interface LockstepOptions {
  /** This peer's player index. Defaults to host = 0, guest = 1. */
  readonly player?: number;
  /** Ticks between issue and effect. Must be >= 1, and the same on both peers. */
  readonly inputDelay?: number;
  /** Hash exchange period in ticks. Must be >= 1. */
  readonly hashInterval?: number;
  /** The match epoch (0 for the first match on a transport, +1 per rematch). Default 0. */
  readonly epoch?: number;
  /** Fires once, at the first hash mismatch; the session is halted. */
  readonly onDesync?: (tick: number, localHash: number, remoteHash: number) => void;
  /** Fires once when the remote peer is gone for good (after any reconnect grace). */
  readonly onPeerLost?: () => void;
  /** Fires once when the peer breaks the protocol; the session is halted (`failed`). */
  readonly onError?: (reason: string) => void;
  /**
   * @internal Handoff from the deployment phase: session messages the peer
   * sent before this session was constructed, and the match's send history.
   * Never set by the UI.
   */
  readonly handoff?: DeploymentHandoff;
}

/** @internal What a DeploymentSession hands its LockstepSession. Opaque outside this file. */
export interface DeploymentHandoff {
  readonly early: readonly WireMessage[];
  readonly outbox: MatchOutbox;
}

export class LockstepSession {
  readonly world: World;
  readonly player: number;
  readonly remotePlayer: number;
  readonly inputDelay: number;
  readonly hashInterval: number;
  readonly epoch: number;

  private readonly transport: Transport;
  private readonly outbox: MatchOutbox;
  private readonly onDesync?: (tick: number, localHash: number, remoteHash: number) => void;
  private readonly onPeerLost?: () => void;
  private readonly onError?: (reason: string) => void;

  /** Orders issued locally per future tick, not yet broadcast. */
  private readonly localOut = new Map<number, Order[]>();
  /** Remote orders per tick not yet simulated. Ticks [0, inputDelay) start pre-filled as empty. */
  private readonly remote = new Map<number, Order[]>();
  /** The next remote batch the ordered stream must carry; every batch before it is held. */
  private remoteNext: number;
  /** Our own hashes at hash ticks, awaiting the remote's for comparison. */
  private readonly localHashes = new Map<number, number>();
  /** Remote hashes that arrived before we simulated their tick. */
  private readonly remoteHashes = new Map<number, number>();
  /** Next tick whose local batch has not been broadcast. */
  private sentUpTo: number;
  private desync = false;
  private failure: string | null = null;
  private gone = false;
  /** The remoteNext we last asked a replay for after a gap, and how often. */
  private gapAt = -1;
  private gapAsks = 0;
  private readonly unsubs: Unsubscribe[];

  constructor(transport: Transport, world: World, opts: LockstepOptions = {}) {
    const inputDelay = opts.inputDelay ?? DEFAULT_INPUT_DELAY;
    if (!Number.isInteger(inputDelay) || inputDelay < 1) {
      throw new Error("lockstep: inputDelay must be an integer >= 1, got " + inputDelay);
    }
    const hashInterval = opts.hashInterval ?? DEFAULT_HASH_INTERVAL;
    if (!Number.isInteger(hashInterval) || hashInterval < 1) {
      throw new Error("lockstep: hashInterval must be an integer >= 1, got " + hashInterval);
    }
    const player = opts.player ?? (isHost(transport) ? 0 : 1);
    if (player !== 0 && player !== 1) {
      throw new Error("lockstep: player must be 0 or 1, got " + player);
    }
    const epoch = checkEpoch(opts.handoff?.outbox.epoch ?? opts.epoch ?? 0);
    if (opts.epoch !== undefined && opts.epoch !== epoch) {
      throw new Error("lockstep: epoch " + opts.epoch + " differs from the deployment's " + epoch);
    }
    this.transport = transport;
    this.world = world;
    this.player = player;
    this.remotePlayer = 1 - player;
    this.inputDelay = inputDelay;
    this.hashInterval = hashInterval;
    this.epoch = epoch;
    this.outbox = opts.handoff?.outbox ?? new MatchOutbox(transport, epoch);
    this.outbox.hashWindow = inputDelay;
    this.onDesync = opts.onDesync;
    this.onPeerLost = opts.onPeerLost;
    this.onError = opts.onError;
    for (let t = 0; t < inputDelay; t++) this.remote.set(t, []);
    this.remoteNext = inputDelay;
    this.sentUpTo = inputDelay;
    this.unsubs = [
      transport.onMessage((msg) => this.handleMessage(msg)),
      transport.onClose(() => {
        if (this.gone) return;
        this.gone = true;
        this.onPeerLost?.();
      }),
      transport.onReconnect(() => {
        if (!this.halted) this.outbox.beginResume(this.remoteNext);
      }),
    ];
    if (transport.state === "closed") this.gone = true;
    // Deployment handoff, in arrival order while no live message can interleave.
    for (const msg of opts.handoff?.early ?? []) this.handleMessage(msg);
  }

  /** True once a hash mismatch halted the session. step() throws from then on. */
  get desynced(): boolean {
    return this.desync;
  }

  /** True once the peer broke the protocol and the session halted. See {@link failureReason}. */
  get failed(): boolean {
    return this.failure !== null;
  }

  /** Why the session failed, for the UI; null while it has not. */
  get failureReason(): string | null {
    return this.failure;
  }

  /** True once the remote peer is gone for good. The barrier can never fill again. */
  get peerLost(): boolean {
    return this.gone;
  }

  /**
   * True while the link is down, or back up but still mid-resume. The match
   * is not over: show "opponent reconnecting" (see {@link reconnectSecondsLeft}).
   */
  get reconnecting(): boolean {
    return !this.gone && (this.transport.state === "reconnecting" || this.outbox.holding);
  }

  /** Whole seconds left in the transport's reconnect grace, or null when not reconnecting. */
  get reconnectSecondsLeft(): number | null {
    return secondsLeft(this.transport);
  }

  /** How many sent batches and hashes are kept for a resume replay (bounded by pruning). */
  get historySize(): number {
    return this.outbox.historySize;
  }

  /** True once the world's battle has an outcome. There is nothing left to step. */
  get done(): boolean {
    return this.world.outcome !== null;
  }

  private get halted(): boolean {
    return this.desync || this.failure !== null;
  }

  /**
   * Stamp an order for tick + inputDelay and queue it for broadcast.
   *
   * Postcondition: the returned order is in this world's queue for its tick,
   * and it will be broadcast exactly once (plus resume replays), when the
   * session steps far enough that no further local order can share its tick.
   */
  issue(body: OrderBody): Order {
    if (this.desync) throw new Error("lockstep: session halted after desync");
    if (this.failure !== null) throw new Error("lockstep: session halted: " + this.failure);
    if (this.gone) throw new Error("lockstep: peer is gone");
    const target = this.world.tick + this.inputDelay;
    const order = this.world.orders.issue(body, this.player, target);
    let slot = this.localOut.get(target);
    if (slot === undefined) {
      slot = [];
      this.localOut.set(target, slot);
    }
    slot.push(order);
    return order;
  }

  /**
   * True when tick world.tick may be simulated: both players' orders for it
   * are held. The local side is complete by construction (issue() stamps
   * tick + delay, so nothing issued now can belong to an older tick), leaving
   * the remote batch as the one thing that can be missing. A dropped link
   * does not stop this by itself: ticks whose orders are already held still
   * step while the opponent reconnects.
   */
  canAdvance(): boolean {
    if (this.halted || this.gone) return false;
    return this.remote.has(this.world.tick);
  }

  /**
   * Simulate one tick: apply both players' orders for world.tick, broadcast
   * the local batch whose tick just closed, and exchange a hash on hash ticks.
   * Throws unless canAdvance() (loud barrier), after a desync or failure,
   * after the peer is lost, or when the battle is over (use done to stop).
   */
  step(): void {
    if (this.desync) throw new Error("lockstep: session halted after desync");
    if (this.failure !== null) throw new Error("lockstep: session halted: " + this.failure);
    if (this.gone) throw new Error("lockstep: peer is gone");
    if (this.done) throw new Error("lockstep: the battle is over");
    const tick = this.world.tick;
    if (!this.remote.has(tick)) {
      throw new Error("lockstep: missing remote orders for tick " + tick);
    }
    // Both batches for `tick` are already in world.orders: the local one via
    // issue(), the remote one pushed on receipt. drain() applies exactly them.
    this.world.step();
    this.remote.delete(tick);
    // world.step() always advances the tick unless the battle just ended; the
    // done gate above means it advanced, so the local batch for tick + delay
    // just closed (no later issue can share its tick) and goes out now.
    if (!this.done) this.flush(tick + this.inputDelay);
    const reached = this.world.tick;
    if (!this.done && reached % this.hashInterval === 0) this.exchangeHash(reached);
  }

  /** Detach from the transport. The transport itself stays open. */
  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
  }

  private flush(tick: number): void {
    if (tick !== this.sentUpTo) {
      throw new Error(
        "lockstep: internal error: broadcasting tick " + tick + " but sentUpTo is " + this.sentUpTo,
      );
    }
    const batch = this.localOut.get(tick) ?? [];
    this.localOut.delete(tick);
    this.sentUpTo = tick + 1;
    this.outbox.sendOrders(tick, batch);
  }

  private exchangeHash(tick: number): void {
    // hashWorld's 8-hex-digit fingerprint, as the uint32 the wire carries.
    const local = Number.parseInt(hashWorld(this.world), 16) >>> 0;
    this.outbox.sendHash(tick, local);
    const remote = this.remoteHashes.get(tick);
    if (remote === undefined) {
      this.localHashes.set(tick, local);
      return;
    }
    this.remoteHashes.delete(tick);
    this.checkHash(tick, local, remote);
  }

  private fail(reason: string): void {
    if (this.halted) return;
    this.failure = reason;
    this.onError?.(reason);
  }

  /**
   * Never throws: this runs inside the transport's callbacks. Anything the
   * peer gets wrong becomes fail(), anything that is not ours is dropped.
   */
  private handleMessage(msg: WireMessage): void {
    if (this.halted) return;
    const m = epochOf(msg);
    // Another match's traffic (the last one's tail, or a rematch already
    // under way on the peer): not ours, and never an error.
    if (m !== undefined && m !== this.epoch) return;
    if (msg.t === "orders") this.handleOrders(msg.tick, msg.orders);
    else if (msg.t === "hash") this.handleHash(msg.tick, msg.hash);
    else if (msg.t === "resume") this.outbox.answerResume(msg.have, this.remoteNext);
    // setup/ready/deployed/army belong to earlier phases; ping/pong to the link.
  }

  private handleOrders(tick: number, orders: readonly Order[]): void {
    if (!Number.isInteger(tick) || tick < 0) {
      this.fail("remote sent orders for invalid tick " + tick);
      return;
    }
    if (tick < this.remoteNext) {
      // A resume replays from what we asked for, which can overlap what was
      // already in flight: expected then, a protocol violation otherwise.
      if (this.outbox.resumed) return;
      this.fail(
        tick < this.world.tick
          ? "remote orders for tick " + tick + " arrived after tick " + this.world.tick + " was already applied"
          : "duplicate remote orders for tick " + tick,
      );
      return;
    }
    if (tick > this.remoteNext) {
      this.handleGap(tick);
      return;
    }
    if (!Array.isArray(orders)) {
      this.fail("remote orders for tick " + tick + " are not an array");
      return;
    }
    for (const o of orders) {
      if (typeof o !== "object" || o === null) {
        this.fail("remote batch for tick " + tick + " holds a non-object");
        return;
      }
      if (o.tick !== tick) {
        this.fail("remote order stamped for tick " + o.tick + " inside batch for tick " + tick);
        return;
      }
      if (o.player !== this.remotePlayer) {
        this.fail("remote order from player " + o.player);
        return;
      }
      if (!Number.isInteger(o.seq) || o.seq < 1) {
        this.fail("remote order with invalid seq " + o.seq);
        return;
      }
    }
    this.remote.set(tick, [...orders]);
    this.remoteNext = tick + 1;
    for (const o of orders) this.world.orders.push(o);
    // The peer flushes batch T only after simulating T - delay, which needed
    // our batch for T - delay: everything we sent up to there has arrived.
    this.outbox.prune(tick - this.inputDelay, this.inputDelay);
  }

  /**
   * A batch past the one we need: on a reliable ordered link that only
   * happens when a drop lost batches the peer did not know were lost (it
   * never saw the drop, so it never resumed). Drop the early batch -- the
   * replay will carry it again -- and ask for a replay from what we need,
   * once per gap. A peer that still skips the tick after three replays is
   * broken, not unlucky.
   */
  private handleGap(tick: number): void {
    if (this.outbox.holding) return; // a resume is already out; its replay will fill the gap
    if (this.gapAt !== this.remoteNext) {
      this.gapAt = this.remoteNext;
      this.gapAsks = 0;
    }
    if (this.gapAsks >= MAX_GAP_REPLAYS) {
      this.fail("remote orders for tick " + tick + " skipped tick " + this.remoteNext);
      return;
    }
    // A link still marked down asks on reconnect instead (onReconnect).
    if (this.outbox.beginResume(this.remoteNext)) this.gapAsks++;
  }

  private handleHash(tick: number, hash: number): void {
    if (!Number.isInteger(tick) || tick < 0) {
      this.fail("remote sent hash for invalid tick " + tick);
      return;
    }
    if (!Number.isInteger(hash)) {
      this.fail("remote sent non-integer hash for tick " + tick);
      return;
    }
    const local = this.localHashes.get(tick);
    if (local !== undefined) {
      this.localHashes.delete(tick);
      this.checkHash(tick, local, hash);
      return;
    }
    if (tick <= this.world.tick || this.remoteHashes.has(tick)) {
      // Already compared (or already held): a resume replay, or a violation.
      if (this.outbox.resumed) return;
      this.fail(
        tick <= this.world.tick
          ? "late remote hash for already-passed tick " + tick
          : "duplicate remote hash for tick " + tick,
      );
      return;
    }
    this.remoteHashes.set(tick, hash);
  }

  private checkHash(tick: number, local: number, remote: number): void {
    if (local === remote) return;
    this.desync = true;
    this.onDesync?.(tick, local, remote);
  }
}

/**
 * The deployment handshake: both peers' setup before tick 0.
 *
 * While the world is deploying the clock is held, so setup orders cannot go
 * through the session barrier -- there is no tick T to need them for. Instead
 * each peer stages its setup (place/formation/group, in the order the player
 * made them) here and broadcasts the whole list once with markReady(). When
 * both lists are held, start() pushes both in canonical order (player 0 then
 * 1, then seq), applies them with world.flushSetup(), ends deployment, and
 * returns the live LockstepSession at tick 0. Both peers therefore apply the
 * same orders in the same order at the same point, and neither ever applies
 * one peer's setup alone.
 *
 * The session stays agnostic to order kinds: this class never inspects what a
 * staged order does, only its envelope (tick 0, owning player, sane seq).
 */
export interface DeploymentOptions {
  /** This peer's player index. Defaults to host = 0, guest = 1. */
  readonly player?: number;
  /**
   * The input delay the match will run at (the same on both peers): the
   * default for start(), and where the peer's first orders batch falls.
   */
  readonly inputDelay?: number;
  /** The match epoch (0 for the first match on a transport, +1 per rematch). Default 0. */
  readonly epoch?: number;
  /** Fires once when the remote peer is gone for good (after any reconnect grace). */
  readonly onPeerLost?: () => void;
  /**
   * Fires once when the peer breaks the protocol; deployment is halted
   * (`failed`). Also the default onError of the session start() returns.
   */
  readonly onError?: (reason: string) => void;
}

export class DeploymentSession {
  readonly world: World;
  readonly player: number;
  readonly remotePlayer: number;
  readonly epoch: number;
  readonly inputDelay: number;

  private readonly transport: Transport;
  private readonly outbox: MatchOutbox;
  private readonly onPeerLost?: () => void;
  private readonly onError?: (reason: string) => void;
  /** Staged local setup, in staging order. Never in world.orders until start(). */
  private readonly local: Order[] = [];
  private nextSeq = 1;
  private sent = false;
  private remote: Order[] | null = null;
  /**
   * Session messages from a peer that started first: it may step (and send)
   * before we call start(). Buffered in arrival order and replayed into the
   * session start() constructs.
   */
  private readonly early: WireMessage[] = [];
  /**
   * The next remote orders batch we would need: the peer's first batch is
   * tick inputDelay, and this advances only through a contiguous run (a
   * batch past a gap is buffered, but the resume still asks from the gap).
   */
  private earlyNext: number;
  private failure: string | null = null;
  private gone = false;
  private readonly unsubs: Unsubscribe[];

  constructor(transport: Transport, world: World, opts: DeploymentOptions = {}) {
    if (!world.deploying) {
      throw new Error("lockstep: deployment needs a deploying world");
    }
    const player = opts.player ?? (isHost(transport) ? 0 : 1);
    if (player !== 0 && player !== 1) {
      throw new Error("lockstep: player must be 0 or 1, got " + player);
    }
    this.transport = transport;
    this.world = world;
    this.player = player;
    this.remotePlayer = 1 - player;
    this.epoch = checkEpoch(opts.epoch ?? 0);
    const inputDelay = opts.inputDelay ?? DEFAULT_INPUT_DELAY;
    if (!Number.isInteger(inputDelay) || inputDelay < 1) {
      throw new Error("lockstep: inputDelay must be an integer >= 1, got " + inputDelay);
    }
    this.inputDelay = inputDelay;
    this.earlyNext = inputDelay;
    this.outbox = new MatchOutbox(transport, this.epoch);
    this.onPeerLost = opts.onPeerLost;
    this.onError = opts.onError;
    this.unsubs = [
      transport.onMessage((msg) => this.handleMessage(msg)),
      transport.onClose(() => {
        if (this.gone) return;
        this.gone = true;
        this.onPeerLost?.();
      }),
      transport.onReconnect(() => {
        if (this.failure === null) this.outbox.beginResume(this.earlyNext);
      }),
    ];
    if (transport.state === "closed") this.gone = true;
  }

  /** True once the remote peer is gone for good. start() can never succeed. */
  get peerLost(): boolean {
    return this.gone;
  }

  /** True once the peer broke the protocol and deployment halted. See {@link failureReason}. */
  get failed(): boolean {
    return this.failure !== null;
  }

  /** Why deployment failed, for the UI; null while it has not. */
  get failureReason(): string | null {
    return this.failure;
  }

  /** True while the link is down or mid-resume; see LockstepSession.reconnecting. */
  get reconnecting(): boolean {
    return !this.gone && (this.transport.state === "reconnecting" || this.outbox.holding);
  }

  /** Whole seconds left in the transport's reconnect grace, or null when not reconnecting. */
  get reconnectSecondsLeft(): number | null {
    return secondsLeft(this.transport);
  }

  /** True once the local list is broadcast. */
  get ready(): boolean {
    return this.sent;
  }

  /** True when both setup lists are held: start() will succeed. */
  canStart(): boolean {
    return !this.gone && this.failure === null && this.remote !== null;
  }

  /**
   * Stage one setup order for tick 0. Must precede markReady().
   *
   * The order is stamped but NOT enqueued: nothing touches world.orders until
   * start(), so an app loop stepping the deploying world can never partially
   * apply one peer's setup (applySetupOrders drains whatever is queued).
   * Seq comes from staging order; it cannot collide with the later session's
   * queue seqs because those stamp ticks >= inputDelay while these stamp 0,
   * and the queue sorts by (tick, player, seq).
   */
  deploy(body: OrderBody): Order {
    if (this.gone) throw new Error("lockstep: peer is gone");
    if (this.sent) throw new Error("lockstep: setup already broadcast");
    const order: Order = { ...body, tick: 0, player: this.player, seq: this.nextSeq++ };
    this.local.push(order);
    return order;
  }

  /** Broadcast the staged list. Idempotent staging ends here. */
  markReady(): void {
    if (this.gone) throw new Error("lockstep: peer is gone");
    if (this.sent) throw new Error("lockstep: already marked ready");
    this.sent = true;
    this.outbox.sendDeployed([...this.local]);
  }

  /**
   * Apply both setup lists identically on both peers, end deployment, and
   * return the live session at tick 0.
   *
   * Preconditions: markReady() called and the remote list received
   * (canStart()), else throws. Postconditions: world.orders holds both lists
   * in canonical order, the setup is applied, world.deploying is false, and
   * the returned session owns the transport subscription, this match's send
   * history and any resume in progress. `onError` and `inputDelay` default
   * to the deployment's own; a different inputDelay is a caller error.
   */
  start(sessionOpts?: Omit<LockstepOptions, "player" | "epoch" | "handoff">): LockstepSession {
    if (sessionOpts?.inputDelay !== undefined && sessionOpts.inputDelay !== this.inputDelay) {
      throw new Error(
        "lockstep: start() inputDelay " + sessionOpts.inputDelay + " differs from the deployment's " + this.inputDelay,
      );
    }
    if (this.gone) throw new Error("lockstep: peer is gone");
    if (this.failure !== null) throw new Error("lockstep: deployment failed: " + this.failure);
    if (this.remote === null) throw new Error("lockstep: remote deployment not received");
    if (!this.sent) throw new Error("lockstep: mark ready before starting");
    const all = [...this.local, ...this.remote].sort((x, y) => x.player - y.player || x.seq - y.seq);
    for (const o of all) this.world.orders.push(o);
    this.world.flushSetup();
    this.world.deploying = false;
    const session = new LockstepSession(this.transport, this.world, {
      onError: this.onError,
      inputDelay: this.inputDelay,
      ...sessionOpts,
      player: this.player,
      handoff: { early: this.early, outbox: this.outbox },
    });
    this.dispose();
    return session;
  }

  /** Detach from the transport. The transport itself stays open. */
  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
  }

  private fail(reason: string): void {
    if (this.failure !== null) return;
    this.failure = reason;
    this.onError?.(reason);
  }

  /** Never throws: this runs inside the transport's callbacks. */
  private handleMessage(msg: WireMessage): void {
    if (this.failure !== null) return;
    const m = epochOf(msg);
    if (m !== undefined && m !== this.epoch) return;
    if (msg.t === "deployed") {
      this.handleDeployed(msg.orders);
      return;
    }
    if (msg.t === "orders" || msg.t === "hash") {
      if (msg.t === "orders" && msg.tick === this.earlyNext) this.earlyNext = msg.tick + 1;
      this.early.push(msg);
      return;
    }
    if (msg.t === "resume") {
      this.outbox.answerResume(msg.have, this.earlyNext);
      return;
    }
    // setup/ready/army belong to the earlier handshake phases.
  }

  private handleDeployed(orders: readonly Order[]): void {
    if (this.remote !== null) {
      if (!this.outbox.resumed) this.fail("duplicate remote deployment");
      return;
    }
    if (!Array.isArray(orders)) {
      this.fail("remote deployment is not an orders array");
      return;
    }
    for (const o of orders) {
      if (typeof o !== "object" || o === null) {
        this.fail("remote deployment holds a non-object");
        return;
      }
      if (o.tick !== 0) {
        this.fail("remote setup order stamped tick " + o.tick + ", want 0");
        return;
      }
      if (o.player !== this.remotePlayer) {
        this.fail("remote setup order from player " + o.player);
        return;
      }
      if (!Number.isInteger(o.seq) || o.seq < 1) {
        this.fail("remote setup order with invalid seq " + o.seq);
        return;
      }
    }
    this.remote = [...orders];
  }
}

/** Whole seconds until the transport's reconnect grace ends; null when not reconnecting. */
function secondsLeft(transport: Transport, now = Date.now()): number | null {
  const deadline = transport.reconnectDeadline;
  if (transport.state !== "reconnecting" || deadline === null) return null;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

// -- handshake ---------------------------------------------------------------

/**
 * Host -> guest, once, before the first tick: the agreed match. Host-owned:
 * throws on a guest transport. The guest answers with sendReady once its
 * world is built; the host's waitForReady resolves and the match may begin.
 */
export function sendSetup(transport: Transport, setup: unknown): void {
  if (!isHost(transport)) throw new Error("lockstep: only the host sends setup");
  transport.send({ t: "setup", setup });
}

/** Guest -> host: setup received and the world built. Throws on host. */
export function sendReady(transport: Transport): void {
  if (isHost(transport)) throw new Error("lockstep: only the guest sends ready");
  transport.send({ t: "ready" });
}

/** Resolves with the setup payload when the host's setup arrives. */
export function waitForSetup(transport: Transport): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const unsubMessage = transport.onMessage((msg: WireMessage) => {
      if (msg.t === "setup") {
        unsubMessage();
        unsubClose();
        resolve(msg.setup);
      }
    });
    const unsubClose = transport.onClose(() => {
      unsubMessage();
      reject(new Error("lockstep: peer left before setup arrived"));
    });
  });
}

/** Resolves when the guest's ready arrives. */
export function waitForReady(transport: Transport): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const unsubMessage = transport.onMessage((msg: WireMessage) => {
      if (msg.t === "ready") {
        unsubMessage();
        unsubClose();
        resolve();
      }
    });
    const unsubClose = transport.onClose(() => {
      unsubMessage();
      reject(new Error("lockstep: peer left before ready arrived"));
    });
  });
}

// -- army exchange -------------------------------------------------------------

/**
 * Send this peer's picked army for match `epoch`. The payload is opaque here;
 * the receiver validates it (content/army.ts `validate`).
 *
 * The pick happens before any session exists, so there is no send history
 * to replay it from: instead the army is sent again on every reconnect until
 * the returned function is called (call it once deployment starts). The
 * receiver keeps the first copy; waitForArmy and the sessions ignore the rest.
 *
 * @throws When the transport is closed, or `epoch` is not an integer >= 0.
 */
export function sendArmy(transport: Transport, epoch: number, army: unknown): Unsubscribe {
  checkEpoch(epoch);
  const msg: WireMessage = { t: "army", m: epoch, army };
  transport.send(msg);
  return transport.onReconnect(() => {
    if (transport.state === "open") transport.send(msg);
  });
}

/**
 * Resolves with the peer's army for match `epoch` (other epochs are ignored);
 * rejects if the peer is gone for good first. Subscribe before the peer can
 * send it -- on entering the pick screen -- since a message that arrives
 * while other handlers listen is not held for late subscribers.
 */
export function waitForArmy(transport: Transport, epoch: number): Promise<unknown> {
  checkEpoch(epoch);
  return new Promise<unknown>((resolve, reject) => {
    const unsubMessage = transport.onMessage((msg: WireMessage) => {
      if (msg.t === "army" && msg.m === epoch) {
        unsubMessage();
        unsubClose();
        resolve(msg.army);
      }
    });
    const unsubClose = transport.onClose(() => {
      unsubMessage();
      reject(new Error("lockstep: peer left before their army arrived"));
    });
  });
}

// -- latency -------------------------------------------------------------------

/**
 * Answer every ping with a pong carrying its nonce, until unsubscribed. Both
 * peers run one for the life of the transport. Subscribe it AFTER the
 * handshake listener that must see the first buffered message (waitForSetup
 * on the guest): the transport flushes held messages to its first subscriber.
 */
export function answerPings(transport: Transport): Unsubscribe {
  return transport.onMessage((msg) => {
    if (msg.t === "ping" && transport.state !== "closed") transport.send({ t: "pong", n: msg.n });
  });
}

export interface MeasureRttOptions {
  /** Round trips to time; default 5. */
  readonly samples?: number;
  /** Give up on one ping after this many ms; default 1000. */
  readonly timeoutMs?: number;
  /** Total pings to try, lost ones included; default samples * 2. */
  readonly attempts?: number;
  /** Clock in ms; default performance.now (Date.now where there is none). */
  readonly now?: () => number;
}

let pingNonce = 1;

/**
 * Time a few ping/pong round trips to the peer (which must be running
 * {@link answerPings}), one at a time. Lost or late pongs are skipped, so an
 * early ping that lands before the peer's responder is up costs one attempt.
 *
 * @returns The median round trip in ms, or null if no pong came back.
 */
export async function measureRtt(transport: Transport, opts: MeasureRttOptions = {}): Promise<number | null> {
  const samples = opts.samples ?? 5;
  const timeoutMs = opts.timeoutMs ?? 1000;
  const attempts = opts.attempts ?? samples * 2;
  const now = opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const times: number[] = [];
  for (let i = 0; i < attempts && times.length < samples; i++) {
    if (transport.state === "closed") break;
    const n = pingNonce++;
    const rtt = await new Promise<number | null>((resolve) => {
      const sentAt = now();
      const finish = (value: number | null): void => {
        clearTimeout(timer);
        unsubMessage();
        unsubClose();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      const unsubMessage = transport.onMessage((msg) => {
        if (msg.t === "pong" && msg.n === n) finish(now() - sentAt);
      });
      const unsubClose = transport.onClose(() => finish(null));
      try {
        transport.send({ t: "ping", n });
      } catch {
        finish(null);
      }
    });
    if (rtt !== null) times.push(rtt);
  }
  if (times.length === 0) return null;
  times.sort((a, b) => a - b);
  const mid = times.length >> 1;
  return times.length % 2 === 1 ? (times[mid] as number) : ((times[mid - 1] as number) + (times[mid] as number)) / 2;
}

/**
 * The input delay for a measured round trip: enough ticks for an order to
 * cross one way (rtt / 2), plus two of slack for jitter and frame timing,
 * clamped to [MIN_INPUT_DELAY, MAX_INPUT_DELAY]. Unknown rtt -> the default.
 */
export function inputDelayForRtt(rttMs: number | null): number {
  if (rttMs === null || !Number.isFinite(rttMs) || rttMs < 0) return DEFAULT_INPUT_DELAY;
  const ticks = Math.ceil(rttMs / 2 / TICK_MS) + 2;
  return Math.min(MAX_INPUT_DELAY, Math.max(MIN_INPUT_DELAY, ticks));
}
