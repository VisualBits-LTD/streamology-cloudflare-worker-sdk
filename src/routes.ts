/**
 * The explicit route allowlist. A request whose path is not an enabled route here is a 404;
 * nothing is proxied by prefix or pattern outside this table.
 */
import type { AuthMode } from './types';

export type RouteId =
  | 'streams.tiles'
  | 'locations.tiles'
  | 'streams.list'
  | 'locations.list'
  | 'clips.list'
  | 'player.config'
  | 'player.streams.list'
  | 'player.locations.list'
  | 'player.streams.status'
  | 'player.streams.detail'
  | 'player.streams.dvr'
  | 'viewer.layouts';

/** `live` routes carry live status and signed playback URLs: forwarded per request, never stored or served stale. */
export type RouteKind = 'tile' | 'list' | 'config' | 'live' | 'layouts';

export interface RouteSpec {
  id: RouteId;
  kind: RouteKind;
  /** Which auth mode owns this route; requests in the other mode return 404 before any origin call. */
  authMode: AuthMode;
  pattern: RegExp;
  /** Query parameters the origin documents for this route; anything else is rejected with 400. */
  allowedParams?: (name: string) => boolean;
  /**
   * Strict form of the path. `pattern` is deliberately loose (any one segment where an id goes) so a malformed id
   * is a 400 with the same shape as a bad query parameter, not an indistinguishable 404.
   */
  validPath?: RegExp;
  /** Overrides the default cap on query parameters (bulk reads send one `names[]` per stream). */
  maxParams?: number;
  /** Per-parameter value check for parameters that are only partly safe to cache. */
  allowedValue?: (name: string, value: string) => boolean;
  /** The origin picks GeoJSON from `Accept: application/geo+json`. */
  geojsonAccept?: boolean;
  /** Lists are stored only with an ETag by default; set false for origins that send none. */
  requireEtag?: boolean;
  /** Take the fresh lifetime from the origin's `Cache-Control: max-age` when no worker override applies. */
  honourCacheControl?: boolean;
}

/** Stream names are 32 hex characters. */
const STREAM_ID = /^[0-9a-f]{32}$/i;
const PAGING = ['page', 'results'];
const TAGS = (name: string) => /^tags(\[\d*\])?$/.test(name);
const names = (...list: string[]) => {
  const set = new Set([...PAGING, ...list]);
  return (name: string) => set.has(name);
};
const either = (a: (n: string) => boolean, b: (n: string) => boolean) => (n: string) => a(n) || b(n);

