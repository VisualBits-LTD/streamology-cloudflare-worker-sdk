import type { RouteSpec } from './routes';
import type { TileFormat } from './types';

export const TILE_PATH = /^\/api\/v2\/(streams|locations)\/tiles\/(\d+)\/(\d+)\/(\d+)$/;

// Credentials must never reach a storage key (or a log line). Strip the usual
// query-string credential names defensively, in case a caller sends one.
const CREDENTIAL_PARAMS = new Set(['token', 'access_token', 'api_key', 'apikey', 'key', 'authorization']);

/** `format` param wins; otherwise Accept decides; default is JSON. */
export function resolveFormat(url: URL, accept: string | null): TileFormat {
  const param = url.searchParams.get('format')?.toLowerCase();
  if (param === 'geojson') return 'geojson';
  if (param === 'json') return 'json';
  if (accept && /application\/geo\+json|application\/geojson/i.test(accept)) return 'geojson';
  return 'json';
}

export function normalizePath(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/** Sorted, credential-free, `format`-free query string (format is keyed separately). */
export function normalizeQuery(url: URL): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of url.searchParams) {
    const lower = k.toLowerCase();
    if (lower === 'format' || CREDENTIAL_PARAMS.has(lower)) continue;
    pairs.push([k, v]);
  }
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1));
  return new URLSearchParams(pairs).toString();
}

const MAX_KEY_LENGTH = 400; // KV keys are limited to 512 bytes.

/**
 * Representation used for a route. Tiles: `format` param, else Accept. Lists: only the streams list
 * negotiates, and only via `Accept: application/geo+json` (the origin has no `format` param there).
 * Everything else is JSON, so Accept variations never fragment the cache.
 */
export function resolveRouteFormat(spec: RouteSpec | undefined, url: URL, accept: string | null): TileFormat {
  if (!spec || spec.kind === 'tile') return resolveFormat(url, accept);
  return spec.geojsonAccept && accept && /application\/geo\+json/i.test(accept) ? 'geojson' : 'json';
}

/**
 * Short, non-reversible identifier for a player token: SHA-256, hex, truncated to 128 bits. It is the only
 * form of a token that may appear in a storage key, coalescing key or in-memory map.
 */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Cache key = prefix + route family + format + normalized path + sorted query. JSON and GeoJSON are
 * cached separately. A token is never an input; in player mode `tokenHash` (see `hashToken`) isolates entries
 * per token. `prefix` is an operator-chosen, non-secret label.
 */
export async function buildCacheKey(
  url: URL,
  accept: string | null,
  spec?: RouteSpec,
  prefix = '',
  tokenHash?: string,
): Promise<string> {
  const format = resolveRouteFormat(spec, url, accept);
  const query = normalizeQuery(url);
  const family = spec && spec.kind !== 'tile' ? `${spec.kind}:v1` : 'tile:v1';
  const head = `${prefix ? `${prefix}:` : ''}${family}:${tokenHash ? `t-${tokenHash}:` : ''}${format}:`;
  const key = `${head}${normalizePath(url.pathname)}${query ? `?${query}` : ''}`;
  if (key.length <= MAX_KEY_LENGTH) return key;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${head}sha256:${hex}`;
}
