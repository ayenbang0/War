/**
 * The one real {@link Transport}: Trystero WebRTC (`trystero` 0.27).
 *
 * One `room.makeAction('war')` carries every message; sends are
 * addressed to the single paired peer (`{ target: remotePeerId }`), so even if
 * a stranger somehow shared the room they would neither receive our bytes nor
 * have theirs delivered. Every inbound payload goes through
 * `parseWireMessage` first: anything that is not a well-formed WireMessage is
 * rejected (a {@link WireParseError} routed to `onInvalidMessage`, which by
 * default logs and closes the transport -- never a throw out of Trystero's
 * callback) and never reaches the session.
 *
 * `peerId`, not `userId`, identifies both ends. `peerId` is the per-connection
 * handle: unique per tab even when two tabs share one `userId` (the default
 * `'local'` persistence deliberately reunites tabs), and it is what
 * `SendOptions.target` resolves against first (`peerEntries.get(id)` before
 * any `userId` fallback in `@trystero-p2p/core`). `userId` names the human;
 * `peerId` names the socket.
 */

import type { JsonValue, MessageAction, Room } from "trystero";
import type { Transport, TransportState, Unsubscribe, WireMessage } from "./transport.ts";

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
  readonly m?: unknown;
  readonly tick?: unknown;
  readonly orders?: unknown;
  readonly hash?: unknown;
  readonly setup?: unknown;
  readonly have?: unknown;
  readonly army?: unknown;
  readonly n?: unknown;
}

