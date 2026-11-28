/**
 * The one real {@link Transport}: Trystero WebRTC (`trystero` 0.27).
 *
 * One `room.makeAction('war')` carries every message; sends are
 * addressed to the single paired peer (`{ target: remotePeerId }`), so even if
 * a stranger somehow shared the room they would neither receive our bytes nor
 * have theirs delivered. Every inbound payload goes through
 * `parseWireMessage` first: anything that is not a well-formed WireMessage is
 * rejected loudly (a thrown {@link WireParseError} routed to `onInvalidMessage`,
 * which rethrows by default) and never reaches the session.
 *
 * `peerId`, not `userId`, identifies both ends. `peerId` is the per-connection
 * handle: unique per tab even when two tabs share one `userId` (the default
 * `'local'` persistence deliberately reunites tabs), and it is what
 * `SendOptions.target` resolves against first (`peerEntries.get(id)` before
 * any `userId` fallback in `@trystero-p2p/core`). `userId` names the human;
 * `peerId` names the socket.
 */

import type { JsonValue, MessageAction, Room } from "trystero";
import type { Transport, Unsubscribe, WireMessage } from "./transport.ts";

/** Thrown by {@link parseWireMessage} for any inbound payload that is not a WireMessage. */
export class WireParseError extends Error {
  /** The offending payload, kept for diagnosis. */
  readonly raw: unknown;
  constructor(message: string, raw: unknown) {
    super(message);
    this.name = "WireParseError";
    this.raw = raw;
  }
}

/** The fields any WireMessage may carry; each arm below checks what it uses. */
interface WireFields {
  readonly t?: unknown;
  readonly tick?: unknown;
  readonly orders?: unknown;
  readonly hash?: unknown;
  readonly setup?: unknown;
}

function isTick(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Validate an inbound payload as a {@link WireMessage}.
 *
 * @param raw - Whatever the wire delivered; anything goes in.
 * @returns The payload, narrowed to WireMessage.
 * @throws {WireParseError} When `raw` is not an object, `t` is unknown, or a
 *   field has the wrong shape. Never returns a half-valid message.
 */
export function parseWireMessage(raw: unknown): WireMessage {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new WireParseError("wire message must be an object", raw);
  }
  const fields = raw as WireFields;
  const t = fields.t;
  switch (t) {
    case "orders": {
      if (!isTick(fields.tick)) {
        throw new WireParseError("orders message needs an integer tick >= 0", raw);
      }
      if (!Array.isArray(fields.orders)) {
        throw new WireParseError("orders message needs an orders array", raw);
      }
      for (const order of fields.orders) {
        if (typeof order !== "object" || order === null) {
          throw new WireParseError("orders array holds only objects", raw);
        }
      }
      return { t: "orders", tick: fields.tick, orders: fields.orders } as WireMessage;
    }
    case "hash": {
      if (!isTick(fields.tick)) {
        throw new WireParseError("hash message needs an integer tick >= 0", raw);
      }
      if (typeof fields.hash !== "number" || !Number.isFinite(fields.hash)) {
        throw new WireParseError("hash message needs a finite numeric hash", raw);
      }
      return { t: "hash", tick: fields.tick, hash: fields.hash };
    }
    case "setup": {
      if (!("setup" in fields)) {
        throw new WireParseError("setup message needs a setup field", raw);
      }
      return { t: "setup", setup: fields.setup };
    }
    case "ready": {
      return { t: "ready" };
    }
    case "deployed": {
      if (!Array.isArray(fields.orders)) {
        throw new WireParseError("deployed message needs an orders array", raw);
      }
      for (const order of fields.orders) {
        if (typeof order !== "object" || order === null) {
          throw new WireParseError("deployed orders array holds only objects", raw);
        }
      }
      return { t: "deployed", orders: fields.orders } as WireMessage;
    }
    default: {
      throw new WireParseError(
        typeof t === "string" ? `unknown wire message type ${JSON.stringify(t)}` : "wire message needs a string t",
        raw,
      );
    }
  }
}

export interface TrysteroTransportOptions {
  /**
   * Called with the payload and error when validation fails. When omitted the
   * parse error is thrown, failing loudly rather than dropping bytes silently.
   */
  onInvalidMessage?: (raw: unknown, error: WireParseError) => void;
  /**
   * Pre-pairing capture from {@link createEarlyAction}. The transport adopts
   * its action and replays its pending queue (oldest first) once the
   * transport's own tap is live.
   */
  early?: EarlyAction;
}

/**
 * An action created before pairing, with a tap capturing everything that
 * arrives until the transport takes over.
 */
export interface EarlyAction {
  readonly action: MessageAction<JsonValue>;
  /** Raw payloads captured before pairing, in arrival order. */
  readonly pending: Array<{ data: unknown; peerId: string }>;
  /** Detach the capture tap; the transport calls this on adoption. */
  release(): void;
}

/**
 * Create the `war` action and subscribe the instant the room joins, before
 * any peer can pair. Trystero unregisters the wire handler of an action with
 * zero `onMessage` subscribers (`active ? receiveMessage : null` in
 * `@trystero-p2p/core`), so without this the host's one-shot `setup` can
 * arrive while nobody listens and vanish. The transport adopts this via
 * `TrysteroTransportOptions.early` and replays the captures in order.
 */
