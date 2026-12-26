# Streamology Cloudflare Worker SDK

A Cloudflare Worker you deploy in **your own** Cloudflare account. It sits between your
web pages and the Streamology tile API and caches tile responses in Workers KV, so
your visitors' traffic does not turn into origin traffic.

> Status: early draft. The v2 tile API it targets is still being specified, and the
> header and endpoint names below may change. Use the bundled mock origin to try it.

## What it proxies

| Route id | Path | Mode / Default |
| --- | --- | --- |
| `streams.tiles` | `GET /api/v2/streams/tiles/{z}/{x}/{y}` | origin mode only |
| `locations.tiles` | `GET /api/v2/locations/tiles/{z}/{x}/{y}` | origin mode only |
| `streams.list` | `GET /api/v2/streams` | origin mode only |
| `locations.list` | `GET /api/v2/locations` | origin mode only |
| `clips.list` | `GET /api/v2/clips` | origin mode only |
| `player.config` | `GET /api/v2/player/config` | player mode only |
| `player.streams.list` | `GET /api/v2/player/streams` | player mode only |
| `player.locations.list` | `GET /api/v2/player/locations` | player mode only |
| `player.streams.status` | `GET /api/v2/player/streams/status?names[]=...` | player mode only, never cached |
| `player.streams.detail` | `GET /api/v2/player/streams/{name}` | player mode only, never cached |
| `player.streams.dvr` | `GET /api/v2/player/streams/{name}/dvr` | player mode only, never cached |
| `viewer.layouts` | `GET`/`PUT /api/v2/viewer-layouts` | player mode only, Worker KV |

The allowlist is explicit: any other path returns 404 and non-GET (except `PUT /api/v2/viewer-layouts` in player mode) returns 405. Narrow or
widen it with `ENABLED_ROUTES`, a comma-separated list of route ids (for example
`ENABLED_ROUTES=streams.list,clips.list`). Unknown ids make the Worker refuse to start, and routes belonging to the other `AUTH_MODE` still return 404.

Tile routes allowlist their documented query parameters (`page`, `results`, `tag`, `format`, plus `status` on `streams.tiles`) and reject unknown parameters with `400 unsupported_query_parameter`. Origin response bodies are capped at 10 MiB; oversized responses are cancelled and answered with `502 origin_response_too_large` without caching.

### List endpoints

Lists (`streams`, `locations`, `clips`) are cached per full query: paging (`page`, `results`),
filters, `tag`/`tags[]` and so on. Query parameters are sorted, credential-like ones are
dropped, and parameters the origin does not document for that route are rejected with
`400 unsupported_query_parameter` (this also bounds how many cache entries a client can create).
Equivalent requests that differ textually (e.g. `page=1` vs. no `page`) use separate entries.

- The origin sends a strong `ETag` and `Cache-Control: private, no-cache` on lists and no
  `X-Tile-Freshness`, so the fresh lifetime is `LIST_FRESH_SECONDS`, else `FRESH_SECONDS`,
  else **4 hours**. Revalidation uses `If-None-Match`. Staleness of up to that lifetime is
  the trade-off for not hitting the origin; lower it if you need fresher lists.
- `GET /api/v2/streams` returns GeoJSON only when `Accept` contains `application/geo+json`;
  that is a separate cache entry. Locations and clips are JSON only. The Worker never forwards
  the client's raw `Accept` and never adds a `format` parameter to list requests.
- Only a `200` with an `ETag` and without `no-store` is stored. Anything else is relayed
  once with `Cache-Control: private, no-store` and not cached.
- Not supported (rejected with 400), because the origin serves them uncached or they expose
  short-lived data: `streams?include=syndicated`, `playlist_eligible`, `clips?include=media`
  (signed media URLs). `clips?include=drafts` is allowed.
- `Link` headers are never forwarded and bodies are not rewritten. The origin's v2 list
  bodies carry paging as `meta` numbers, not absolute URLs.

### Auth modes

Set `AUTH_MODE` to choose how the Worker authenticates to the origin.

**`origin` (default): one deployment = one token.** The Worker uses the secret `ORIGIN_TOKEN` for every
request and never forwards a client's `Authorization`. Content depends on the project behind that token.

- Deploy one Worker (and one KV namespace) per project token.
- If you point a deployment at a different project's token, use a new KV namespace or change
  `CACHE_PREFIX`; otherwise old entries from the previous project are served until they age out.
- By default the Worker does not authenticate clients: anyone who can reach it can read what its token can
  read. Set the secret `CLIENT_TOKEN` to require `Authorization: Bearer <CLIENT_TOKEN>`, or put your own
  access control in front. Keep that value out of browser code you do not want to expose.
- Player-mode routes (`/api/v2/player/*` and `/api/v2/viewer-layouts`) are not served in this mode (404).