export const ROUTES: readonly RouteSpec[] = [
  // Origin mode routes: server-held project token for public map tiles and project lists.
  // The Streamology API denies player tokens on these general v2 routes, so they are origin-mode only.
  {
    id: 'streams.tiles',
    kind: 'tile',
    authMode: 'origin',
    pattern: /^\/api\/v2\/streams\/tiles\/\d+\/\d+\/\d+$/,
    // Explicit allowlist prevents unbounded cache-key fan-out via arbitrary query parameters.
    allowedParams: names('tag', 'format', 'status'),
  },
  {
    id: 'locations.tiles',
    kind: 'tile',
    authMode: 'origin',
    pattern: /^\/api\/v2\/locations\/tiles\/\d+\/\d+\/\d+$/,
    allowedParams: names('tag', 'format'),
  },
  {
    id: 'streams.list',
    kind: 'list',
    authMode: 'origin',
    pattern: /^\/api\/v2\/streams$/,
    geojsonAccept: true,
    // `include` (= syndicated, other projects' streams) and `playlist_eligible` are deliberately absent:
    // the origin serves them uncached, so they are not worth proxying or storing.
    allowedParams: either(
      names(
        'enabled',
        'cdn_enabled',
        'syndication_enabled',
        'frame_analysis_enabled',
        'sort',
        'tag',
        'tag_match',
        'search',
        'location',
        'region',
        'bbox',
        'tile',
      ),
      TAGS,
    ),
  },
  {
    id: 'locations.list',
    kind: 'list',
    authMode: 'origin',
    pattern: /^\/api\/v2\/locations$/,
    allowedParams: names('enabled', 'sort', 'search'),
  },
  {
    id: 'clips.list',
    kind: 'list',
    authMode: 'origin',
    pattern: /^\/api\/v2\/clips$/,
    // `include=media` returns short-lived signed URLs and is uncached at the origin, so only `drafts` is allowed.
    // `playlist_eligible` is absent for the same reason as on streams.
    allowedParams: either(names('stream', 'tag', 'tag_match', 'search', 'sort', 'from', 'to', 'status', 'include'), TAGS),
    allowedValue: (name, value) =>
      name !== 'include' ||
      value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
        .every((v) => v === 'drafts'),
  },
  // Player mode routes: dedicated `/api/v2/player/*` Streamology API endpoints scoped to the caller's player token.
  // The player's own remote configuration; the Streamology API sends `private, max-age=60` and an ETag.
  {
    id: 'player.config',
    kind: 'config',
    authMode: 'player',
    pattern: /^\/api\/v2\/player\/config$/,
    allowedParams: () => false,
    honourCacheControl: true,
  },
  // Minimal paginated stream and location collections scoped to the bound player; JSON only (`page`, `results`).
  {
    id: 'player.streams.list',
    kind: 'list',
    authMode: 'player',
    pattern: /^\/api\/v2\/player\/streams$/,
    allowedParams: names(),
  },
  {
    id: 'player.locations.list',
    kind: 'list',
    authMode: 'player',
    pattern: /^\/api\/v2\/player\/locations$/,
    allowedParams: names(),
  },
  // Live reads for playback. Only meaningful with the player's own token, and never cached (see `live` kind).
  // Order matters: `status` must match before `detail`'s generic stream-id pattern.
  {
    id: 'player.streams.status',
    kind: 'live',
    authMode: 'player',
    pattern: /^\/api\/v2\/player\/streams\/status$/,
    // The Streamology API caps `names[]` at 100; each value must be a stream id so nothing else is forwarded.
    allowedParams: (name) => name === 'names[]',
    allowedValue: (_name, value) => STREAM_ID.test(value),
    maxParams: 100,
  },
  // Cached playback detail per player token. The Streamology API sends `ETag` and `Cache-Control: private, max-age=300`,
  // so viewers sharing a player token hit Worker KV and revalidate via 304 (`no-store` bypasses caching).
  {
    id: 'player.streams.detail',
    kind: 'list',
    authMode: 'player',
    pattern: /^\/api\/v2\/player\/streams\/[^/]+$/,
    validPath: /^\/api\/v2\/player\/streams\/[0-9a-f]{32}$/i,
    allowedParams: () => false,
    honourCacheControl: true,
  },
  {
    id: 'player.streams.dvr',
    kind: 'live',
    authMode: 'player',
    pattern: /^\/api\/v2\/player\/streams\/[^/]+\/dvr$/,
    validPath: /^\/api\/v2\/player\/streams\/[0-9a-f]{32}\/dvr$/i,
    allowedParams: () => false,
  },
  // Per-viewer layouts are stored in the Worker's KV and never forwarded to the origin (see layouts.ts).
  {
    id: 'viewer.layouts',
    kind: 'layouts',
    authMode: 'player',
    pattern: /^\/api\/v2\/viewer-layouts$/,
    allowedParams: () => false,
  },
];

export const ALL_ROUTE_IDS: readonly RouteId[] = ROUTES.map((r) => r.id);

/** Routes served when `ENABLED_ROUTES` is unset: each auth mode enables its own routes only. */
export function defaultEnabledRoutes(mode: AuthMode = 'origin'): ReadonlySet<RouteId> {
  return new Set(ROUTES.filter((r) => r.authMode === mode).map((r) => r.id));
}

export const DEFAULT_ENABLED_ROUTES: ReadonlySet<RouteId> = defaultEnabledRoutes('origin');

/** Parses a comma-separated list; throws on unknown ids so a typo cannot silently widen or narrow the allowlist. */
export function parseEnabledRoutes(value: string | undefined, mode: AuthMode = 'origin'): ReadonlySet<RouteId> {
  if (value === undefined || value.trim() === '') return defaultEnabledRoutes(mode);
  const out = new Set<RouteId>();
  for (const raw of value.split(',')) {
    const id = raw.trim();
    if (!id) continue;
    if (!(ALL_ROUTE_IDS as readonly string[]).includes(id)) throw new Error(`unknown route: ${id}`);
    out.add(id as RouteId);
  }
  return out;
}

export function matchRoute(pathname: string, enabled: ReadonlySet<RouteId>, mode: AuthMode = 'origin'): RouteSpec | null {
  return ROUTES.find((r) => enabled.has(r.id) && r.authMode === mode && r.pattern.test(pathname)) ?? null;
}

const CREDENTIAL_PARAMS = new Set(['token', 'access_token', 'api_key', 'apikey', 'key', 'authorization']);
const MAX_PARAMS = 50;
const MAX_VALUE_LENGTH = 512;

/** True when the query is acceptable for this route. */
export function queryAllowed(spec: RouteSpec, url: URL): boolean {
  if (!spec.allowedParams) return true;
  let count = 0;
  for (const [name, value] of url.searchParams) {
    // Credential-like params are stripped later, never forwarded, so they are not a reason to reject.
    if (CREDENTIAL_PARAMS.has(name.toLowerCase())) continue;
    if (++count > (spec.maxParams ?? MAX_PARAMS) || value.length > MAX_VALUE_LENGTH) return false;
    if (!spec.allowedParams(name)) return false;
    if (spec.allowedValue && !spec.allowedValue(name, value)) return false;
  }
  return true;
}
