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
 * canAdvance() is true.
 *
 * Deployment is a handshake phase before the session: while the world is
 * deploying, each peer stages setup orders in a DeploymentSession and sends
 * them as one `deployed` list. When both lists are held each peer applies
 * both identically, ends deployment, and start() hands back a live
 * LockstepSession at tick 0. In net mode the commander must stage through
 * deploy() and never call world.flushSetup() itself: flushing locally would
 * apply one peer's setup outside the barrier both peers share.
 *
 * Failure policy is loud throughout: a stale or duplicate orders batch, an
 * order stamped for the wrong tick or player, stepping without the barrier,
 * or issuing after the session halted all throw. A hash mismatch halts the
 * session (hard stop: step() throws from then on) and reports via onDesync.
 */

import { hashWorld } from "../sim/hash.ts";
import type { Order, OrderBody } from "../sim/orders.ts";
import type { World } from "../sim/world.ts";
import { isHost, type Transport, type WireMessage } from "./transport.ts";

/** Ticks of grace between issuing an order and the tick it takes effect. */
export const DEFAULT_INPUT_DELAY = 3;
/** How often peers compare world hashes, in ticks. */
export const DEFAULT_HASH_INTERVAL = 20;

export interface LockstepOptions {
  /** This peer's player index. Defaults to host = 0, guest = 1. */
  readonly player?: number;
  /** Ticks between issue and effect. Must be >= 1. */
  readonly inputDelay?: number;
  /** Hash exchange period in ticks. Must be >= 1. */
  readonly hashInterval?: number;
  /** Fires once, at the first hash mismatch; the session is halted. */
  readonly onDesync?: (tick: number, localHash: number, remoteHash: number) => void;
  /** Fires once when the remote peer is gone. */
  readonly onPeerLost?: () => void;
  /**
   * @internal Handoff from the deployment phase: session messages the peer
   * sent before this session was constructed. Never set by the UI.
   */
  readonly earlyMessages?: readonly WireMessage[];
}

export class LockstepSession {
  readonly world: World;
  readonly player: number;
  readonly remotePlayer: number;
  readonly inputDelay: number;
  readonly hashInterval: number;

  private readonly transport: Transport;
  private readonly onDesync?: (tick: number, localHash: number, remoteHash: number) => void;
  private readonly onPeerLost?: () => void;

