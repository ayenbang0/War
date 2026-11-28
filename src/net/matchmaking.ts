/**
 * 2-player versus matchmaking over Trystero Nostr discovery + WebRTC.
 *
 * One player calls `makeRoomCode()`, sends the 6 characters out of band, and
 * both players call `connect(code)`. Whoever's `peerId` sorts lower is the
 * host (`isHost` in transport.ts); the host owns the match setup.
 *
 * NAT note: two browsers behind symmetric NATs (or restrictive TURN-less
 * networks) cannot establish a direct WebRTC path. Pass public TURN servers via
 * `ConnectOptions.turnConfig` in that case; without TURN such pairs fail with
 * `peer-connect-failed` (Trystero reports `turnConfigured: false` in the
 * underlying error). Hosted play at aydenyang.com/War should document where to
 * obtain TURN credentials when this error appears.
 */

import { joinRoom } from "trystero";
import type { Room, RoomError, TurnServerConfig, Unsubscribe } from "trystero";
import type { Transport } from "./transport.ts";
import { createEarlyAction, createTrysteroTransport } from "./trystero-transport.ts";

/** This app's Trystero namespace; doubles as the discovery encryption scope. */
export const APP_ID = "aydenyang.com/War";

/** Short room namespace so raw codes never collide with other uses. */
const ROOM_PREFIX = "war-";
/** How long `connect` waits for the remote peer before giving up. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

/** Closed set of ways `connect` can fail. */
export type MatchmakingFailureReason = "timeout" | "room-full" | "relay-failed" | "peer-connect-failed";

export class MatchmakingError extends Error {
  readonly reason: MatchmakingFailureReason;
  /** The underlying Trystero error, when one caused this failure. */
  readonly detail: unknown;
  constructor(reason: MatchmakingFailureReason, message: string, detail?: unknown) {
    super(message);
    this.name = "MatchmakingError";
    this.reason = reason;
    this.detail = detail;
  }
}

export interface ConnectOptions {
  /** Milliseconds to wait for the remote peer; default 60s. */
  timeoutMs?: number;
  /**
   * TURN servers for symmetric-NAT pairs. Without these, peers that cannot
   * find a direct path fail with `peer-connect-failed`.
   */
  turnConfig?: TurnServerConfig[];
  /** Extra ICE servers / policies beyond the Trystero defaults. */
  rtcConfig?: RTCConfiguration;
}

/**
 * Room codes: 6 chars from an unambiguous alphabet (no 0/O, 1/I/L), drawn
 * from `crypto.getRandomValues` with rejection sampling so no character is
 * biased by modulo reduction.
 */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;

/** Make a room code one player reads aloud and the other types in. */
export function makeRoomCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  // 256 % 29 leaves 24 biased values; redraw those bytes instead of skewing
  // the first 24 letters of the alphabet.
  const limit = Math.floor(256 / CODE_ALPHABET.length) * CODE_ALPHABET.length;
  let out = "";
  while (out.length < CODE_LENGTH) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (out.length >= CODE_LENGTH) {
        break;
      }
      if (byte < limit) {
        out += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      }
    }
  }
  return out;
}

/** Normalize typed codes: stray whitespace and lowercase must still join. */
export function normalizeRoomCode(code: string): string {
  return code.trim().toUpperCase();
}

/** The Trystero room id for a code; namespaced so raw codes never collide. */
export function roomIdForCode(code: string): string {
  return ROOM_PREFIX + normalizeRoomCode(code);
}

/**
 * The discovery password for a room. The code itself is the shared secret, so
 * deriving the password from it adds nothing an attacker lacks — but it does
 * encrypt discovery, keeping random Nostr observers out of the lobby.
 */
export function passwordForCode(code: string): string {
  return "war-v1-" + normalizeRoomCode(code);
}

function toMatchmakingError(error: RoomError): MatchmakingError {
  switch (error.code) {
    case "room-full":
      return new MatchmakingError("room-full", "both seats in this match are taken", error);
    case "relay-failed":
      return new MatchmakingError("relay-failed", "could not reach the relay network", error);
    case "peer-connect-failed":
      return new MatchmakingError("peer-connect-failed", "no WebRTC path to the peer (TURN may be needed)", error);
    default:
      // Closed union: ban/decrypt/handshake/peer/identity/plugin failures all
      // mean the peer never became reachable, with the original kept in detail.
      return new MatchmakingError("peer-connect-failed", `could not connect to the peer (${error.code})`, error);
  }
}