**`player`: browsers bring their own token.** A player in a browser holds only its own player token (a
read-only credential that is public by design, because it ships in the page) and calls the Worker, which
**forwards that token** to the Streamology API's dedicated `/api/v2/player/*` playback endpoints. `ORIGIN_TOKEN` and
`CLIENT_TOKEN` must not be set (the Worker answers 500 if they are). The seven player-mode routes are on by
default; origin-mode routes (`/api/v2/streams`, `/api/v2/locations`, `/api/v2/clips`, `/api/v2/*/tiles/*`)
return 404 in this mode.

- Requests without a well-formed `Authorization: Bearer <token>` get `401` before any origin call. Tokens in
  the query string are ignored.
- Cache entries are isolated per token. The key contains a SHA-256 of the token (hex, first 128 bits), never
  the token: `list:v1:t-<hash>:json:/api/v2/player/locations`. In-flight coalescing is per token as well. A token never
  appears in a key, stored record, log line or error body. Origin 4xx bodies are replaced with a generic
  problem document in this mode.
- Only a `200` from the origin is stored; `401`, `403`, `404` and every other non-200 are relayed and never stored,
  so random tokens cannot fill KV. Previously unseen tokens are also rate limited per isolate
  (`MAX_NEW_TOKENS_PER_SECOND`, default 20): beyond that the Worker answers `429` with `Retry-After: 1` without
  calling the origin.
- **Revocation:** a revoked token keeps being served from cache until its entry expires (60 seconds for
  `player.config`, the list lifetime for lists, which is hours by default). When the origin answers `401`/`403`
  on a refresh, the response is passed through, no stale copy is served, and that token's entry is deleted. Lower
  `LIST_FRESH_SECONDS` if that window is too long for you.
- `player.config` (`GET /api/v2/player/config`, no query parameters): the player's remote configuration. The
  fresh lifetime is `PLAYER_CONFIG_FRESH_SECONDS` if set, else the origin's `Cache-Control: max-age`, else 60
  seconds, and it is never served stale. The Worker also parses the project UUID (`data.project_id`, with a few
  fallback shapes accepted defensively, only accepting a well-formed UUID), stores it with the entry and uses it
  to key per-viewer layouts in KV.
- Player list routes (`player.streams.list` at `GET /api/v2/player/streams` and `player.locations.list` at
  `GET /api/v2/player/locations`): minimal, player-scoped paginated lists (`page` and `results` only, JSON only).
  They use the same list caching, per-token isolation and ETag revalidation as origin-mode lists.
- Live routes (`player.streams.detail`, `player.streams.dvr`, `player.streams.status` under `/api/v2/player/streams/*`)
  are what a player needs to start playback. Their
  responses carry live status and short-lived signed playback URLs, so they are **pass-through only**: never read
  from or written to KV, never coalesced, never served stale (an origin failure is a `502`/`504`), always
  `Cache-Control: private, no-store`. The caller's token is forwarded; its `If-None-Match` goes to the origin and
  the origin's `ETag` / `304` come back unchanged. `401`/`403`/`404` and other 4xx are relayed with a generic body.
  The per-token new-token cap and the origin concurrency cap still apply. `{name}` must be a 32-character hex stream
  name and `names[]` values must be stream names (at most 100); anything else is `400` before any origin call.
  Layouts are no longer proxied: they arrive in `data.layouts` of `player.config`, so the v1 `layouts.list` route
  was removed.
- Other routes keep their lifetimes (4 hours by default for list routes).

### Viewer layouts (player mode only)

`GET` and `PUT /api/v2/viewer-layouts` persist a viewer's saved layouts in the Worker's own KV namespace
(`TILE_KV`, the existing binding; keys start with `viewer-layouts:`). They are never forwarded to the origin.
The route id is `viewer.layouts`; it is on by default in player mode and a 404 in origin mode.

- **Auth.** The same `Authorization: Bearer <player token>`. The Worker resolves the project through the cached
  `/api/v2/player/config` path (`data.project_id`), so an invalid token gets the same 401/403 as other routes. A project id
  from the client is never used.
- **Identity.** Send exactly one header, otherwise `400`:
  `X-Viewer-Id` (anonymous id, lowercase hex, 32-64 chars) or `X-Viewer-User` (host-provided string, 1-128 chars).
  Keys are `viewer-layouts:{project}:a:{id}` and `viewer-layouts:{project}:u:{sha256(user)}`.
  **Security note:** a `user` id is not signed, so it is guessable: anyone holding the embed token can read or
  overwrite that user's layouts. Anonymous ids are 128-bit secrets and only as guessable as the id itself.
- **GET** returns `200 {"data":{"layouts":[...],"updatedAt":<ms epoch>}}`, or `{"layouts":[],"updatedAt":0}` when
  nothing is stored (nothing is written until a PUT). `Cache-Control: private, no-store`.
