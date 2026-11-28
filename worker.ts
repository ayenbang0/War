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
