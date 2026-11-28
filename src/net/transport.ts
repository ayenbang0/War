/**
 * The seam between the lockstep session and whatever carries bytes.
 *
 * The session (net/session.ts) is pure logic over this interface and is tested
 * headless with an in-memory pair; the one real implementation is Trystero
 * WebRTC (net/trystero-transport.ts). Nothing here knows about either.
 *
 * Contract:
 * - Messages are plain JSON values; delivery is RELIABLE and ORDERED per peer.
 * - Exactly one remote peer (a 2-player match). A third peer is refused by the
 *   transport and never surfaces here.
 * - `onMessage` handlers run in arrival order; none run after `close()`.
 */
import type { Order } from "../sim/orders.ts";

/** Everything two peers ever say to each other. Closed set: switch on `t`. */
export type WireMessage =
  /** All orders this peer issued for sim tick `tick` (possibly none: the barrier needs the silence too). */
  | { readonly t: "orders"; readonly tick: number; readonly orders: readonly Order[] }
  /** The sender's world hash after finishing tick `tick`, for desync detection. */
  | { readonly t: "hash"; readonly tick: number; readonly hash: number }
  /** Host -> guest, once, before the first tick: the agreed match. Opaque to the session. */
  | { readonly t: "setup"; readonly setup: unknown }
  /** Guest -> host: setup received and the world built; the match may begin. */
  | { readonly t: "ready" }
  /**
   * Each peer's deployment setup, once, before tick 0: every setup order it
   * staged while deploying (place/formation/group), all stamped tick 0.
   * When both lists are held each peer applies both and the battle begins.
   */
  | { readonly t: "deployed"; readonly orders: readonly Order[] };

export type Unsubscribe = () => void;

export interface Transport {
  /** Stable id of this peer; the lower id is the host. Equal ids are impossible. */
  readonly selfId: string;
  /** Id of the single remote peer. */
  readonly remoteId: string;
  /** Queue `msg` for the remote peer. Throws if the transport is closed. */
  send(msg: WireMessage): void;
  onMessage(handler: (msg: WireMessage) => void): Unsubscribe;
  /** Fires once when the remote peer is gone (left, dropped, or closed). */
  onClose(handler: () => void): Unsubscribe;
  /** Idempotent. Releases the connection. */
  close(): void;
}

/** True for the peer that owns the match setup: the lexicographically lower id. */
export function isHost(t: Transport): boolean {
  return t.selfId < t.remoteId;
}