function isTick(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A match epoch: a safe integer >= 0 (0 for the first match on a transport). */
function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Every match-scoped message carries `m`; a missing or malformed one is a protocol error. */
function epochOf(fields: WireFields, raw: unknown): number {
  if (!isEpoch(fields.m)) {
    throw new WireParseError(`${String(fields.t)} message needs an integer epoch m >= 0`, raw);
  }
  return fields.m;
}

function checkOrderObjects(orders: unknown, label: string, raw: unknown): void {
  if (!Array.isArray(orders)) {
    throw new WireParseError(`${label} message needs an orders array`, raw);
  }
  for (const order of orders) {
    if (typeof order !== "object" || order === null || Array.isArray(order)) {
      throw new WireParseError(`${label} orders array holds only objects`, raw);
    }
  }
}

/**
 * Validate an inbound payload as a {@link WireMessage}.
 *
 * Only the envelope is checked here (types, ticks, epochs); whether an order
 * makes sense for this match is the session's call.
 *
 * @param raw - Whatever the wire delivered; anything goes in.
 * @returns A fresh WireMessage holding only the known fields.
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
      const m = epochOf(fields, raw);
      if (!isTick(fields.tick)) {
        throw new WireParseError("orders message needs an integer tick >= 0", raw);
      }
      checkOrderObjects(fields.orders, "orders", raw);
      return { t: "orders", m, tick: fields.tick, orders: fields.orders } as WireMessage;
    }
    case "hash": {
      const m = epochOf(fields, raw);
      if (!isTick(fields.tick)) {
        throw new WireParseError("hash message needs an integer tick >= 0", raw);
      }
      if (typeof fields.hash !== "number" || !Number.isFinite(fields.hash)) {
        throw new WireParseError("hash message needs a finite numeric hash", raw);
      }
      return { t: "hash", m, tick: fields.tick, hash: fields.hash };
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
      const m = epochOf(fields, raw);
      checkOrderObjects(fields.orders, "deployed", raw);
      return { t: "deployed", m, orders: fields.orders } as WireMessage;
    }
    case "resume": {
      const m = epochOf(fields, raw);
      if (!isTick(fields.have)) {
        throw new WireParseError("resume message needs an integer have >= 0", raw);
      }
      return { t: "resume", m, have: fields.have };
    }
    case "army": {
      const m = epochOf(fields, raw);
      if (!("army" in fields)) {
        throw new WireParseError("army message needs an army field", raw);
      }
      return { t: "army", m, army: fields.army };
    }
    case "ping":
    case "pong": {
      if (typeof fields.n !== "number" || !Number.isSafeInteger(fields.n)) {
        throw new WireParseError(`${t} message needs an integer nonce n`, raw);
      }
      return { t, n: fields.n };
    }
    default: {
      throw new WireParseError(
        typeof t === "string" ? `unknown wire message type ${JSON.stringify(t)}` : "wire message needs a string t",
        raw,
      );
    }
  }
}

/** How long a dropped opponent has to come back before the match is over. */
export const DEFAULT_RECONNECT_GRACE_MS = 20_000;
/** Payloads held per unknown peer while reconnecting; a flood beyond this is dropped. */
const MAX_STRAY_PER_PEER = 512;

export interface TrysteroTransportOptions {
  /**
   * Called with the payload and error when validation fails. When omitted the
   * error is logged and the transport closes: a peer speaking a different
   * protocol (an older build, say) cannot play this match, and throwing here
   * would only escape into Trystero's callback and freeze the game silently.
   */
  onInvalidMessage?: (raw: unknown, error: WireParseError) => void;
  /**
   * Pre-pairing capture from {@link createEarlyAction}. The transport adopts
   * its action and replays its pending queue (oldest first) once the
   * transport's own tap is live.
   */
  early?: EarlyAction;
  /** Milliseconds a dropped remote has to return; default {@link DEFAULT_RECONNECT_GRACE_MS}. */
  reconnectGraceMs?: number;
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
 *   `remoteId` and the first send target.
 * @param opts - Invalid-message routing (log + close by default), the
 *   pre-pairing `early` capture from {@link createEarlyAction}, and the
 *   reconnect grace period.
 * @returns A Transport speaking only to the paired peer (or, after a drop, to
 *   whichever peer rejoins the room within the grace period).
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

/**
 * Reconnects: the room stays joined after the remote leaves. For the grace
 * period the transport sits in `reconnecting`: sends queue, and the first
 * peer that (re)joins the room -- under its old peerId after a network blip,
 * or a new one -- becomes the send target. A room is two seats, so that peer
 * is our opponent coming back; `remoteId` keeps the ORIGINAL id so the
 * host/guest seats never flip. Payloads from not-yet-paired peers are held
 * while reconnecting (their first message can beat `onPeerJoin`) and replayed
 * once that peer pairs.
 */
class TrysteroActionTransport implements Transport {
  readonly selfId: string;
  readonly remoteId: string;

  private readonly action: MessageAction<JsonValue>;
  private readonly room: Room;
  private readonly onInvalidMessage: (raw: unknown, error: WireParseError) => void;
  private readonly graceMs: number;
  private readonly messageHandlers = new Set<(msg: WireMessage) => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly reconnectHandlers = new Set<() => void>();
  private readonly buffer: WireMessage[] = [];
  private readonly unsubs: Unsubscribe[] = [];
  /** The peerId sends go to now: `remoteId` until a reconnect re-pairs. */
  private peerId: string;
  private linkState: TransportState = "open";
  private deadline: number | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sends made while reconnecting, flushed on re-pairing. */
  private readonly outbox: WireMessage[] = [];
  /** Raw payloads from unpaired peers while reconnecting, per peerId. */
  private readonly strays = new Map<string, unknown[]>();

  constructor(room: Room, selfPeerId: string, remotePeerId: string, opts?: TrysteroTransportOptions) {
    this.room = room;
    this.selfId = selfPeerId;
    this.remoteId = remotePeerId;
    this.peerId = remotePeerId;
    this.graceMs = opts?.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
    this.onInvalidMessage = opts?.onInvalidMessage ?? ((raw, error) => {
      console.error("war transport: closing on a malformed message from the peer:", error.message, raw);
      this.close();
    });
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
      // The remote leaving starts the grace period, not the end: a network
      // blip or a reloaded relay must not throw away a 10-minute battle.
      // Relay health is signaling-only (offers/answers over Nostr, never
      // data-channel bytes), so a relay failure says nothing about the open
      // channel and only connect()'s pre-pairing phase treats it as fatal.
      room.onPeerLeave((context) => {
        if (context.peerId === this.peerId && this.linkState === "open") {
          this.beginReconnect();
        }
      }),
      room.onPeerJoin((context) => {
        if (this.linkState === "reconnecting" && context.peerId !== this.selfId) {
          this.repair(context.peerId);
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

  get state(): TransportState {
    return this.linkState;
  }

  get reconnectDeadline(): number | null {
    return this.linkState === "reconnecting" ? this.deadline : null;
  }

  private beginReconnect(): void {
    this.linkState = "reconnecting";
    this.deadline = Date.now() + this.graceMs;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.linkState === "reconnecting") this.close();
    }, this.graceMs);
    // The returning peer may have joined before the old connection was
    // declared dead (a reload races the old peer's timeout): pair with it now.
    const back = Object.keys(this.room.getPeers()).find((id) => id !== this.selfId && id !== this.peerId);
    if (back !== undefined) this.repair(back);
  }

  private repair(peerId: string): void {
    if (this.graceTimer !== null) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.peerId = peerId;
    this.linkState = "open";
    this.deadline = null;
    // Queued sends first, in order; then tell the sessions so they can run
    // their resume exchange; then whatever the peer said before we paired.
    for (const msg of this.outbox.splice(0, this.outbox.length)) this.transmit(msg);
    for (const handler of [...this.reconnectHandlers]) {
      if (this.linkState !== "open") return;
      handler();
    }
    const held = this.strays.get(peerId) ?? [];
    this.strays.clear();
    for (const data of held) this.receive(data, peerId);
  }

  private receive(data: unknown, peerId: string): void {
    if (this.linkState === "closed") {
      return;
    }
    if (peerId !== this.peerId) {
      // A stranger, or our opponent coming back before onPeerJoin told us.
      if (this.linkState === "reconnecting" && peerId !== this.selfId) {
        let held = this.strays.get(peerId);
        if (held === undefined) {
          held = [];
          this.strays.set(peerId, held);
        }
        if (held.length < MAX_STRAY_PER_PEER) held.push(data);
      }
      return;
    }
    let msg: WireMessage;
    try {
      msg = parseWireMessage(data);
    } catch (error) {
      // Never let a bad payload escape: we are inside a Trystero callback,
      // where a throw is swallowed and logged and the match freezes.
      this.onInvalidMessage(
        data,
        error instanceof WireParseError ? error : new WireParseError(String(error), data),
      );
      return;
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
    // A snapshot, so a handler subscribed mid-delivery (a session started
    // from inside a handler) does not see this message twice; handlers
    // unsubscribed mid-delivery are skipped.
    for (const handler of [...this.messageHandlers]) {
      if (this.linkState === "closed") return;
      if (this.messageHandlers.has(handler)) handler(msg);
    }
  }

  private transmit(msg: WireMessage): void {
    // Fire-and-forget by interface design. A dead channel rejects; that is
    // logged here rather than left as an unhandled rejection, because
    // onPeerLeave (and the sessions' resume exchange) is what recovers it.
    // The cast is safe by construction: every WireMessage the session builds
    // is plain JSON (orders/setup come from JSON-shaped game data).
    this.action.send(msg as JsonValue, { target: this.peerId }).catch((error: unknown) => {
      console.warn("war transport: send failed:", error);
    });
  }

  send(msg: WireMessage): void {
    if (this.linkState === "closed") {
      throw new Error("TrysteroActionTransport.send: transport is closed");
    }
    if (this.linkState === "reconnecting") {
      this.outbox.push(msg);
      return;
    }
    this.transmit(msg);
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

  onReconnect(handler: () => void): Unsubscribe {
    this.reconnectHandlers.add(handler);
    return () => {
      this.reconnectHandlers.delete(handler);
    };
  }

  close(): void {
    if (this.linkState === "closed") {
      return;
    }
    this.linkState = "closed";
    this.deadline = null;
    if (this.graceTimer !== null) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    this.messageHandlers.clear();
    this.reconnectHandlers.clear();
    this.buffer.length = 0;
    this.outbox.length = 0;
    this.strays.clear();
    // Leave's promise floats on purpose: a rejection becomes an unhandled
    // rejection (loud) instead of a swallowed cleanup failure.
    void this.room.leave();
    for (const handler of [...this.closeHandlers]) {
      handler();
    }
    this.closeHandlers.clear();
  }
}
