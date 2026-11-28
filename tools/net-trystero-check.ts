/**
 * Headless unit check for the Trystero versus pieces.
 *
 * Pure parts plus the transport's buffering over a fake room: room-code
 * generation, the inbound message validator, and hold-and-flush delivery.
 * This file never calls `connect()` and opens no real connections — Node has
 * no WebRTC peer connection here, so a real two-tab browser check is still
 * needed before versus mode ships.
 */

import { CODE_LENGTH, MatchmakingError, makeRoomCode } from "../src/net/matchmaking.ts";
import {
  createEarlyAction,
  createTrysteroTransport,
  parseWireMessage,
  WireParseError,
} from "../src/net/trystero-transport.ts";
import type { WireMessage } from "../src/net/transport.ts";
import type { JsonValue, MessageContext, PeerLeaveContext, Room, RoomError } from "trystero";

type Check = { name: string; ok: boolean; detail: string };

const checks: Check[] = [];

function add(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
}

function rejects(raw: unknown): boolean {
  try {
    parseWireMessage(raw);
    return false;
  } catch (error) {
    return error instanceof WireParseError;
  }
}

// --- room codes ---

// A code with lookalike characters mistyped over voice chat joins the wrong
// room (or none); the alphabet must exclude 0/O and 1/I/L.
const CODE_CHARS = new Set("ABCDEFGHJKMNPQRSTUVWXYZ23456789");
const drawn: string[] = [];
let codesWellFormed = true;
for (let i = 0; i < 1000; i++) {
  const code = makeRoomCode();
  drawn.push(code);
  if (code.length !== CODE_LENGTH) {
    codesWellFormed = false;
  }
  for (const ch of code) {
    if (!CODE_CHARS.has(ch)) {
      codesWellFormed = false;
    }
  }
}
add("room codes are 6 chars from the unambiguous alphabet", codesWellFormed, "1000 draws");

// Two players drawing the same code would collide in one room; 29^6 >> 1000
// draws, so any repeat means the entropy source is broken.
add("room codes are unique over 1000 draws", new Set(drawn).size === drawn.length, `${new Set(drawn).size}/1000 distinct`);

// --- validator accept table ---

const accepts: Array<{ label: string; t: WireMessage["t"]; raw: unknown }> = [
  { label: "orders", t: "orders", raw: { t: "orders", tick: 0, orders: [] } },
  {
    label: "orders with payload",
    t: "orders",
    raw: { t: "orders", tick: 41, orders: [{ kind: "hold", squad: 3, x: 1, y: 2, radius: 5, tick: 41, player: 0, seq: 7 }] },
  },
  { label: "hash", t: "hash", raw: { t: "hash", tick: 12, hash: 305419896 } },
  { label: "setup", t: "setup", raw: { t: "setup", setup: { seed: 7 } } },
  { label: "setup null", t: "setup", raw: { t: "setup", setup: null } },
  { label: "ready", t: "ready", raw: { t: "ready" } },
  // A staged setup the validator drops would stall start() forever: the peer
  // waits for a list that passed the wire but never arrived.
  { label: "deployed", t: "deployed", raw: { t: "deployed", orders: [] } },
  {
    label: "deployed with payload",
    t: "deployed",
    raw: { t: "deployed", orders: [{ kind: "place", squad: 2, x: 1, y: 2, tick: 0, player: 1, seq: 1 }] },
  },
];
for (const { label, t, raw } of accepts) {
  // A valid message rejected here stalls the match: the barrier would wait for
  // orders the validator threw away.
  let ok = false;
  try {
    ok = parseWireMessage(raw).t === t;
  } catch {
    ok = false;
  }
  add(`validator accepts ${label}`, ok);
}

// --- validator reject table: each must throw WireParseError, never a half-valid message ---

const cases: Array<{ label: string; raw: unknown }> = [
  // Non-objects reaching the session would crash the barrier on field access.
  { label: "null", raw: null },
  { label: "undefined", raw: undefined },
  { label: "string", raw: '{"t":"ready"}' },
  { label: "number", raw: 42 },
  { label: "array", raw: [{ t: "ready" }] },
  { label: "empty object", raw: {} },
  // An unknown `t` silently accepted would desync: one peer acts, the other drops.
  { label: "unknown t", raw: { t: "move" } },
  { label: "missing t", raw: { tick: 3 } },
  { label: "numeric t", raw: { t: 7 } },
  // A corrupt tick accepted into the barrier shifts every later tick boundary.
  { label: "orders missing tick", raw: { t: "orders", orders: [] } },
  { label: "orders negative tick", raw: { t: "orders", tick: -1, orders: [] } },
  { label: "orders fractional tick", raw: { t: "orders", tick: 1.5, orders: [] } },
  { label: "orders missing array", raw: { t: "orders", tick: 2 } },
  { label: "orders array of non-objects", raw: { t: "orders", tick: 2, orders: [null] } },
  { label: "hash missing hash", raw: { t: "hash", tick: 2 } },
  { label: "hash NaN", raw: { t: "hash", tick: 2, hash: NaN } },
  { label: "setup missing field", raw: { t: "setup" } },
  // A corrupt setup list accepted into start() would fork the battle at tick 0.
  { label: "deployed missing array", raw: { t: "deployed" } },
  { label: "deployed array of non-objects", raw: { t: "deployed", orders: [null] } },
];
for (const { label, raw } of cases) {
  add(`validator rejects ${label}`, rejects(raw));
}

