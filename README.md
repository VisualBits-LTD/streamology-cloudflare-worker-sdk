# Streamology Cloudflare Worker SDK

A Cloudflare Worker you deploy in **your own** Cloudflare account. It sits between your
web pages and the Streamology tile API and caches tile responses in Workers KV, so
your visitors' traffic does not turn into origin traffic.

> Status: early draft. The v2 tile API it targets is still being specified, and the
> header and endpoint names below may change. Use the bundled mock origin to try it.

## What it proxies

- `GET /api/v2/streams/tiles/{z}/{x}/{y}`
- `GET /api/v2/locations/tiles/{z}/{x}/{y}`

Anything else returns 404; non-GET returns 405.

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

`tile:v1:<format>:<path>?<sorted query>`. JSON and GeoJSON are cached separately; the
format comes from the `format` query parameter, else the `Accept` header. Credential-like
query parameters (`token`, `access_token`, `api_key`, `key`, ...) are dropped. Keys longer
than 400 characters are hashed.

### Security

The token is only read from the secret binding and sent in the `Authorization` header to
the origin. It is not part of any cache key, stored record, or log line (covered by tests).
Responses are `Cache-Control: private, no-cache`; add your own access control in front of
the Worker if tiles must not be public.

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
- Whether 401/403 may ever serve stale data is an open policy question; today it never does.
- The `X-Tile-Freshness` header is a proposal and may change.
