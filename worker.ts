// Cloudflare Worker that serves the static `dist/` build under the /War path
// prefix of aydenyang.com, so one build artifact serves both GitHub Pages
// (project path) and the custom domain. `dist/` stays root-relative: every
// request under the route reaches this worker first (`run_worker_first`),
// the /War prefix is stripped for the asset lookup, and anything outside
// /War* is a 404 (the rest of the domain is untouched).
//
// `/War/ice` (alias `/War/turn`) is the one dynamic route: short-lived TURN credentials from
// Cloudflare Realtime TURN, for player pairs whose networks block a direct
// WebRTC path (see iceServers below and docs/DEPLOY.md, "TURN relay").
//
// No Content-Security-Policy is set here. There is none today, and the versus
// mode opens WebSockets to arbitrary Nostr relays plus WebRTC peer
// connections; a CSP added later must keep `connect-src 'self' wss: https:`
// or it will break matchmaking.

interface Env {
  ASSETS: { fetch: typeof fetch };
  /** Cloudflare Realtime TURN key id (a secret; optional -- no TURN without it). */
  TURN_KEY_ID?: string;
  /** API token for that TURN key (a secret; never sent to the browser). */
  TURN_KEY_API_TOKEN?: string;
}

const PREFIX = "/War";

/** How long the TURN credentials we hand out stay valid: a day covers any session. */
const TURN_TTL_SECONDS = 86_400;
/** Give the credential API this long; the client waits 3 s for the whole answer. */
const TURN_API_TIMEOUT_MS = 2_500;

/** One ICE server entry as the browser's RTCPeerConnection takes it. */
interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      // Per-visitor credentials: never cache them at the edge or in the browser.
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Keep only well-formed ICE entries, and drop port-53 URLs: Cloudflare lists
 * TURN on :53 for odd networks, but browsers block or stall on that port, so
 * their docs advise filtering it out client-side.
 */
function cleanIceServers(raw: unknown): IceServer[] {
  // generate-ice-servers answers `{ iceServers: [...] }`; the older
  // /credentials/generate answered `{ iceServers: {...} }` -- take either.
  const list = typeof raw === "object" && raw !== null ? (raw as { iceServers?: unknown }).iceServers : undefined;
  const entries = Array.isArray(list) ? list : typeof list === "object" && list !== null ? [list] : [];
  const out: IceServer[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { urls, username, credential } = entry as Record<string, unknown>;
    const all = typeof urls === "string" ? [urls] : Array.isArray(urls) ? urls : [];
    const kept = all.filter((u): u is string => typeof u === "string" && !/:53(\?|$)/.test(u));
    if (kept.length === 0) continue;
    out.push({
      urls: kept,
      ...(typeof username === "string" ? { username } : {}),
      ...(typeof credential === "string" ? { credential } : {}),
    });
  }
  return out;
}

/**
 * `GET /War/ice`: `{ iceServers }` for the versus client. Asks Cloudflare
 * Realtime TURN for credentials with the key in the worker's secrets. With
 * no key configured, or on any failure, answers `{ iceServers: [] }` (the
 * client then runs on STUN alone). The API token never leaves the worker;
 * only the short-lived username/credential pair does.
 */
async function iceServers(env: Env): Promise<Response> {
  const keyId = env.TURN_KEY_ID;
  const token = env.TURN_KEY_API_TOKEN;
  if (!keyId || !token) return json({ iceServers: [] });
  try {
    const upstream = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(TURN_API_TIMEOUT_MS),
      },
    );
    if (!upstream.ok) {
      // Status only: the body could echo request details, and the token
      // must never reach a log or the client.
      console.warn("ice: TURN credential API answered", upstream.status);
      return json({ iceServers: [] });
    }
    return json({ iceServers: cleanIceServers(await upstream.json()) });
  } catch (error) {
    console.warn("ice: TURN credential API failed:", error instanceof Error ? error.name : "error");
    return json({ iceServers: [] });
  }
}

/** Cache policy for a successfully served asset path (post-strip). */
function cacheControl(assetPath: string): string {
  // Vite emits content-hashed filenames under /assets/; immutable is safe.
  if (assetPath.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  // Entry HTML (and extensionless SPA-ish paths) must revalidate so new
  // deploys are picked up immediately.
  if (assetPath.endsWith(".html") || !assetPath.includes(".")) return "no-cache";
  // Favicons and other unhashed root files: short shared cache.
  return "public, max-age=600";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Canonical prefix URL: /War without the trailing slash redirects.
    if (url.pathname === PREFIX) {
      url.pathname = `${PREFIX}/`;
      return Response.redirect(url.toString(), 308);
    }

    if (url.pathname !== `${PREFIX}/` && !url.pathname.startsWith(`${PREFIX}/`)) {
      return new Response("Not found", { status: 404 });
    }

    // /War/turn is the same route under the name the first version of this
    // endpoint shipped with, so either address works.
    if (url.pathname === `${PREFIX}/ice` || url.pathname === `${PREFIX}/turn`) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      return iceServers(env);
    }

    // `assets.html_handling` is "none", so the asset worker only answers
    // exact paths and never emits prefix-less redirects of its own
    // (with the default "auto-trailing-slash", /e2e.html would 307 to /e2e
    // and the Location would escape the /War prefix). Directory paths map
    // to their index.html explicitly here instead.
    let assetPath = url.pathname.slice(PREFIX.length) || "/";
    if (assetPath.endsWith("/")) assetPath += "index.html";
    const asset = await env.ASSETS.fetch(
      new Request(new URL(assetPath + url.search, url.origin), request),
    );

    // Pass failures through untouched: caching a 404 (especially as
    // immutable) would pin the miss at the edge.
    if (!asset.ok) return asset;

    const headers = new Headers(asset.headers);
    headers.set("Cache-Control", cacheControl(assetPath));
    // Stream the body through without buffering unbounded content in memory.
    return new Response(asset.body, {
      status: asset.status,
      statusText: asset.statusText,
      headers,
    });
  },
};
