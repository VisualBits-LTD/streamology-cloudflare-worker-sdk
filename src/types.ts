import type { RouteId } from './routes';

/** A stored tile. Times are epoch milliseconds. */
export interface TileRecord {
  body: string;
  etag: string;
  contentType: string;
  fetchedAt: number;
  expiresAt: number;
  staleUntil: number;
}

/**
 * Minimal storage contract. KV is the default implementation; an R2 (or
 * Durable Object / D1) implementation only has to satisfy these two methods.
 */
export interface TileStorage {
  get(key: string): Promise<TileRecord | null>;
  /** `ttlSeconds` is a hint for backends that can expire entries themselves. */
  put(key: string, record: TileRecord, ttlSeconds: number): Promise<void>;
}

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
  /** Routes served; anything else is a 404. Defaults to every route except `player`. */
  enabledRoutes?: ReadonlySet<RouteId>;
  /** List-route overrides; they win over `freshSeconds` / `staleIfErrorSeconds` and the origin hint. */
  listFreshSeconds?: number;
  listStaleIfErrorSeconds?: number;
  /** Player lifetime in seconds (default 60). Player data is never served stale. */
  playerFreshSeconds?: number;
  /** Non-secret label prepended to every key; change it when ORIGIN_TOKEN moves to another project. */
  cachePrefix?: string;
  /** When set, every request must carry `Authorization: Bearer <clientToken>`. */
  clientToken?: string;
}

export const DEFAULT_FRESH_SECONDS = 14400;
export const DEFAULT_STALE_IF_ERROR_SECONDS = 86400;
export const DEFAULT_PLAYER_FRESH_SECONDS = 60;

export type TileFormat = 'json' | 'geojson';

export interface Logger {
  (event: string, fields?: Record<string, string | number | boolean>): void;
}
