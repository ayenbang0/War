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
  prefix, sets `Cache-Control` on successful asset responses, and serves
  TURN credentials at `/War/ice` (below).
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

## `/War/ice` (TURN credentials)

`worker.ts` also answers `GET /War/ice` with `{ "iceServers": [...] }`,
`Cache-Control: no-store`. The versus client fetches it (3 s timeout) before
joining a room and hands the servers to WebRTC. With no TURN key configured,
or if Cloudflare's API fails, the answer is `{ "iceServers": [] }` and players
connect on STUN alone (most home networks are fine; two strict networks are
not). The worker calls
`POST https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers`
with `Authorization: Bearer <TURN_KEY_API_TOKEN>` and `{"ttl": 86400}`, drops
the `:53` URLs (browsers block that port), and returns only the short-lived
username/credential pair. The API token never leaves the worker.

## TURN relay (optional)

Some pairs of networks (school, office, many mobile carriers) will not let two
browsers connect directly; the lobby then says it found the opponent but could
not connect. A TURN relay fixes that by carrying the game's traffic. Cloudflare
Realtime TURN has a free monthly allowance that a two-player game will not
come close to.

1. In the Cloudflare dashboard open **Realtime → TURN Server** and create a
   TURN key (any name, e.g. `war`). Copy the **Turn Token ID** and the
   **API Token** it shows; the token is shown once.
2. Store both as Worker secrets (never in `wrangler.jsonc` or the repo):

   ```sh
   npx wrangler secret put TURN_KEY_ID          # paste the Turn Token ID
   npx wrangler secret put TURN_KEY_API_TOKEN   # paste the API Token
   ```

   Secrets apply to the deployed worker immediately; no redeploy needed.
3. Check: `curl https://aydenyang.com/War/ice` should list `turn:` and
   `turns:` URLs with a `username` and `credential`. `{"iceServers":[]}` means
   a secret is missing or wrong (`npx wrangler tail` shows the API's status).

To turn TURN off again, `npx wrangler secret delete TURN_KEY_ID`.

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