- **PUT** takes `{"layouts":[...]}` (max 32 KB, else `413`; an array of at most 50 objects, else `422`; malformed
  JSON is `400`), stores it opaquely, sets `updatedAt` to the server time and answers like GET.
- **Write limit.** One save per 2 seconds per viewer, otherwise `429` with `Retry-After`. It is exact within one
  isolate; across isolates it relies on the stored `updatedAt`, and KV reads may be cached for up to 60 seconds, so
  concurrent saves from different locations can briefly exceed it. Reads are eventually consistent for the same
  reason (a save may not be visible to another location for up to about a minute).
- **Expiry.** Entries expire 90 days after the last write or renewal. A read renews the expiry at most once per 24
  hours (in the background); reads inside that window write nothing.
- No new binding or variable is required. The `PUT` response, CORS preflight and `Allow` header list `GET, PUT, OPTIONS`.

### Browser access (CORS)

The Worker is called cross-origin from your sites, so it answers `OPTIONS` preflights itself (no origin call) and
adds CORS headers to every response:

- `ALLOWED_ORIGINS` is a comma-separated list of exact origins (for example `https://www.example.com`), or `*`.
  The default is empty: no browser origin is allowed. A request carrying a browser `Origin` that is not listed gets
  `403`, with no origin call. (`Origin` is easy to forge outside browsers, so this is a guard against other
  websites, not authentication.)
- Allowed responses carry `Access-Control-Allow-Origin` (the matching origin, or `*`),
  `Access-Control-Allow-Headers: Authorization, If-None-Match, Accept`, `Access-Control-Allow-Methods: GET, OPTIONS`
  (player mode: `... Accept, Content-Type, X-Viewer-Id, X-Viewer-User` and `GET, PUT, OPTIONS`),
  `Access-Control-Max-Age: 3600` on preflights, and `Access-Control-Expose-Headers: ETag, X-Tile-Freshness,
  X-Tile-Cache, Retry-After`. No credentials header is sent.
- `Vary: Origin` is always set, plus `Authorization, Accept` in player mode.
- The browser gets the `ETag` and a `304` for a matching `If-None-Match` (when the origin supplied an ETag). Responses are `Cache-Control: private, no-cache`, so browsers revalidate with the Worker each time.
  The Worker does not forward `X-Tile-Freshness` to browsers yet, though it is listed as exposed.

## Setup

```sh
npm install
npx wrangler kv namespace create TILE_KV     # put the id in wrangler.toml
npx wrangler secret put ORIGIN_TOKEN         # origin mode only: your API token; never commit it
# set ORIGIN_BASE_URL in wrangler.toml (placeholder: https://api.example.com)
# player mode instead: set AUTH_MODE = "player" and ALLOWED_ORIGINS in wrangler.toml; no ORIGIN_TOKEN
npx wrangler deploy
```

### Configuration

| Name | Kind | Default | Meaning |
| --- | --- | --- | --- |
| `AUTH_MODE` | var | `origin` | `origin` or `player` (see above) |
| `ORIGIN_TOKEN` | secret | required in origin mode | Bearer token sent to the origin; must be unset in player mode |
| `ALLOWED_ORIGINS` | var | none | Browser origins allowed (comma-separated, or `*`) |
| `MAX_NEW_TOKENS_PER_SECOND` | var | 20 | Player mode: unseen tokens sent to the origin per second per isolate |
| `ORIGIN_BASE_URL` | var | required | Origin base URL |
| `FRESH_SECONDS` | var | origin hint, else 14400 | Fresh lifetime; overrides the hint |
| `STALE_IF_ERROR_SECONDS` | var | origin hint, else 86400 | How long stale data may be served on origin errors |
| `JITTER_RATIO` | var | 0.15 | Lifetime jitter, +/- this fraction |
| `ORIGIN_TIMEOUT_MS` | var | 5000 | Origin request timeout |
| `MAX_ORIGIN_CONCURRENCY` | var | 20 | Per-isolate cap on simultaneous origin fetches |
| `BACKOFF_SECONDS` | var | 30 | Per-isolate pause on origin calls after a failure |
| `ENABLED_ROUTES` | var | by mode | Route allowlist (see above) |
| `LIST_FRESH_SECONDS` | var | `FRESH_SECONDS`, else 14400 | Fresh lifetime for list routes |
| `LIST_STALE_IF_ERROR_SECONDS` | var | `STALE_IF_ERROR_SECONDS`, else 86400 | Stale-if-error window for list routes |
| `PLAYER_CONFIG_FRESH_SECONDS` | var | origin max-age, else 60 | `player.config` lifetime (no stale serving) |
| `CACHE_PREFIX` | var | none | Non-secret label prepended to every key |
| `CLIENT_TOKEN` | secret | none | Origin mode only: if set, clients must send it as a bearer token |

