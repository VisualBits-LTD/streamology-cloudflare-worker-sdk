import type { RouteId } from './routes';

/** A stored tile. Times are epoch milliseconds. */
export interface TileRecord {
  body: string;
  etag: string;
  contentType: string;
  fetchedAt: number;
  expiresAt: number;
  staleUntil: number;
  /** Project UUID parsed from a `/api/v2/player/config` response (never a credential). */
  projectUuid?: string;
}

/**
 * Minimal storage contract. KV is the default implementation; an R2 (or
 * Durable Object / D1) implementation only has to satisfy these two methods.
 */
export interface TileStorage {
  get(key: string): Promise<TileRecord | null>;
  /** `ttlSeconds` is a hint for backends that can expire entries themselves. */
  put(key: string, record: TileRecord, ttlSeconds: number): Promise<void>;
  /** Drops an entry (used when the origin rejects the credential). Backends without it rely on expiry. */
  delete?(key: string): Promise<void>;
}

/** `origin`: one server-held token for everything. `player`: each browser sends, and the Worker forwards, its own token. */
export type AuthMode = 'origin' | 'player';

export interface TileConfig {
  /** Origin base URL, e.g. https://api.example.com (no trailing slash needed). */
  originBaseUrl: string;
  /** Overrides the origin's max-age hint when set (seconds). */
  freshSeconds?: number;
  /** Overrides the origin's stale-if-error hint when set (seconds). */
  staleIfErrorSeconds?: number;
  /** Used when neither the override nor the hint is present. */
  defaultFreshSeconds: number;
  defaultStaleIfErrorSeconds: number;
  /** Fraction, 0.15 means expiresAt is lifetime * (1 +/- 15%). */
  jitterRatio: number;
  originTimeoutMs: number;
  /** Max simultaneous origin fetches per isolate. */
  maxOriginConcurrency: number;
  /** After an origin failure, skip revalidation of that key for this long. */
  backoffSeconds: number;
  /** Routes served; anything else is a 404. Defaults depend on `authMode`. */
  enabledRoutes?: ReadonlySet<RouteId>;
  /** List-route overrides; they win over `freshSeconds` / `staleIfErrorSeconds` and the origin hint. */
  listFreshSeconds?: number;
  listStaleIfErrorSeconds?: number;
  /** `/api/v2/player/config` lifetime override in seconds. Else the origin's `max-age`, else 60. Never served stale. */
  playerConfigFreshSeconds?: number;
  /** Default `origin`. */
  authMode?: AuthMode;
  /** Browser origins allowed to call the Worker (exact match, or `*`). Empty = no browser origin is allowed. */
  allowedOrigins?: readonly string[];
  /** Player mode: per-isolate cap on previously unseen tokens sent to the origin per second. */
  maxNewTokensPerSecond?: number;
  /** Non-secret label prepended to every key; change it when ORIGIN_TOKEN moves to another project. */
  cachePrefix?: string;
  /** Origin mode only: when set, every request must carry `Authorization: Bearer <clientToken>`. */
  clientToken?: string;
  /** Maximum origin response body size in bytes before rejecting with 502 (default 10 MiB). */
  maxOriginBodyBytes?: number;
}

export const DEFAULT_FRESH_SECONDS = 14400;
export const DEFAULT_STALE_IF_ERROR_SECONDS = 86400;
export const DEFAULT_PLAYER_CONFIG_FRESH_SECONDS = 60;
export const DEFAULT_MAX_NEW_TOKENS_PER_SECOND = 20;
export const DEFAULT_MAX_ORIGIN_BODY_BYTES = 10 * 1024 * 1024;

export type TileFormat = 'json' | 'geojson';

export interface Logger {
  (event: string, fields?: Record<string, string | number | boolean>): void;
}
