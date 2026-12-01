/**
 * Relay option parsing and fallback.
 * If this fails: a malformed TURN response is accepted (peers get a broken
 * ICE config), or a missing/failed relay blocks connecting instead of falling
 * back to STUN-only.
 */
import { parseRelayBody, relayOptions } from "../src/net/relay.ts";

let bad = 0;
const check = (name: string, ok: boolean): void => {
  console.log("  " + (ok ? "PASS  " : "FAIL  ") + name);
  if (!ok) bad++;
};
const throws = (f: () => unknown): boolean => { try { f(); return false; } catch { return true; } };
const reply = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

const good = { iceServers: [{ urls: ["stun:stun.example:3478"] }, { urls: ["turn:t.example:3478"], username: "u", credential: "c" }] };
check("a valid body becomes rtcConfig.iceServers", parseRelayBody(good).rtcConfig?.iceServers?.length === 2);
check("empty iceServers is rejected", throws(() => parseRelayBody({ iceServers: [] })));
check("a server without urls is rejected", throws(() => parseRelayBody({ iceServers: [{ username: "u" }] })));
check("a non-object body is rejected", throws(() => parseRelayBody("x")));

const origWarn = console.warn, origErr = console.error;
console.warn = () => {}; console.error = () => {};
const on404 = await relayOptions(reply(404, {}));
const on502 = await relayOptions(reply(502, {}));
const onGarbage = await relayOptions(reply(200, { nope: 1 }));
const onThrow = await relayOptions((async () => { throw new Error("offline"); }) as typeof fetch);
console.warn = origWarn; console.error = origErr;
check("404 (not configured) falls back to STUN-only", on404 === undefined);
check("an upstream failure falls back", on502 === undefined);
check("a garbage 200 falls back", onGarbage === undefined);
check("a network error falls back", onThrow === undefined);
check("a good 200 yields options", (await relayOptions(reply(200, good)))?.rtcConfig?.iceServers?.length === 2);
console.log(bad === 0 ? "net-relay-check verified" : "NET-RELAY-CHECK BROKEN");
process.exit(bad === 0 ? 0 : 1);