The origin may send `X-Tile-Freshness: max-age=N, stale-if-error=M` as a hint. Worker
config overrides it.

## Behaviour

Each cached record holds: body, etag, content type, fetchedAt, expiresAt, staleUntil.
Response header `X-Tile-Cache` reports what happened.

| State | What happens |
| --- | --- |
| MISS | Fetch from origin, store, serve (`MISS`) |
| FRESH | Serve from KV with no origin call (`FRESH`) |
| EXPIRED | Revalidate with `If-None-Match`. 304 extends `expiresAt` (with jitter), 200 replaces the record |
| Origin timeout / 5xx / 429 / network error | Serve stale (`STALE`) and back off; with no stale copy: 429 passes through, others give 502/504 |
| 401 / 403 | Passed through; no stale copy is served |
| Past `staleUntil` | Treated as a miss |
| Over concurrency cap | Serve stale if present, otherwise 503 with `Retry-After` |

Concurrent requests for the same key in one isolate share a single origin call.

### Cache key

`tile:v1:<format>:<path>?<sorted query>` for tiles and `list:v1:...` / `config:v1:...` for the other routes, with an optional `<CACHE_PREFIX>:` in front. In player mode a `t-<token hash>:` segment follows the family. JSON and GeoJSON are cached separately; the
format comes from the `format` query parameter, else the `Accept` header. Credential-like
query parameters (`token`, `access_token`, `api_key`, `key`, ...) are dropped. Keys longer
than 400 characters are hashed.

### Security

The token (the secret `ORIGIN_TOKEN`, or in player mode the caller's own token) is only sent in the
`Authorization` header to the origin. It is not part of any cache key, stored record, or log line (covered by tests).
Responses are `Cache-Control: private, no-cache`; in origin mode set `CLIENT_TOKEN` or add your own access control
in front of the Worker if the data must not be public.

## Local development with the mock origin

```sh
npm run mock-origin                    # http://127.0.0.1:8790, tokens "local-dev-token" and "second-dev-token"
printf 'ORIGIN_TOKEN=local-dev-token\n' > .dev.vars
npx wrangler dev --var ORIGIN_BASE_URL:http://127.0.0.1:8790
curl -i http://localhost:8787/api/v2/streams/tiles/3/1/2   # wrangler serves on :8787 by default
```

Mock options: `MOCK_PORT`, `MOCK_TOKENS` (or `MOCK_TOKEN`), `MOCK_FRESHNESS`, `MOCK_SLOW_MS`. Admin endpoints:
`POST /__admin/bump` (new ETag), `POST /__admin/mode?m=ok|500|429|slow|drop`,
`GET /__admin/stats`, `POST /__admin/reset`. `MOCK_TOKENS` takes a comma-separated list (each token is a
different player for `/api/v2/player/config`). For player mode run `npx wrangler dev --var ORIGIN_BASE_URL:http://127.0.0.1:8790
--var AUTH_MODE:player` without `ORIGIN_TOKEN` in `.dev.vars` and send `Authorization: Bearer local-dev-token`. To target a local Streamology API instance instead, set
`ORIGIN_BASE_URL` to its URL and `ORIGIN_TOKEN` to a token it issued.

## Tests

```sh
npm test          # vitest in the Workers runtime
npm run typecheck
npm run build     # wrangler deploy --dry-run
```

## Storage

Storage sits behind a small `TileStorage` interface (`get`, `put`). KV is the only
backend today; R2 is not implemented.

## Assumptions still to be measured

These are not verified and should not be relied on until measured on a real account:

- KV read-after-write and cross-location propagation delay (documented as eventual).
- KV write rate limits (per key and per namespace) under revalidation load.
- Per-operation cost versus R2 or the Cache API at expected traffic.
- Minimum `expirationTtl` (the code assumes 60 s) and the maximum value size for tile bodies.
- Maximum key length (the code assumes 400 characters is safe and hashes beyond that).
- Interaction with Tiered Cache / Cache API in front of the Worker.
- Limits of your Cloudflare plan (subrequests, CPU time).

## Known gaps

- Coalescing, backoff, and the concurrency cap are per isolate, not global.
- Bodies are stored as text; binary tile formats are unsupported.
- No R2 backend, no purge endpoint.
- Tile responses are stored even when the origin sends no ETag or `no-store`; list and config responses are not.
- Cached lists can be older than the origin's own view by up to the fresh lifetime; there is no purge.
- Whether 401/403 may ever serve stale data is an open policy question; today it never does.
- The new-token cap is per isolate, so the effective global rate scales with the number of isolates.
- The `X-Tile-Freshness` header is a proposal and may change.
