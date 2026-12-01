/**
 * 2-player versus matchmaking over Trystero Nostr discovery + WebRTC.
 *
 * One player calls `makeRoomCode()`, sends the 6 characters out of band, and
 * both players call `connect(code)`. Whoever's `peerId` sorts lower is the
 * host (`isHost` in transport.ts); the host owns the match setup.
 *
 * NAT: two browsers find each other over Nostr relays, then need a network
 * path between them. STUN ({@link DEFAULT_ICE_SERVERS}) finds a direct path
 * through most home routers; two strict NATs (many school, office and mobile
 * networks) need a TURN relay to carry the traffic. Before joining, connect()
 * asks the site for short-lived TURN credentials at `./ice` (served by
 * worker.ts at aydenyang.com/War/ice; see docs/DEPLOY.md) and adds whatever
 * comes back. Without TURN such pairs fail with `peer-connect-failed`, whose
 * message explains it in plain words.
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
/**
 * After Trystero reports that the WebRTC path to a found peer failed, how
 * long to keep waiting for one of its own redials to get through.
 */
export const PEER_CONNECT_GRACE_MS = 15_000;
/** How long to wait for `./ice` (TURN credentials) before joining without it. */
export const ICE_FETCH_TIMEOUT_MS = 3_000;
/**
 * Nostr relays used for discovery. Trystero takes this many from its default
 * list, shuffled by the app id -- so both players pick the SAME relays -- and
 * a match needs only one of them to be up. Its default is 5; public relays
 * come and go, so a few more buy headroom for a handful more sockets.
 */
export const RELAY_REDUNDANCY = 8;

/** STUN servers: enough for a direct path through most home NATs. */
export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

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

/** Where connect() is, for a progress line in the lobby. */
export type ConnectPhase =
  /** Fetching relay (TURN) credentials from the site. */
  | "preparing"
  /** Connecting to the matchmaking relays. */
  | "joining-relays"
  /** In the room, nobody else here yet. */
  | "waiting-for-opponent"
  /** Someone is in the room; the direct connection to them is not up yet. */
  | "connecting-to-opponent";

/** A one-line, human-readable status for a phase. */
export function describeConnectPhase(phase: ConnectPhase): string {
  switch (phase) {
    case "preparing":
      return "Preparing the connection…";
    case "joining-relays":
      return "Joining the matchmaking relays…";
    case "waiting-for-opponent":
      return "Waiting for your opponent to join…";
    case "connecting-to-opponent":
      return "Found your opponent — connecting…";
  }
}