  /** Orders issued locally per future tick, not yet broadcast. */
  private readonly outbox = new Map<number, Order[]>();
  /** Remote orders per tick. Ticks [0, inputDelay) start pre-filled as empty. */
  private readonly remote = new Map<number, Order[]>();
  /** Our own hashes at hash ticks, awaiting the remote's for comparison. */
  private readonly localHashes = new Map<number, number>();
  /** Remote hashes that arrived before we simulated their tick. */
  private readonly remoteHashes = new Map<number, number>();
  /** Next tick whose local batch has not been broadcast. */
  private sentUpTo: number;
  private halted = false;
  private gone = false;
  private readonly unsubMessage: () => void;
  private readonly unsubClose: () => void;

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
    this.transport = transport;
    this.world = world;
    this.player = player;
    this.remotePlayer = 1 - player;
    this.inputDelay = inputDelay;
    this.hashInterval = hashInterval;
    this.onDesync = opts.onDesync;
    this.onPeerLost = opts.onPeerLost;
    for (let t = 0; t < inputDelay; t++) this.remote.set(t, []);
    this.sentUpTo = inputDelay;
    this.unsubMessage = transport.onMessage((msg) => this.handleMessage(msg));
    this.unsubClose = transport.onClose(() => {
      this.gone = true;
      this.onPeerLost?.();
    });
    // Deployment handoff, in arrival order while no live message can interleave.
    for (const msg of opts.earlyMessages ?? []) this.handleMessage(msg);
  }

  /** True once a hash mismatch halted the session. step() throws from then on. */
  get desynced(): boolean {
    return this.halted;
  }

  /** True once the remote peer is gone. The barrier can never fill again. */
  get peerLost(): boolean {
    return this.gone;
  }

  /** True once the world's battle has an outcome. There is nothing left to step. */
  get done(): boolean {
    return this.world.outcome !== null;
  }

  /**
   * Stamp an order for tick + inputDelay and queue it for broadcast.
   *
   * Postcondition: the returned order is in this world's queue for its tick,
   * and it will be broadcast exactly once, when the session steps far enough
   * that no further local order can share its tick.
   */
  issue(body: OrderBody): Order {
    if (this.halted) throw new Error("lockstep: session halted after desync");
    if (this.gone) throw new Error("lockstep: peer is gone");
    const target = this.world.tick + this.inputDelay;
    const order = this.world.orders.issue(body, this.player, target);
    let slot = this.outbox.get(target);
    if (slot === undefined) {
      slot = [];
      this.outbox.set(target, slot);
    }
    slot.push(order);
    return order;
  }

  /**
   * True when tick world.tick may be simulated: both players' orders for it
   * are held. The local side is complete by construction (issue() stamps
   * tick + delay, so nothing issued now can belong to an older tick), leaving
   * the remote batch as the one thing that can be missing.
   */
  canAdvance(): boolean {
    if (this.halted || this.gone) return false;
    return this.remote.has(this.world.tick);
  }

  /**
   * Simulate one tick: apply both players' orders for world.tick, broadcast
   * the local batch whose tick just closed, and exchange a hash on hash ticks.
   * Throws unless canAdvance() (loud barrier), after a desync, after the peer
   * is lost, or when the battle is over (use done to stop).
   */
  step(): void {
    if (this.halted) throw new Error("lockstep: session halted after desync");
    if (this.gone) throw new Error("lockstep: peer is gone");
    if (this.done) throw new Error("lockstep: the battle is over");
    const tick = this.world.tick;
    if (!this.remote.has(tick)) {
      throw new Error("lockstep: missing remote orders for tick " + tick);
    }
    // Both batches for `tick` are already in world.orders: the local one via
    // issue(), the remote one pushed on receipt. drain() applies exactly them.
    this.world.step();
    // world.step() always advances the tick unless the battle just ended; the
    // done gate above means it advanced, so the local batch for tick + delay
    // just closed (no later issue can share its tick) and goes out now.
    if (!this.done) this.flush(tick + this.inputDelay);
    const reached = this.world.tick;
    if (!this.done && reached % this.hashInterval === 0) this.exchangeHash(reached);
  }

  /** Detach from the transport. The transport itself stays open. */
  dispose(): void {
    this.unsubMessage();
    this.unsubClose();
  }

  private flush(tick: number): void {
    if (tick !== this.sentUpTo) {
      throw new Error(
        "lockstep: internal error: broadcasting tick " + tick + " but sentUpTo is " + this.sentUpTo,
      );
    }
    const batch = this.outbox.get(tick) ?? [];
    this.outbox.delete(tick);
    this.sentUpTo = tick + 1;
    this.transport.send({ t: "orders", tick, orders: batch });
  }

  private exchangeHash(tick: number): void {
    // hashWorld's 8-hex-digit fingerprint, as the uint32 the wire carries.
    const local = Number.parseInt(hashWorld(this.world), 16) >>> 0;
    this.transport.send({ t: "hash", tick, hash: local });
    const remote = this.remoteHashes.get(tick);
    if (remote === undefined) {
      this.localHashes.set(tick, local);
      return;
    }
    this.remoteHashes.delete(tick);
    this.checkHash(tick, local, remote);
  }

  private handleMessage(msg: WireMessage): void {
    if (this.halted) return;
    if (msg.t === "orders") this.handleOrders(msg.tick, msg.orders);
    else if (msg.t === "hash") this.handleHash(msg.tick, msg.hash);
    // setup/ready/deployed belong to earlier phases, before the session exists.
  }

  private handleOrders(tick: number, orders: readonly Order[]): void {
    if (!Number.isInteger(tick) || tick < 0) {
      throw new Error("lockstep: remote sent orders for invalid tick " + tick);
    }
    if (tick < this.world.tick) {
      throw new Error(
        "lockstep: remote orders for tick " + tick + " arrived after tick " + this.world.tick +
          " was already applied",
      );
    }
    if (this.remote.has(tick)) {
      throw new Error("lockstep: duplicate remote orders for tick " + tick);
    }
    for (const o of orders) {
      if (o.tick !== tick) {
        throw new Error(
          "lockstep: remote order stamped for tick " + o.tick + " inside batch for tick " + tick,
        );
      }
      if (o.player !== this.remotePlayer) {
        throw new Error("lockstep: remote order from player " + o.player);
      }
      if (!Number.isInteger(o.seq) || o.seq < 1) {
        throw new Error("lockstep: remote order with invalid seq " + o.seq);
      }
    }
    this.remote.set(tick, [...orders]);
    for (const o of orders) this.world.orders.push(o);
  }

  private handleHash(tick: number, hash: number): void {
    if (!Number.isInteger(tick) || tick < 0) {
      throw new Error("lockstep: remote sent hash for invalid tick " + tick);
    }
    if (!Number.isInteger(hash)) {
      throw new Error("lockstep: remote sent non-integer hash for tick " + tick);
    }
    const local = this.localHashes.get(tick);
    if (local !== undefined) {
      this.localHashes.delete(tick);
      this.checkHash(tick, local, hash);
      return;
    }
    if (tick <= this.world.tick) {
      throw new Error("lockstep: late remote hash for already-passed tick " + tick);
    }
    if (this.remoteHashes.has(tick)) {
      throw new Error("lockstep: duplicate remote hash for tick " + tick);
    }
    this.remoteHashes.set(tick, hash);
  }

  private checkHash(tick: number, local: number, remote: number): void {
    if (local === remote) return;
    this.halted = true;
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
  /** Fires once when the remote peer is gone. */
  readonly onPeerLost?: () => void;
}

