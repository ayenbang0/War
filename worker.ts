// Cloudflare Worker that serves the static `dist/` build under the /War path
// prefix of aydenyang.com, so one build artifact serves both GitHub Pages
// (project path) and the custom domain. `dist/` stays root-relative: every
// request under the route reaches this worker first (`run_worker_first`),
// the /War prefix is stripped for the asset lookup, and anything outside
// /War* is a 404 (the rest of the domain is untouched).
//
// No Content-Security-Policy is set here. There is none today, and the versus
// mode opens WebSockets to arbitrary Nostr relays plus WebRTC peer
// connections; a CSP added later must keep `connect-src 'self' wss: https:`
// or it will break matchmaking.

interface Env {
  ASSETS: { fetch: typeof fetch };
  /** Cloudflare Realtime TURN key id and API token (wrangler secrets). Unset = no relay. */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

/** Lifetime of minted TURN credentials; one match is well inside this. */
const TURN_TTL_SECONDS = 6 * 60 * 60;

/**
 * Mint short-lived TURN credentials so peers behind symmetric NATs can relay.
 * 404 when the secrets are not configured (the client then stays STUN-only);
 * 502 when Cloudflare refuses, so a bad key is visible and never silent.
 */
async function turnCredentials(env: Env): Promise<Response> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return new Response("TURN not configured", { status: 404 });
  const upstream = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
    },
  );
  if (!upstream.ok) return new Response("TURN credential request failed: " + upstream.status, { status: 502 });
  return new Response(upstream.body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

const PREFIX = "/War";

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

    if (url.pathname === `${PREFIX}/turn`) return turnCredentials(env);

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
