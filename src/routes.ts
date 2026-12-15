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
  | 'streams.status'
  | 'streams.detail'
  | 'streams.dvr'
  | 'viewer.layouts';

/** `live` routes carry live status and signed playback URLs: forwarded per request, never stored or served stale. */
export type RouteKind = 'tile' | 'list' | 'config' | 'live' | 'layouts';

export interface RouteSpec {
  id: RouteId;
  kind: RouteKind;
  pattern: RegExp;
  /** Query parameters the origin documents for this route. Lists reject everything else. */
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
  /** Only served in `player` auth mode (the route is meaningless with a single server-held token). */
  playerModeOnly?: boolean;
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
  { id: 'streams.tiles', kind: 'tile', pattern: /^\/api\/v2\/streams\/tiles\/\d+\/\d+\/\d+$/ },
  { id: 'locations.tiles', kind: 'tile', pattern: /^\/api\/v2\/locations\/tiles\/\d+\/\d+\/\d+$/ },
  {
    id: 'streams.list',
    kind: 'list',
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
    pattern: /^\/api\/v2\/locations$/,
    allowedParams: names('enabled', 'sort', 'search'),
  },
  {
    id: 'clips.list',
    kind: 'list',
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
  // The player's own remote configuration; Console sends `private, max-age=60` and an ETag.
  {
    id: 'player.config',
    kind: 'config',
    pattern: /^\/api\/v2\/player-config$/,
    allowedParams: () => false,
    playerModeOnly: true,
    honourCacheControl: true,
  },
  // Live reads for playback. Only meaningful with the player's own token, and never cached (see `live` kind).
  // Order matters: `status` must match before the generic stream-id pattern.
  {
    id: 'streams.status',
    kind: 'live',
    pattern: /^\/api\/v2\/streams\/status$/,
    // Console caps `names[]` at 100; each value must be a stream id so nothing else is forwarded.
    allowedParams: (name) => name === 'names[]',
    allowedValue: (_name, value) => STREAM_ID.test(value),
    maxParams: 100,
    playerModeOnly: true,
  },
  {
    id: 'streams.detail',
    kind: 'live',
    pattern: /^\/api\/v2\/streams\/[^/]+$/,
    validPath: /^\/api\/v2\/streams\/[0-9a-f]{32}$/i,
    allowedParams: () => false,
    playerModeOnly: true,
  },
  {
    id: 'streams.dvr',
    kind: 'live',
    pattern: /^\/api\/v2\/streams\/[^/]+\/dvr$/,
    validPath: /^\/api\/v2\/streams\/[0-9a-f]{32}\/dvr$/i,
    allowedParams: () => false,
    playerModeOnly: true,
  },
  // Per-viewer layouts are stored in the Worker's KV and never forwarded to the origin (see layouts.ts).
  {
    id: 'viewer.layouts',
    kind: 'layouts',
    pattern: /^\/api\/v2\/viewer-layouts$/,
    allowedParams: () => false,
    playerModeOnly: true,
  },
];

export const ALL_ROUTE_IDS: readonly RouteId[] = ROUTES.map((r) => r.id);

/** Routes served when `ENABLED_ROUTES` is unset: player-only routes are on only in player mode. */
export function defaultEnabledRoutes(mode: AuthMode = 'origin'): ReadonlySet<RouteId> {
  return new Set(ROUTES.filter((r) => mode === 'player' || !r.playerModeOnly).map((r) => r.id));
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
  return ROUTES.find((r) => enabled.has(r.id) && (mode === 'player' || !r.playerModeOnly) && r.pattern.test(pathname)) ?? null;
}

const CREDENTIAL_PARAMS = new Set(['token', 'access_token', 'api_key', 'apikey', 'key', 'authorization']);
const MAX_PARAMS = 50;
const MAX_VALUE_LENGTH = 512;

/** True when the query is acceptable for this route. Tiles keep their open query handling. */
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
