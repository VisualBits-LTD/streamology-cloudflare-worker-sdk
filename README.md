# Streamology Cloudflare Worker SDK

A Cloudflare Worker you deploy in **your own** Cloudflare account. It sits between your
web pages and the Streamology tile API and caches tile responses in Workers KV, so
your visitors' traffic does not turn into origin traffic.

> Status: early draft. The v2 tile API it targets is still being specified, and the
> header and endpoint names below may change. Use the bundled mock origin to try it.

## What it proxies

| Route id | Path | Default |
| --- | --- | --- |
| `streams.tiles` | `GET /api/v2/streams/tiles/{z}/{x}/{y}` | on |
| `locations.tiles` | `GET /api/v2/locations/tiles/{z}/{x}/{y}` | on |
| `streams.list` | `GET /api/v2/streams` | on |
| `locations.list` | `GET /api/v2/locations` | on |
| `clips.list` | `GET /api/v2/clips` | on |
| `player` | `GET /api/v2/player` | **off** (opt-in, see below) |

The allowlist is explicit: any other path returns 404 and non-GET returns 405. Narrow or
widen it with `ENABLED_ROUTES`, a comma-separated list of route ids (for example
`ENABLED_ROUTES=streams.list,clips.list`). Unknown ids make the Worker refuse to start.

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

### One deployment = one project token

List content depends on the project (and permissions) behind `ORIGIN_TOKEN`. Cache keys never
contain a token, and the Worker never forwards a client's `Authorization` to the origin, so a
client cannot read another project's data through it. Consequences:

- Deploy one Worker (and one KV namespace) per project token.
- If you point a deployment at a different project's token, use a new KV namespace or change
  `CACHE_PREFIX`; otherwise old entries from the previous project are served until they age out.
- By default the Worker does not authenticate clients: anyone who can reach it can read
  what its token can read (disabled streams, clip names, drafts...). Set the secret
  `CLIENT_TOKEN` to require `Authorization: Bearer <CLIENT_TOKEN>` on every request, or put your own
  access control in front. Keep that value out of browser code that you do not want to expose.
- Lists are returned the same for every caller of one token, so sharing entries between clients
  is correct.

### Player (`player`, opt-in)

`GET /api/v2/player` returns the project's player document, which includes the plaintext embed
token when the origin token has the `player_embed` permission, and a rotation takes effect on the
origin immediately. It is therefore off by default and cached conservatively when enabled:
it is only served when `CLIENT_TOKEN` is set (otherwise 403), it takes no query parameters, it is
cached for `PLAYER_FRESH_SECONDS` (default 60) and **never served stale**, and `no-store` responses are not
stored. Prefer an origin token without `player_embed` for this Worker. `PATCH` and token rotation are not proxied.

## Setup

```sh
npm install
npx wrangler kv namespace create TILE_KV     # put the id in wrangler.toml
npx wrangler secret put ORIGIN_TOKEN         # your API token; never commit it
# set ORIGIN_BASE_URL in wrangler.toml (placeholder: https://api.example.com)
npx wrangler deploy
```

### Configuration

| Name | Kind | Default | Meaning |
| --- | --- | --- | --- |
| `ORIGIN_TOKEN` | secret | required | Bearer token sent to the origin |
| `ORIGIN_BASE_URL` | var | required | Origin base URL |
| `FRESH_SECONDS` | var | origin hint, else 14400 | Fresh lifetime; overrides the hint |
| `STALE_IF_ERROR_SECONDS` | var | origin hint, else 86400 | How long stale data may be served on origin errors |
| `JITTER_RATIO` | var | 0.15 | Lifetime jitter, +/- this fraction |
| `ORIGIN_TIMEOUT_MS` | var | 5000 | Origin request timeout |
| `MAX_ORIGIN_CONCURRENCY` | var | 20 | Per-isolate cap on simultaneous origin fetches |
| `BACKOFF_SECONDS` | var | 30 | Per-isolate pause on origin calls after a failure |
| `ENABLED_ROUTES` | var | all but `player` | Route allowlist (see above) |
| `LIST_FRESH_SECONDS` | var | `FRESH_SECONDS`, else 14400 | Fresh lifetime for list routes |
| `LIST_STALE_IF_ERROR_SECONDS` | var | `STALE_IF_ERROR_SECONDS`, else 86400 | Stale-if-error window for list routes |
| `PLAYER_FRESH_SECONDS` | var | 60 | Player lifetime (no stale serving) |
| `CACHE_PREFIX` | var | none | Non-secret label prepended to every key |
| `CLIENT_TOKEN` | secret | none | If set, clients must send it as a bearer token |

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

`tile:v1:<format>:<path>?<sorted query>` for tiles and `list:v1:...` / `player:v1:...` for the other routes, with an optional `<CACHE_PREFIX>:` in front. JSON and GeoJSON are cached separately; the
format comes from the `format` query parameter, else the `Accept` header. Credential-like
query parameters (`token`, `access_token`, `api_key`, `key`, ...) are dropped. Keys longer
than 400 characters are hashed.

### Security

The token is only read from the secret binding and sent in the `Authorization` header to
the origin. It is not part of any cache key, stored record, or log line (covered by tests).
Responses are `Cache-Control: private, no-cache`; set `CLIENT_TOKEN` or add your own access control
in front of the Worker if the data must not be public.

## Local development with the mock origin

```sh
npm run mock-origin                    # http://127.0.0.1:8790, token "local-dev-token"
printf 'ORIGIN_TOKEN=local-dev-token\n' > .dev.vars
npx wrangler dev --var ORIGIN_BASE_URL:http://127.0.0.1:8790
curl -i http://localhost:8787/api/v2/streams/tiles/3/1/2   # wrangler serves on :8787 by default
```

Mock options: `MOCK_PORT`, `MOCK_TOKEN`, `MOCK_FRESHNESS`, `MOCK_SLOW_MS`. Admin endpoints:
`POST /__admin/bump` (new ETag), `POST /__admin/mode?m=ok|500|429|slow|drop`,
`GET /__admin/stats`, `POST /__admin/reset`. To target a local Console instead, set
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
- Tile responses are stored even when the origin sends no ETag or `no-store`; list and player responses are not.
- Cached lists can be older than the origin's own view by up to the fresh lifetime; there is no purge.
- Whether 401/403 may ever serve stale data is an open policy question; today it never does.
- The `X-Tile-Freshness` header is a proposal and may change.
