/**
 * The seam between the lockstep session and whatever carries bytes.
 *
 * The session (net/session.ts) is pure logic over this interface and is tested
 * headless with an in-memory pair; the one real implementation is Trystero
 * WebRTC (net/trystero-transport.ts). Nothing here knows about either.
 *
 * Contract:
 * - Messages are plain JSON values; delivery is RELIABLE and ORDERED per peer
 *   *while the link is up*. A drop loses some suffix of what was in flight;
 *   what did arrive is always a prefix of what was sent.
 * - Exactly one remote peer (a 2-player match). A third peer is refused by the
 *   transport and never surfaces here.
 * - `onMessage` handlers run in arrival order; none run after `close()`.
 * - A dropped remote is not the end: the transport goes `"reconnecting"` for a
 *   grace period, and if the opponent comes back it re-pairs, flips to
 *   `"open"` and fires `onReconnect`. Only when the grace runs out (or either
 *   side closes) does `onClose` fire. Whatever was lost in the drop is the
 *   session's to recover (the `resume` exchange in session.ts).
 */
import type { Order } from "../sim/orders.ts";

/**
 * Everything two peers ever say to each other. Closed set: switch on `t`.
 *
 * `m` is the match epoch on every match-scoped message: 0 for the first match
 * on a transport, +1 per rematch. A session only ever accepts its own epoch,
 * so a batch the peer sent for the match that just ended can never land in
 * the next one.
 */
export type WireMessage =
  /** All orders this peer issued for sim tick `tick` (possibly none: the barrier needs the silence too). */
  | { readonly t: "orders"; readonly m: number; readonly tick: number; readonly orders: readonly Order[] }
  /** The sender's world hash after finishing tick `tick`, for desync detection. */
  | { readonly t: "hash"; readonly m: number; readonly tick: number; readonly hash: number }
  /** Host -> guest, once, before the first tick: the agreed match. Opaque to the session. */
  | { readonly t: "setup"; readonly setup: unknown }
  /** Guest -> host: setup received and the world built; the match may begin. */
  | { readonly t: "ready" }
  /**
   * Each peer's deployment setup, once, before tick 0: every setup order it
   * staged while deploying (place/formation/group), all stamped tick 0.
   * When both lists are held each peer applies both and the battle begins.
   */
  | { readonly t: "deployed"; readonly m: number; readonly orders: readonly Order[] }
  /**
   * After a reconnect: "the next of your orders batches I still need is tick
   * `have`". The receiver resends its deployment and every orders batch from
   * `have` on (plus the hashes that may have been lost with them).
   */
  | { readonly t: "resume"; readonly m: number; readonly have: number }
  /** This peer's picked army for match `m`. Opaque here; the caller validates it. */
  | { readonly t: "army"; readonly m: number; readonly army: unknown }
  /** Round-trip probe; answered with a pong carrying the same nonce. */
  | { readonly t: "ping"; readonly n: number }
  | { readonly t: "pong"; readonly n: number };

export type Unsubscribe = () => void;

/**
 * - `open`: paired and delivering.
 * - `reconnecting`: the remote dropped; waiting (up to the grace period) for
 *   it to come back. `send()` queues and the queue is flushed on re-pairing.
 * - `closed`: for good. `send()` throws.
 */
export type TransportState = "open" | "reconnecting" | "closed";

export interface Transport {
  /** Stable id of this peer; the lower id is the host. Equal ids are impossible. */
  readonly selfId: string;
  /**
   * Id of the single remote peer *as first paired*. It stays fixed across
   * reconnects (the returning peer may carry a new connection id), so the
   * host/guest seats derived from it can never flip mid-match.
   */
  readonly remoteId: string;
  /** Link state; see {@link TransportState}. */
  readonly state: TransportState;
  /**
   * While `reconnecting`: when the grace period ends, in `Date.now()`
   * milliseconds (for an "opponent reconnecting... 14s" countdown). Otherwise null.
   */
  readonly reconnectDeadline: number | null;
  /**
   * Queue `msg` for the remote peer. While reconnecting it is held and sent
   * on re-pairing (it may still be lost if the peer never returns). Throws if
   * the transport is closed.
   */
  send(msg: WireMessage): void;
  onMessage(handler: (msg: WireMessage) => void): Unsubscribe;
  /** Fires once when the remote peer is gone for good (grace expired, or closed). */
  onClose(handler: () => void): Unsubscribe;
  /** Fires each time a dropped remote is back and the link is `open` again. */
  onReconnect(handler: () => void): Unsubscribe;
  /** Idempotent. Releases the connection. */
  close(): void;
}

/** True for the peer that owns the match setup: the lexicographically lower id. */
export function isHost(t: Transport): boolean {
  return t.selfId < t.remoteId;
}
