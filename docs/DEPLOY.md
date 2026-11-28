# Deploy: `https://aydenyang.com/War/`

Static site (same `dist/` GitHub Pages publishes) served through a thin
Cloudflare Worker on a zone route, so the rest of `aydenyang.com` is
unaffected. The existing Pages workflow is untouched.

## Design

- `wrangler.jsonc`: Worker `war`, `assets.directory: ./dist`, route
  `aydenyang.com/War*` (zone route with `zone_name`, **not** a
  custom_domain, so it coexists with whatever else is on the domain).
- `worker.ts` (one file, no game imports): 308-redirects `/War` to `/War/`,
  strips the `/War` prefix for the asset lookup, 404s anything outside the
  prefix, and sets `Cache-Control` on successful asset responses.
- `assets.html_handling: "none"` (not the default `auto-trailing-slash`):
  the default 307-redirects `/e2e.html` to `/e2e`, and that prefix-less
  `Location` would escape the `/War` route. With `"none"` the asset worker
  only answers exact paths, and `worker.ts` maps trailing-`/` paths to
  `index.html` itself. Rewriting `Location` on 3xx was rejected: it keeps a
  redirect round-trip for every page load and re-couples the worker to
  platform redirect conventions; exact-path serving has neither cost.

Alternatives rejected: `assets.base_path: "/War"` would move the prefix
mapping into implicit platform behavior (including its interaction with a
user worker for headers) that cannot be verified without a real deploy;
building with `base: '/War/'` into `dist/War/` would fork the build from the
Pages one. The explicit worker is ~70 lines and its routing is readable.

Verified against real local `wrangler dev` (no login), `dist/` as built:
`/War` → 308 to `/War/`; `/War/` and `/War/index.html` → 200 `no-cache`
(body byte-identical to `dist/index.html`); `/War/e2e.html` → 200 `no-cache`
(byte-identical to `dist/e2e.html`, no 307 escape); `/War/assets/*.js` →
200 `immutable`; `/other` → 404.

Cache headers (set in `worker.ts`, on 2xx only — failures pass through so a
404 is never pinned at the edge):

| Path | Header |
| --- | --- |
| `/assets/*` (Vite content-hashed) | `public, max-age=31536000, immutable` |
| `*.html`, extensionless paths | `no-cache` (new deploys picked up immediately) |
| Other unhashed root files | `public, max-age=600` |

No `Content-Security-Policy` is added (there is none today). Versus mode
opens WebSockets to arbitrary Nostr relays plus WebRTC peer connections; any
future CSP must keep `connect-src 'self' wss: https:` or matchmaking breaks.

## One-time setup (user)

1. The `aydenyang.com` zone must be on your Cloudflare account.
2. `npx wrangler login`, then confirm with `npx wrangler whoami`.

## Deploy

```sh
npm run deploy        # build + `wrangler deploy`
npm run preview:cf    # build + dry run only: validates config/bundle, uploads nothing
```

After the first deploy, open `https://aydenyang.com/War/` and check devtools:
`index.html` → `no-cache`, `assets/*` → `immutable`.
