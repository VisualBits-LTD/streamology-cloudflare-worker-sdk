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
 * Cache key = format + normalized path + sorted query. JSON and GeoJSON are
 * cached separately. The token is never an input.
 */
export async function buildCacheKey(url: URL, accept: string | null): Promise<string> {
  const format = resolveFormat(url, accept);
  const query = normalizeQuery(url);
  const key = `tile:v1:${format}:${normalizePath(url.pathname)}${query ? `?${query}` : ''}`;
  if (key.length <= MAX_KEY_LENGTH) return key;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `tile:v1:${format}:sha256:${hex}`;
}
