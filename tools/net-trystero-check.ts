/**
 * Headless unit check for the Trystero versus pieces.
 *
 * Pure parts plus the transport over a fake room: room-code generation, the
 * inbound message validator (epochs included), hold-and-flush delivery, a
 * bad payload that must never throw out of Trystero's callback, the
 * reconnect grace (re-pairing with a returning peer, or closing when the
 * grace runs out), the ICE-server fetch and parse, the matchmaking failure
 * messages, and worker.ts's `/War/ice` route against a mocked Cloudflare API.
 * This file never calls `connect()` and opens no real connections — Node has
 * no WebRTC peer connection here, so a real two-tab browser check is still
 * needed before versus mode ships.
 */

import {
  CODE_LENGTH,
  DEFAULT_ICE_SERVERS,
  describeConnectPhase,
  fetchIceServers,
  MatchmakingError,
  makeRoomCode,
  parseIceServers,
  toMatchmakingError,
  type ConnectPhase,
} from "../src/net/matchmaking.ts";
import worker from "../worker.ts";
import {
  createEarlyAction,
  createTrysteroTransport,
  parseWireMessage,
  WireParseError,
} from "../src/net/trystero-transport.ts";
import type { WireMessage } from "../src/net/transport.ts";
import type { JsonValue, MessageContext, PeerJoinContext, PeerLeaveContext, Room, RoomError } from "trystero";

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
  { label: "orders", t: "orders", raw: { t: "orders", m: 0, tick: 0, orders: [] } },
  {
    label: "orders with payload",
    t: "orders",
    raw: { t: "orders", m: 3, tick: 41, orders: [{ kind: "hold", squad: 3, x: 1, y: 2, radius: 5, tick: 41, player: 0, seq: 7 }] },
  },
  { label: "hash", t: "hash", raw: { t: "hash", m: 0, tick: 12, hash: 305419896 } },
  { label: "setup", t: "setup", raw: { t: "setup", setup: { seed: 7 } } },
  { label: "setup null", t: "setup", raw: { t: "setup", setup: null } },
  { label: "ready", t: "ready", raw: { t: "ready" } },
  // A staged setup the validator drops would stall start() forever: the peer
  // waits for a list that passed the wire but never arrived.
  { label: "deployed", t: "deployed", raw: { t: "deployed", m: 0, orders: [] } },
  {
    label: "deployed with payload",
    t: "deployed",
    raw: { t: "deployed", m: 1, orders: [{ kind: "place", squad: 2, x: 1, y: 2, tick: 0, player: 1, seq: 1 }] },
  },
  // A resume the validator drops leaves a reconnected match stalled forever.
  { label: "resume", t: "resume", raw: { t: "resume", m: 0, have: 3 } },
  { label: "army", t: "army", raw: { t: "army", m: 2, army: { doctrine: "maneuver", squads: [] } } },
  { label: "army null", t: "army", raw: { t: "army", m: 0, army: null } },
  { label: "ping", t: "ping", raw: { t: "ping", n: 7 } },
  { label: "pong", t: "pong", raw: { t: "pong", n: 7 } },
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
  { label: "orders missing tick", raw: { t: "orders", m: 0, orders: [] } },
  { label: "orders negative tick", raw: { t: "orders", m: 0, tick: -1, orders: [] } },
  { label: "orders fractional tick", raw: { t: "orders", m: 0, tick: 1.5, orders: [] } },
  { label: "orders missing array", raw: { t: "orders", m: 0, tick: 2 } },
  { label: "orders array of non-objects", raw: { t: "orders", m: 0, tick: 2, orders: [null] } },
  { label: "hash missing hash", raw: { t: "hash", m: 0, tick: 2 } },
  { label: "hash NaN", raw: { t: "hash", m: 0, tick: 2, hash: NaN } },
  { label: "setup missing field", raw: { t: "setup" } },
  // A corrupt setup list accepted into start() would fork the battle at tick 0.
  { label: "deployed missing array", raw: { t: "deployed", m: 0 } },
  { label: "deployed array of non-objects", raw: { t: "deployed", m: 0, orders: [null] } },
  // No epoch, no way to tell this match from the last: a rematch would
  // swallow the old match's tail (the "duplicate remote orders" bug).
  { label: "orders missing epoch", raw: { t: "orders", tick: 0, orders: [] } },
  { label: "hash missing epoch", raw: { t: "hash", tick: 0, hash: 1 } },
  { label: "deployed missing epoch", raw: { t: "deployed", orders: [] } },
  { label: "orders negative epoch", raw: { t: "orders", m: -1, tick: 0, orders: [] } },
  { label: "orders fractional epoch", raw: { t: "orders", m: 0.5, tick: 0, orders: [] } },
  { label: "orders string epoch", raw: { t: "orders", m: "0", tick: 0, orders: [] } },
  { label: "resume missing epoch", raw: { t: "resume", have: 3 } },
  { label: "resume missing have", raw: { t: "resume", m: 0 } },
  { label: "resume negative have", raw: { t: "resume", m: 0, have: -1 } },
  { label: "army missing epoch", raw: { t: "army", army: {} } },
  { label: "army missing army", raw: { t: "army", m: 0 } },
  { label: "ping missing nonce", raw: { t: "ping" } },
  { label: "pong fractional nonce", raw: { t: "pong", n: 1.5 } },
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
  peerJoins: (peerId: string) => void;
  failRelay: () => void;
  sent: unknown[];
  targets: unknown[];
  peers: Set<string>;
  left: () => number;
} {
  const messageTaps = new Set<(data: JsonValue, context: MessageContext) => unknown>();
  let peerLeaveTap: ((context: PeerLeaveContext) => unknown) | null = null;
  let peerJoinTap: ((context: PeerJoinContext) => unknown) | null = null;
  const errorTaps = new Set<(error: RoomError) => unknown>();
  const sent: unknown[] = [];
  const targets: unknown[] = [];
  const peers = new Set<string>(["remote"]);
  let leaves = 0;
  const action = {
    send: (data: JsonValue, options?: { target?: unknown }): Promise<void> => {
      sent.push(data);
      targets.push(options?.target);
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
  // touches (makeAction/onPeerLeave/onPeerJoin/getPeers/onError/leave);
  // nothing here reaches a network.
  const room = {
    makeAction: (_namespace: string) => action,
    onPeerLeave: (handler: (context: PeerLeaveContext) => unknown): (() => void) => {
      peerLeaveTap = handler;
      return () => {
        peerLeaveTap = null;
      };
    },
    onPeerJoin: (handler: (context: PeerJoinContext) => unknown): (() => void) => {
      peerJoinTap = handler;
      return () => {
        peerJoinTap = null;
      };
    },
    getPeers: () => Object.fromEntries([...peers].map((id) => [id, {}])),
    onError: (handler: (error: RoomError) => unknown): (() => void) => {
      errorTaps.add(handler);
      return () => {
        errorTaps.delete(handler);
      };
    },
    leave: (): Promise<void> => {
      leaves++;
      return Promise.resolve();
    },
  } as unknown as Room;
  return {
    room,
    inject: (data, peerId = "remote") => {
      for (const tap of messageTaps) {
        tap(data as JsonValue, contextFor(peerId));
      }
    },
    peerLeaves: (peerId) => {
      peers.delete(peerId);
      peerLeaveTap?.({ peerId, userId: peerId });
    },
    peerJoins: (peerId) => {
      peers.add(peerId);
      peerJoinTap?.({ peerId, userId: peerId, roles: [] });
    },
    targets,
    peers,
    left: () => leaves,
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
  fake.inject({ t: "hash", m: 0, tick: 5, hash: 99 });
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
  fake.inject({ t: "hash", m: 0, tick: 1, hash: 7 }, "remote");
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
  transport.close();
}

// --- a bad payload never throws out of Trystero's callback ---

{
  // Trystero catches and logs a throwing handler, so a throw here used to
  // leave the match frozen with no UI. The default now logs and closes.
  const fake = makeFakeRoom();
  const transport = createTrysteroTransport(fake.room, "self", "remote");
  let closed = 0;
  transport.onClose(() => {
    closed++;
  });
  transport.onMessage(() => {});
  const quiet = console.error;
  console.error = () => {};
  let threw = false;
  try {
    fake.inject({ t: "orders", tick: 1, orders: [] }); // no epoch: an older build
  } catch {
    threw = true;
  } finally {
    console.error = quiet;
  }
  add("a malformed payload does not throw out of the callback", !threw);
  add("by default a malformed payload closes the transport", closed === 1 && transport.state === "closed" && fake.left() === 1);
  // A custom handler sees it instead, and the link stays up.
  const fake2 = makeFakeRoom();
  const seen: string[] = [];
  const t2 = createTrysteroTransport(fake2.room, "self", "remote", {
    onInvalidMessage: (_raw, error) => seen.push(error.message),
  });
  t2.onMessage(() => {});
  fake2.inject(42);
  add("onInvalidMessage receives the parse error", seen.length === 1 && t2.state === "open");
  t2.close();
}

// --- reconnect grace ---

{
  // The remote dropping must not end a match outright: the room stays
  // joined, sends queue, and whoever rejoins within the grace is re-paired
  // (Trystero may hand them a new peerId). The seats must not flip.
  const fake = makeFakeRoom();
  const transport = createTrysteroTransport(fake.room, "aaa", "remote", { reconnectGraceMs: 5_000 });
  let closed = 0;
  let reconnects = 0;
  const received: WireMessage[] = [];
  transport.onClose(() => {
    closed++;
  });
  transport.onReconnect(() => {
    reconnects++;
    // Sessions send their resume from here: the link must already be open.
    if (transport.state === "open") transport.send({ t: "resume", m: 0, have: 7 });
  });
  transport.onMessage((msg) => {
    received.push(msg);
  });
  fake.peerLeaves("remote");
  const deadline = transport.reconnectDeadline;
  add("a leaving peer starts the grace, not the end",
    transport.state === "reconnecting" && closed === 0 && fake.left() === 0 &&
      deadline !== null && deadline > Date.now() + 4_000 && deadline <= Date.now() + 5_000);
  const sentBefore = fake.sent.length;
  transport.send({ t: "ping", n: 1 });
  add("sends queue while reconnecting", fake.sent.length === sentBefore);
  // The returning peer's first message can beat onPeerJoin: hold it.
  fake.inject({ t: "resume", m: 0, have: 4 }, "remote2");
  const heldUntilPaired = received.length === 0;
  fake.peerJoins("remote2");
  add("a peer joining within the grace re-pairs and fires onReconnect",
    transport.state === "open" && reconnects === 1 && transport.reconnectDeadline === null);
  add("queued sends flush to the new peer before the resume",
    fake.sent.length === sentBefore + 2 &&
      (fake.sent[sentBefore] as { t?: string }).t === "ping" &&
      (fake.sent[sentBefore + 1] as { t?: string }).t === "resume" &&
      fake.targets[sentBefore] === "remote2");
  add("the returning peer's early message is held, then delivered",
    heldUntilPaired && received.length === 1 && received[0]?.t === "resume");
  add("remoteId keeps the original pairing, so seats never flip", transport.remoteId === "remote");
  fake.inject({ t: "ready" }, "remote");
  add("the old peer id is no longer heard", received.length === 1);
  transport.close();
}

{
  // A rejoin can be noticed before the old connection's leave: pair with
  // the peer already present the moment the grace starts.
  const fake = makeFakeRoom();
  const transport = createTrysteroTransport(fake.room, "aaa", "remote", { reconnectGraceMs: 5_000 });
  let reconnects = 0;
  transport.onReconnect(() => {
    reconnects++;
  });
  fake.peers.add("remote2");
  fake.peerLeaves("remote");
  add("a peer already back when the old one leaves is paired at once", transport.state === "open" && reconnects === 1);
  transport.close();
}

{
  // Nobody comes back: onClose fires when the grace runs out, and the room is left.
  const fake = makeFakeRoom();
  const transport = createTrysteroTransport(fake.room, "aaa", "remote", { reconnectGraceMs: 40 });
  let closed = 0;
  transport.onClose(() => {
    closed++;
  });
  fake.peerLeaves("remote");
  const early = closed;
  await new Promise((r) => setTimeout(r, 90));
  add("the grace expiring closes the transport once", early === 0 && closed === 1 && transport.state === "closed" && fake.left() === 1);
  let threw = false;
  try {
    transport.send({ t: "ready" });
  } catch {
    threw = true;
  }
  add("send after the grace expired throws", threw);
}

// --- ICE servers ---

{
  add("default STUN servers are Cloudflare and Google",
    JSON.stringify(DEFAULT_ICE_SERVERS.map((s) => s.urls)) ===
      JSON.stringify(["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"]));
  const cf = {
    iceServers: [
      { urls: ["stun:stun.cloudflare.com:3478"] },
      { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u", credential: "c" },
      { urls: 7 },
      { urls: ["turn:x"], username: 3 },
      "junk",
    ],
  };
  const parsed = parseIceServers(cf);
  add("parseIceServers keeps well-formed entries only",
    parsed.length === 2 && parsed[1]?.username === "u" && parsed[1]?.credential === "c", JSON.stringify(parsed));
  add("parseIceServers takes the older single-object shape",
    parseIceServers({ iceServers: { urls: "turn:a", username: "u", credential: "c" } }).length === 1);
  add("parseIceServers turns garbage into nothing",
    parseIceServers(null).length === 0 && parseIceServers({}).length === 0 && parseIceServers({ iceServers: 5 }).length === 0);

  const realFetch = globalThis.fetch;
  const fakeFetch = (respond: (url: string) => Promise<Response>): void => {
    globalThis.fetch = ((input: RequestInfo | URL) => respond(String(input))) as typeof fetch;
  };
  try {
    let asked = "";
    fakeFetch(async (url) => {
      asked = url;
      return new Response(JSON.stringify(cf), { headers: { "content-type": "application/json" } });
    });
    const got = await fetchIceServers("https://aydenyang.com/War/ice");
    add("fetchIceServers returns the parsed servers", got.length === 2 && asked === "https://aydenyang.com/War/ice");
    fakeFetch(async () => new Response("<html>404</html>", { status: 404 }));
    add("fetchIceServers yields [] on a 404 (dev server, GitHub Pages)", (await fetchIceServers("https://x.test/ice")).length === 0);
    fakeFetch(async () => new Response("not json"));
    add("fetchIceServers yields [] on bad JSON", (await fetchIceServers("https://x.test/ice")).length === 0);
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch;
    const started = Date.now();
    const slow = await fetchIceServers("https://x.test/ice", 50);
    add("fetchIceServers gives up at its timeout", slow.length === 0 && Date.now() - started < 1000);
    add("fetchIceServers yields [] for a relative URL with no page", (await fetchIceServers("./ice")).length === 0);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- matchmaking failures speak plainly ---

{
  const base = { message: "x", appId: "a", roomId: "r" };
  const noTurn = toMatchmakingError({ ...base, code: "peer-connect-failed", peerId: "p", turnConfigured: false }, false);
  const withTurn = toMatchmakingError({ ...base, code: "peer-connect-failed", peerId: "p", turnConfigured: true }, true);
  add("a found-but-unreachable peer is told apart from nobody joining",
    noTurn.reason === "peer-connect-failed" && /found your opponent/i.test(noTurn.message));
  add("the no-path message talks about networks and the relay in plain words",
    /network/i.test(noTurn.message) && /relay|TURN/.test(noTurn.message) && /relay server/i.test(withTurn.message),
    noTurn.message);
  const relays = toMatchmakingError({ ...base, code: "relay-failed" }, false);
  add("relay failure is its own reason", relays.reason === "relay-failed" && /internet/i.test(relays.message));
  const full = toMatchmakingError({ ...base, code: "room-full", peerId: "p" }, false);
  add("a full room says so", full.reason === "room-full" && /two players/i.test(full.message));
  const phases: ConnectPhase[] = ["preparing", "joining-relays", "waiting-for-opponent", "connecting-to-opponent"];
  add("every connect phase has a status line", phases.every((p) => describeConnectPhase(p).length > 0));
}

// --- worker.ts: /War/ice ---

{
  const assets = { fetch: (async () => new Response("asset")) as typeof fetch };
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  try {
    const noKey = await worker.fetch(new Request("https://aydenyang.com/War/ice"), { ASSETS: assets });
    const noKeyBody = (await noKey.json()) as { iceServers?: unknown[] };
    add("/War/ice without TURN secrets answers an empty list, uncached",
      noKey.status === 200 && Array.isArray(noKeyBody.iceServers) && noKeyBody.iceServers.length === 0 &&
        noKey.headers.get("cache-control") === "no-store");
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({
        iceServers: [
          { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
          {
            urls: [
              "turn:turn.cloudflare.com:3478?transport=udp",
              "turn:turn.cloudflare.com:53?transport=udp",
              "turns:turn.cloudflare.com:5349?transport=tcp",
            ],
            username: "short-lived-user",
            credential: "short-lived-pass",
          },
        ],
      }));
    }) as typeof fetch;
    const env = { ASSETS: assets, TURN_KEY_ID: "key-123", TURN_KEY_API_TOKEN: "secret-token" };
    const ok = await worker.fetch(new Request("https://aydenyang.com/War/ice"), env);
    const text = await ok.text();
    const body = JSON.parse(text) as { iceServers: Array<{ urls: string[]; username?: string }> };
    const call = calls[0];
    const headers = new Headers(call?.init?.headers);
    add("/War/ice calls Cloudflare's generate-ice-servers with the key and a day's ttl",
      call?.url === "https://rtc.live.cloudflare.com/v1/turn/keys/key-123/credentials/generate-ice-servers" &&
        call.init?.method === "POST" && headers.get("authorization") === "Bearer secret-token" &&
        JSON.parse(String(call.init?.body)).ttl === 86400);
    const urls = body.iceServers.flatMap((s) => s.urls);
    add("/War/ice returns the credentials, minus the :53 URLs browsers block",
      ok.status === 200 && body.iceServers[1]?.username === "short-lived-user" &&
        urls.length === 3 && !urls.some((u) => /:53(\?|$)/.test(u)), JSON.stringify(urls));
    add("/War/ice never leaks the API token or key", !text.includes("secret-token") && ok.headers.get("cache-control") === "no-store");
    globalThis.fetch = (async () => new Response("nope", { status: 401 })) as typeof fetch;
    const quietWarn = console.warn;
    console.warn = () => {};
    const denied = await worker.fetch(new Request("https://aydenyang.com/War/ice"), env);
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const down = await worker.fetch(new Request("https://aydenyang.com/War/ice"), env);
    console.warn = quietWarn;
    add("/War/ice falls back to an empty list when the API refuses or fails",
      JSON.stringify(await denied.json()) === '{"iceServers":[]}' && JSON.stringify(await down.json()) === '{"iceServers":[]}' &&
        denied.headers.get("cache-control") === "no-store");
    const post = await worker.fetch(new Request("https://aydenyang.com/War/ice", { method: "POST" }), env);
    add("/War/ice only answers GET", post.status === 405);
    // The existing routing must be untouched.
    const redirect = await worker.fetch(new Request("https://aydenyang.com/War"), env);
    const outside = await worker.fetch(new Request("https://aydenyang.com/other"), env);
    const index = await worker.fetch(new Request("https://aydenyang.com/War/"), env);
    add("worker routing is unchanged around /War/ice",
      redirect.status === 308 && outside.status === 404 && index.status === 200 &&
        index.headers.get("cache-control") === "no-cache");
  } finally {
    globalThis.fetch = realFetch;
  }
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