export class DeploymentSession {
  readonly world: World;
  readonly player: number;
  readonly remotePlayer: number;

  private readonly transport: Transport;
  private readonly onPeerLost?: () => void;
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
  private gone = false;
  private readonly unsubMessage: () => void;
  private readonly unsubClose: () => void;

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
    this.onPeerLost = opts.onPeerLost;
    this.unsubMessage = transport.onMessage((msg) => this.handleMessage(msg));
    this.unsubClose = transport.onClose(() => {
      this.gone = true;
      this.onPeerLost?.();
    });
  }

  /** True once the remote peer is gone. start() can never succeed. */
  get peerLost(): boolean {
    return this.gone;
  }

  /** True once the local list is broadcast. */
  get ready(): boolean {
    return this.sent;
  }

  /** True when both setup lists are held: start() will succeed. */
  canStart(): boolean {
    return !this.gone && this.remote !== null;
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
    this.transport.send({ t: "deployed", orders: [...this.local] });
  }

  /**
   * Apply both setup lists identically on both peers, end deployment, and
   * return the live session at tick 0.
   *
   * Preconditions: markReady() called and the remote list received
   * (canStart()), else throws. Postconditions: world.orders holds both lists
   * in canonical order, the setup is applied, world.deploying is false, and
   * the returned session owns the transport subscription.
   */
  start(sessionOpts?: Omit<LockstepOptions, "player" | "earlyMessages">): LockstepSession {
    if (this.gone) throw new Error("lockstep: peer is gone");
    if (this.remote === null) throw new Error("lockstep: remote deployment not received");
    if (!this.sent) throw new Error("lockstep: mark ready before starting");
    const all = [...this.local, ...this.remote].sort((x, y) => x.player - y.player || x.seq - y.seq);
    for (const o of all) this.world.orders.push(o);
    this.world.flushSetup();
    this.world.deploying = false;
    const session = new LockstepSession(this.transport, this.world, {
      ...sessionOpts,
      player: this.player,
      earlyMessages: this.early,
    });
    this.dispose();
    return session;
  }

  /** Detach from the transport. The transport itself stays open. */
  dispose(): void {
    this.unsubMessage();
    this.unsubClose();
  }

  private handleMessage(msg: WireMessage): void {
    if (msg.t === "deployed") {
      this.handleDeployed(msg.orders);
      return;
    }
    if (msg.t === "orders" || msg.t === "hash") {
      this.early.push(msg);
      return;
    }
    // setup/ready belong to the earlier handshake phase.
  }

  private handleDeployed(orders: readonly Order[]): void {
    if (this.remote !== null) {
      throw new Error("lockstep: duplicate remote deployment");
    }
    if (!Array.isArray(orders)) {
      throw new Error("lockstep: remote deployment is not an orders array");
    }
    for (const o of orders) {
      if (typeof o !== "object" || o === null) {
        throw new Error("lockstep: remote deployment holds a non-object");
      }
      if (o.tick !== 0) {
        throw new Error("lockstep: remote setup order stamped tick " + o.tick + ", want 0");
      }
      if (o.player !== this.remotePlayer) {
        throw new Error("lockstep: remote setup order from player " + o.player);
      }
      if (!Number.isInteger(o.seq) || o.seq < 1) {
        throw new Error("lockstep: remote setup order with invalid seq " + o.seq);
      }
    }
    this.remote = [...orders];
  }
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
