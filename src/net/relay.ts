/**
 * Relay (TURN) options for matchmaking: fetched from the site's own /War/turn
 * endpoint (worker.ts), which mints short-lived Cloudflare credentials.
 */
import type { ConnectOptions } from "./matchmaking.ts";

/**
 * Parse the endpoint's body into connect options. Throws on a body that is not
 * `{ iceServers: [{ urls, ... }, ...] }`, so a wrong response is loud.
 */
export function parseRelayBody(body: unknown): ConnectOptions {
  if (typeof body !== "object" || body === null) throw new Error("relay: body is not an object");
  const servers = (body as { iceServers?: unknown }).iceServers;
  if (!Array.isArray(servers) || servers.length === 0) throw new Error("relay: no iceServers");
  for (const s of servers) {
    const urls = (s as { urls?: unknown } | null)?.urls;
    if (typeof urls !== "string" && !(Array.isArray(urls) && urls.length > 0)) {
      throw new Error("relay: ice server without urls");
    }
  }
  return { rtcConfig: { iceServers: servers as RTCIceServer[] } };
}

/**
 * Connect options with TURN when the site offers it. 404 means the site has no
 * relay configured: STUN-only, said once in the console. Any other failure
 * also falls back (a relay outage must not block direct connections) but is
 * logged as an error.
 */
export async function relayOptions(
  fetchFn: typeof fetch = fetch,
  url = "./turn",
): Promise<ConnectOptions | undefined> {
  try {
    const res = await fetchFn(url, { cache: "no-store" });
    if (res.status === 404) {
      console.warn("versus: no TURN relay configured; peers behind strict NATs may fail to connect");
      return undefined;
    }
    if (!res.ok) throw new Error("relay endpoint answered " + res.status);
    return parseRelayBody(await res.json());
  } catch (err) {
    console.error("versus: TURN relay unavailable, using STUN only:", err);
    return undefined;
  }
}