/**
 * Join the 2-player room for `code` and resolve once the remote peer arrives.
 *
 * `identity: 'none'` gives every tab an ephemeral userId, so two tabs in one
 * browser count as two distinct users under `maxUsers: 2` (the default
 * `'local'` persistence reunites tabs under one userId and the second tab
 * would never take a seat). `selfId`/`remoteId` still use `peerId`, the
 * per-connection handle that targeted sends resolve against.
 *
 * @param code - Room code from `makeRoomCode()` (case/whitespace tolerant).
 * @param opts - Timeout, TURN servers, and RTC overrides.
 * @returns A Transport speaking only to the single remote peer.
 * @throws {MatchmakingError} On timeout, a full room, relay failure, or an
 *   unreachable peer. Throws `Error` for programmer errors (empty code).
 */
export function connect(code: string, opts?: ConnectOptions): Promise<Transport> {
  const normalized = normalizeRoomCode(code);
  if (normalized.length === 0) {
    throw new Error("connect: room code must not be empty");
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("connect: timeoutMs must be a positive number");
  }
  return connectInner(normalized, timeoutMs, opts);
}

async function connectInner(normalized: string, timeoutMs: number, opts?: ConnectOptions): Promise<Transport> {
  const room: Room = joinRoom(
    {
      appId: APP_ID,
      // Two seats: us plus one opponent. A third tab gets 'room-full'.
      maxUsers: 2,
      password: passwordForCode(normalized),
      // Ephemeral per-tab identity: two tabs in one browser are two peers.
      // (See the doc comment on connect for why 'local' breaks that.)
      identity: "none",
      ...(opts?.rtcConfig !== undefined ? { rtcConfig: opts.rtcConfig } : {}),
      ...(opts?.turnConfig !== undefined ? { turnConfig: opts.turnConfig } : {}),
    },
    roomIdForCode(normalized),
  );

  // Subscribe before any peer can pair: Trystero drops action messages that
  // arrive with zero subscribers, so creating the action here (not at pairing
  // time) is what keeps the host's one-shot setup from vanishing.
  const early = createEarlyAction(room);

  // Executor form: Promise.withResolvers needs ES2024 lib, but this repo
  // pins ES2022, so the resolvers live in the executor closure instead.
  return new Promise<Transport>((resolve, reject) => {
    let settled = false;
    const unsubs: Unsubscribe[] = [];
    const release = (): void => {
      settled = true;
      clearTimeout(timer);
      for (const unsub of unsubs) {
        unsub();
      }
      unsubs.length = 0;
    };
    const fail = (error: MatchmakingError): void => {
      if (settled) {
        return;
      }
      release();
      early.release();
      // Don't linger in a room nobody will join.
      void room.leave();
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new MatchmakingError("timeout", `no opponent joined within ${timeoutMs}ms`));
    }, timeoutMs);
    unsubs.push(
      room.onError((error) => {
        fail(toMatchmakingError(error));
      }),
    );

    void (async () => {
      try {
        await room.ready;
        const { peerId: selfPeerId } = await room.getSelf();
        if (settled) {
          return;
        }
        // Whoever joined first is already listed; whoever joins second arrives
        // via onPeerJoin. Either way exactly one remote peer pairs.
        const present = Object.keys(room.getPeers()).find((id) => id !== selfPeerId);
        if (present !== undefined) {
          release();
          resolve(createTrysteroTransport(room, selfPeerId, present, { early }));
          return;
        }
        unsubs.push(
          room.onPeerJoin((context) => {
            if (settled || context.peerId === selfPeerId) {
              return;
            }
            // A second distinct joiner cannot happen under maxUsers: 2
            // (Trystero refuses it with 'room-full'); the first peer wins and
            // any later arrival is ignored, never re-paired.
            release();
            resolve(createTrysteroTransport(room, selfPeerId, context.peerId, { early }));
          }),
        );
      } catch (error) {
        fail(
          error instanceof MatchmakingError
            ? error
            : new MatchmakingError("relay-failed", "could not reach the relay network", error),
        );
      }
    })();
  });
}