export interface ConnectOptions {
  /** Milliseconds to wait for the remote peer; default 60s. */
  timeoutMs?: number;
  /** Extra TURN servers, on top of whatever `./ice` returns. */
  turnConfig?: TurnServerConfig[];
  /** RTC overrides. `iceServers` here REPLACES {@link DEFAULT_ICE_SERVERS}. */
  rtcConfig?: RTCConfiguration;
  /**
   * Where to fetch TURN credentials (`{ iceServers }` JSON), relative to the
   * page; default `"./ice"`. `null` skips the fetch.
   */
  iceUrl?: string | null;
  /** Called as connect() moves through its phases (never after it settles). */
  onProgress?: (phase: ConnectPhase) => void;
  /** Reconnect grace for the transport; see trystero-transport.ts. */
  reconnectGraceMs?: number;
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

// -- ICE servers -----------------------------------------------------------------

function isUrlList(value: unknown): value is string | string[] {
  if (typeof value === "string") return value.length > 0;
  return Array.isArray(value) && value.length > 0 && value.every((u) => typeof u === "string" && u.length > 0);
}

/**
 * Validate an `./ice` response body: `{ iceServers: RTCIceServer[] }`. Keeps
 * only well-formed entries (urls as a string or string list; username and
 * credential, when present, strings) and copies just those fields, so a
 * broken or hostile response can never reach RTCPeerConnection.
 */
export function parseIceServers(body: unknown): RTCIceServer[] {
  if (typeof body !== "object" || body === null) return [];
  const list = (body as { iceServers?: unknown }).iceServers;
  // Cloudflare's older credential endpoint answered with one object, not a list.
  const entries = Array.isArray(list) ? list : typeof list === "object" && list !== null ? [list] : [];
  const out: RTCIceServer[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { urls, username, credential } = entry as Record<string, unknown>;
    if (!isUrlList(urls)) continue;
    if (username !== undefined && typeof username !== "string") continue;
    if (credential !== undefined && typeof credential !== "string") continue;
    out.push({
      urls: Array.isArray(urls) ? [...urls] : urls,
      ...(username !== undefined ? { username } : {}),
      ...(credential !== undefined ? { credential } : {}),
    });
  }
  return out;
}

/**
 * Fetch TURN credentials from the site. Never throws: any failure (no such
 * route in dev or on GitHub Pages, a timeout, bad JSON) yields `[]`, and the
 * match goes ahead on STUN alone.
 *
 * @param url - Relative to the page (`document.baseURI`), or absolute.
 * @param timeoutMs - Abort after this long; default 3 s.
 */
export async function fetchIceServers(url = "./ice", timeoutMs = ICE_FETCH_TIMEOUT_MS): Promise<RTCIceServer[]> {
  if (typeof fetch !== "function") return [];
  let target: string;
  try {
    const base = typeof document !== "undefined" ? document.baseURI : undefined;
    target = new URL(url, base).toString();
  } catch {
    return [];
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target, {
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return [];
    return parseIceServers(await response.json());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// -- failures --------------------------------------------------------------------

const NO_PATH_ADVICE =
  "This usually means one of your networks (school, office, some mobile or hotel Wi-Fi) blocks direct " +
  "player-to-player connections. Try a different network — a phone hotspot often works.";

/** The failure for a peer we found but could not reach. */
function noPathError(turnConfigured: boolean, detail?: unknown): MatchmakingError {
  return new MatchmakingError(
    "peer-connect-failed",
    turnConfigured
      ? "Found your opponent, but could not connect to them, not even through the relay server. " + NO_PATH_ADVICE
      : "Found your opponent, but your two networks would not let a direct connection through, and no relay " +
          "(TURN) server is available to carry the game between them. " + NO_PATH_ADVICE,
    detail,
  );
}

/** Turn a Trystero room error into the failure the player sees. */
export function toMatchmakingError(error: RoomError, turnConfigured: boolean): MatchmakingError {
  switch (error.code) {
    case "room-full":
      return new MatchmakingError("room-full", "That room already has two players. Make a new code.", error);
    case "relay-failed":
      return new MatchmakingError(
        "relay-failed",
        "Could not reach any of the matchmaking relays. Check your internet connection; some networks block " +
          "them, so another network may work.",
        error,
      );
    case "peer-connect-failed":
      return noPathError(error.turnConfigured, error);
    case "decrypt-failed":
      return new MatchmakingError(
        "peer-connect-failed",
        "Someone is in that room, but on a different version of the game. Both players should reload the page.",
        error,
      );
    default:
      // ban/handshake/peer/identity/plugin failures all mean the peer never
      // became reachable, with the original kept in detail.
      return new MatchmakingError(
        "peer-connect-failed",
        `Could not connect to your opponent (${error.code}).` + (turnConfigured ? "" : " " + NO_PATH_ADVICE),
        error,
      );
  }
}

/** True when any server in the list is a TURN relay. */
function hasTurn(servers: readonly { urls: string | string[] }[]): boolean {
  return servers.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/i.test(u)));
}

// -- connect ---------------------------------------------------------------------

/**
 * Join the 2-player room for `code` and resolve once the remote peer arrives.
 *
 * `identity: 'none'` gives every tab an ephemeral userId, so two tabs in one
 * browser count as two distinct users under `maxUsers: 2` (the default
 * `'local'` persistence reunites tabs under one userId and the second tab
 * would never take a seat). `selfId`/`remoteId` still use `peerId`, the
 * per-connection handle that targeted sends resolve against.
 *
 * Failures are told apart for the player: nobody came (`timeout`), the room
 * is taken (`room-full`), the relays are unreachable (`relay-failed`), or the
 * opponent was found but no network path opened (`peer-connect-failed`,
 * after giving Trystero's redials {@link PEER_CONNECT_GRACE_MS} to succeed,
 * or at the overall timeout once a peer was seen). Every
 * `MatchmakingError.message` is a sentence fit to show the player as is.
 *
 * @param code - Room code from `makeRoomCode()` (case/whitespace tolerant).
 * @param opts - Timeout, TURN/RTC overrides, the `./ice` URL, progress callback.
 * @returns A Transport speaking only to the single remote peer.
 * @throws {MatchmakingError} On any of the failures above. Throws `Error`
 *   for programmer errors (empty code, bad timeout).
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
  let settled = false;
  const progress = (phase: ConnectPhase): void => {
    if (!settled) opts?.onProgress?.(phase);
  };
  const iceUrl = opts?.iceUrl === undefined ? "./ice" : opts.iceUrl;
  let fetched: RTCIceServer[] = [];
  if (iceUrl !== null) {
    progress("preparing");
    fetched = await fetchIceServers(iceUrl);
  }
  const iceServers = [...(opts?.rtcConfig?.iceServers ?? DEFAULT_ICE_SERVERS)];
  // Trystero appends turnConfig to rtcConfig.iceServers when it builds each
  // RTCPeerConnection, and reports `turnConfigured` from both.
  const turnConfig: TurnServerConfig[] = [
    ...fetched.map((s) => ({
      urls: s.urls,
      ...(s.username !== undefined ? { username: s.username } : {}),
      ...(typeof s.credential === "string" ? { credential: s.credential } : {}),
    })),
    ...(opts?.turnConfig ?? []),
  ];
  const turnConfigured = hasTurn([...iceServers, ...turnConfig]);

  progress("joining-relays");
  const room: Room = joinRoom(
    {
      appId: APP_ID,
      // Two seats: us plus one opponent. A third tab gets 'room-full'.
      maxUsers: 2,
      password: passwordForCode(normalized),
      // Ephemeral per-tab identity: two tabs in one browser are two peers.
      // (See the doc comment on connect for why 'local' breaks that.)
      identity: "none",
      relayConfig: { redundancy: RELAY_REDUNDANCY },
      rtcConfig: { ...opts?.rtcConfig, iceServers },
      ...(turnConfig.length > 0 ? { turnConfig } : {}),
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
    const unsubs: Unsubscribe[] = [];
    /** Set once Trystero names a peer in this room: a timeout then means "no path", not "nobody came". */
    let sawPeer = false;
    let peerTimer: ReturnType<typeof setTimeout> | null = null;
    const release = (): void => {
      settled = true;
      clearTimeout(timer);
      if (peerTimer !== null) clearTimeout(peerTimer);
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
    const pair = (selfPeerId: string, remotePeerId: string): void => {
      if (settled) return;
      release();
      resolve(
        createTrysteroTransport(room, selfPeerId, remotePeerId, {
          early,
          ...(opts?.reconnectGraceMs !== undefined ? { reconnectGraceMs: opts.reconnectGraceMs } : {}),
        }),
      );
    };
    const timer = setTimeout(() => {
      fail(
        sawPeer
          ? noPathError(turnConfigured)
          : new MatchmakingError(
              "timeout",
              `Nobody joined room ${normalized} within ${Math.round(timeoutMs / 1000)} seconds. ` +
                "Check that you both typed the same code, then try again.",
            ),
      );
    }, timeoutMs);
    unsubs.push(
      room.onError((error) => {
        if (error.code === "peer-connect-failed" || error.code === "handshake-failed" || error.code === "peer-error") {
          // Someone is here but the path to them failed. Trystero redials on
          // its own, so give that a while before calling the match off.
          sawPeer = true;
          progress("connecting-to-opponent");
          if (peerTimer === null) {
            peerTimer = setTimeout(() => {
              fail(toMatchmakingError(error, turnConfigured));
            }, PEER_CONNECT_GRACE_MS);
          }
          return;
        }
        fail(toMatchmakingError(error, turnConfigured));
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
          pair(selfPeerId, present);
          return;
        }
        if (!sawPeer) progress("waiting-for-opponent");
        unsubs.push(
          room.onPeerJoin((context) => {
            if (settled || context.peerId === selfPeerId) {
              return;
            }
            // A second distinct joiner cannot happen under maxUsers: 2
            // (Trystero refuses it with 'room-full'); the first peer wins and
            // any later arrival is ignored, never re-paired.
            pair(selfPeerId, context.peerId);
          }),
        );
      } catch (error) {
        fail(
          error instanceof MatchmakingError
            ? error
            : new MatchmakingError(
                "relay-failed",
                "Could not reach any of the matchmaking relays. Check your internet connection; some networks " +
                  "block them, so another network may work.",
                error,
              ),
        );
      }
    })();
  });
}