// The failure type must carry a machine-readable reason so the UI can tell
// "room full" from "needs TURN" instead of showing one generic error.
const reasons = ["timeout", "room-full", "relay-failed", "peer-connect-failed"] as const;
add(
  "MatchmakingError carries its closed reason set",
  reasons.every((reason) => new MatchmakingError(reason, reason).reason === reason) &&
    new MatchmakingError("timeout", "x") instanceof Error,
);

// --- transport buffering over a fake room (no network) ---

// Trystero drops action messages that arrive with zero subscribers, so the
// transport must hold pre-subscribe arrivals and flush them in order. These
// fakes prove the hold-and-flush without opening any connection.
function makeFakeRoom(): {
  room: Room;
  inject: (data: unknown, peerId?: string) => void;
  peerLeaves: (peerId: string) => void;
  failRelay: () => void;
  sent: unknown[];
} {
  const messageTaps = new Set<(data: JsonValue, context: MessageContext) => unknown>();
  let peerLeaveTap: ((context: PeerLeaveContext) => unknown) | null = null;
  const errorTaps = new Set<(error: RoomError) => unknown>();
  const sent: unknown[] = [];
  const action = {
    send: (data: JsonValue): Promise<void> => {
      sent.push(data);
      return Promise.resolve();
    },
    onMessage: (handler: (data: JsonValue, context: MessageContext) => unknown): (() => void) => {
      messageTaps.add(handler);
      return () => {
        messageTaps.delete(handler);
      };
    },
  };
  const contextFor = (peerId: string): MessageContext => ({ peerId, userId: peerId, roles: [] });
  // One boundary cast: the fakes implement exactly the surface the transport
  // touches (makeAction/onPeerLeave/onError/leave); nothing here reaches a network.
  const room = {
    makeAction: (_namespace: string) => action,
    onPeerLeave: (handler: (context: PeerLeaveContext) => unknown): (() => void) => {
      peerLeaveTap = handler;
      return () => {
        peerLeaveTap = null;
      };
    },
    onError: (handler: (error: RoomError) => unknown): (() => void) => {
      errorTaps.add(handler);
      return () => {
        errorTaps.delete(handler);
      };
    },
    leave: (): Promise<void> => Promise.resolve(),
  } as unknown as Room;
  return {
    room,
    inject: (data, peerId = "remote") => {
      for (const tap of messageTaps) {
        tap(data as JsonValue, contextFor(peerId));
      }
    },
    peerLeaves: (peerId) => {
      peerLeaveTap?.({ peerId, userId: peerId });
    },
    failRelay: () => {
      const error: RoomError = { code: "relay-failed", message: "relays down", appId: "x", roomId: "y" };
      for (const tap of errorTaps) {
        tap(error);
      }
    },
    sent,
  };
}

{
  // A message arriving before any handler subscribes must be held, not lost:
  // this is the host's one-shot setup racing the guest's first subscribe.
  const fake = makeFakeRoom();
  const transport = createTrysteroTransport(fake.room, "self", "remote");
  const received: WireMessage[] = [];
  fake.inject({ t: "ready" });
  fake.inject({ t: "hash", tick: 5, hash: 99 });
  const silentBeforeSubscribe = received.length === 0;
  transport.onMessage((msg) => {
    received.push(msg);
  });
  const flushedInOrder =
    received.length === 2 && received[0]?.t === "ready" && received[1]?.t === "hash";
  add("transport holds pre-subscribe messages and flushes in order", silentBeforeSubscribe && flushedInOrder);
  // Once a handler exists, arrivals flow straight through.
  fake.inject({ t: "ready" });
  add("transport delivers live messages once subscribed", received.length === 3);
  transport.close();
}

{
  // Pre-pairing capture: createEarlyAction subscribes at join time; the
  // transport adopts the action and replays captures oldest-first, dropping
  // strangers it never paired with.
  const fake = makeFakeRoom();
  const early = createEarlyAction(fake.room);
  fake.inject({ t: "ready" }, "remote");
  fake.inject({ t: "ready" }, "stranger");
  fake.inject({ t: "hash", tick: 1, hash: 7 }, "remote");
  const transport = createTrysteroTransport(fake.room, "self", "remote", { early });
  const received: WireMessage[] = [];
  transport.onMessage((msg) => {
    received.push(msg);
  });
  add(
    "transport replays early captures in order, strangers dropped",
    received.length === 2 && received[0]?.t === "ready" && received[1]?.t === "hash",
  );
  transport.send({ t: "ready" });
  add("transport sends to the adopted action", fake.sent.length === 1);
  transport.close();
}

{
  // Signaling relays carry no data-channel bytes: a post-pairing relay
  // failure must not kill the match; only the peer leaving does.
  const fake = makeFakeRoom();
  const transport = createTrysteroTransport(fake.room, "self", "remote");
  let closed = 0;
  transport.onClose(() => {
    closed++;
  });
  transport.onMessage(() => {});
  fake.failRelay();
  let sendAfterRelay = true;
  try {
    transport.send({ t: "ready" });
  } catch {
    sendAfterRelay = false;
  }
  add("transport survives post-pairing relay-failed", closed === 0 && sendAfterRelay);
  fake.peerLeaves("remote");
  add("transport closes when the remote peer leaves", closed === 1);
}

console.log("");
console.log("net-trystero-check");
for (const c of checks) {
  console.log("  " + (c.ok ? "PASS  " : "FAIL  ") + c.name + (c.detail ? "  <- " + c.detail : ""));
}
const ok = checks.every((c) => c.ok);
console.log("");
console.log(ok ? "net-trystero-check passed" : "NET-TRYSTERO CHECK FAILED");
console.log("");
process.exit(ok ? 0 : 1);