export function createEarlyAction(room: Room): EarlyAction {
  const action = room.makeAction<JsonValue>("war");
  const pending: Array<{ data: unknown; peerId: string }> = [];
  const release = action.onMessage((data, context) => {
    pending.push({ data, peerId: context.peerId });
  });
  return { action, pending, release };
}

/**
 * Wrap an already-paired Trystero room as a {@link Transport}.
 *
 * @param room - The joined room; both peers are already in it.
 * @param selfPeerId - Our `peerId` (from `room.getSelf()`); becomes `selfId`.
 * @param remotePeerId - The paired peer's `peerId` (from `onPeerJoin`); becomes
 *   `remoteId` and the sole send target.
 * @param opts - Optional invalid-message routing (throws by default) and the
 *   pre-pairing `early` capture from {@link createEarlyAction}.
 * @returns A Transport speaking only to `remotePeerId`.
 * @throws When `selfPeerId` and `remotePeerId` are equal: equal ids are
 *   impossible per the Transport contract and mean we paired with ourselves.
 */
export function createTrysteroTransport(
  room: Room,
  selfPeerId: string,
  remotePeerId: string,
  opts?: TrysteroTransportOptions,
): Transport {
  if (selfPeerId === remotePeerId) {
    throw new Error("createTrysteroTransport: self and remote peer ids are equal");
  }
  return new TrysteroActionTransport(room, selfPeerId, remotePeerId, opts);
}

class TrysteroActionTransport implements Transport {
  readonly selfId: string;
  readonly remoteId: string;

  private readonly action: MessageAction<JsonValue>;
  private readonly room: Room;
  private readonly onInvalidMessage?: (raw: unknown, error: WireParseError) => void;
  private readonly messageHandlers = new Set<(msg: WireMessage) => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly buffer: WireMessage[] = [];
  private readonly unsubs: Unsubscribe[] = [];
  private closed = false;

  constructor(room: Room, selfPeerId: string, remotePeerId: string, opts?: TrysteroTransportOptions) {
    this.room = room;
    this.selfId = selfPeerId;
    this.remoteId = remotePeerId;
    this.onInvalidMessage = opts?.onInvalidMessage;
    // Adopt connect()'s early capture when present: the action already has a
    // subscriber, so nothing that arrived before pairing was dropped at the
    // wire. The action is typed as JsonValue because WireMessage's
    // `setup: unknown` is not provably JSON-serializable to Trystero's types;
    // every inbound payload crosses parseWireMessage before delivery.
    const early = opts?.early;
    this.action = early?.action ?? room.makeAction<JsonValue>("war");
    this.unsubs.push(
      this.action.onMessage((data, context) => {
        this.receive(data, context.peerId);
      }),
      // The remote leaving is the transport dying: close so senders fail
      // loudly instead of queueing bytes nobody will read. Relay health is
      // signaling-only (offers/answers over Nostr, never data-channel bytes),
      // so a relay failure says nothing about the open channel and only
      // connect()'s pre-pairing phase treats it as fatal; here only the
      // leave signal closes us.
      room.onPeerLeave((context) => {
        if (context.peerId === this.remoteId) {
          this.close();
        }
      }),
    );
    if (early !== undefined) {
      // Our own tap is live, so releasing the capture cannot lose anything;
      // replay what it held, oldest first, through the normal receive path.
      early.release();
      for (const { data, peerId } of early.pending) {
        this.receive(data, peerId);
      }
    }
  }

  private receive(data: unknown, peerId: string): void {
    if (this.closed || peerId !== this.remoteId) {
      return;
    }
    let msg: WireMessage;
    try {
      msg = parseWireMessage(data);
    } catch (error) {
      if (error instanceof WireParseError) {
        if (this.onInvalidMessage !== undefined) {
          this.onInvalidMessage(data, error);
          return;
        }
        throw error;
      }
      throw error;
    }
    // No session handler yet (the window between pairing and the session's
    // first subscribe, where the host's one-shot setup lands): hold in
    // arrival order until then.
    if (this.messageHandlers.size === 0) {
      this.buffer.push(msg);
      return;
    }
    this.deliver(msg);
  }

  private deliver(msg: WireMessage): void {
    for (const handler of this.messageHandlers) {
      handler(msg);
    }
  }

  send(msg: WireMessage): void {
    if (this.closed) {
      throw new Error("TrysteroActionTransport.send: transport is closed");
    }
    // Fire-and-forget by interface design; a dead channel rejects, which
    // surfaces loudly as an unhandled rejection, and onPeerLeave closes us.
    // The cast is safe by construction: every WireMessage the session builds
    // is plain JSON (orders/setup come from JSON-shaped game data).
    void this.action.send(msg as JsonValue, { target: this.remoteId });
  }

  onMessage(handler: (msg: WireMessage) => void): Unsubscribe {
    this.messageHandlers.add(handler);
    // First (or only) handler after a quiet spell: flush what arrived while
    // nobody listened, oldest first. Buffered messages were never delivered
    // to anyone, so every current handler gets each one, in arrival order.
    for (const msg of this.buffer.splice(0, this.buffer.length)) {
      this.deliver(msg);
    }
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onClose(handler: () => void): Unsubscribe {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    this.messageHandlers.clear();
    this.buffer.length = 0;
    // Leave's promise floats on purpose: a rejection becomes an unhandled
    // rejection (loud) instead of a swallowed cleanup failure.
    void this.room.leave();
    for (const handler of this.closeHandlers) {
      handler();
    }
    this.closeHandlers.clear();
  }
}
