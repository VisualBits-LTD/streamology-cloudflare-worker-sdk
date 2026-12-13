/**
 * The explicit route allowlist. A request whose path is not an enabled route here is a 404;
 * nothing is proxied by prefix or pattern outside this table.
 */
export type RouteId = 'streams.tiles' | 'locations.tiles' | 'streams.list' | 'locations.list' | 'clips.list' | 'player';

export type RouteKind = 'tile' | 'list' | 'player';

export interface RouteSpec {
  id: RouteId;
  kind: RouteKind;
  pattern: RegExp;
  /** Query parameters the origin documents for this route. Lists reject everything else. */
  allowedParams?: (name: string) => boolean;
  /** Per-parameter value check for parameters that are only partly safe to cache. */
  allowedValue?: (name: string, value: string) => boolean;
  /** The origin picks GeoJSON from `Accept: application/geo+json`. */
  geojsonAccept?: boolean;
}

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
      names('disabled', 'tag', 'tag_match', 'search', 'location', 'region', 'bbox', 'tile'),
      TAGS,
    ),
  },
  {
    id: 'locations.list',
    kind: 'list',
    pattern: /^\/api\/v2\/locations$/,
    allowedParams: names('disabled', 'search'),
  },
  {
    id: 'clips.list',
    kind: 'list',
    pattern: /^\/api\/v2\/clips$/,
    // `include=media` returns short-lived signed URLs and is uncached at the origin, so only `drafts` is allowed.
    // `playlist_eligible` is absent for the same reason as on streams.
    allowedParams: either(names('stream', 'tag', 'tag_match', 'search', 'from', 'to', 'status', 'include'), TAGS),
    allowedValue: (name, value) =>
      name !== 'include' ||
      value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
        .every((v) => v === 'drafts'),
  },
  // Carries the project's plaintext embed token for privileged callers; see the README before enabling.
  { id: 'player', kind: 'player', pattern: /^\/api\/v2\/player$/, allowedParams: () => false },
];

export const ALL_ROUTE_IDS: readonly RouteId[] = ROUTES.map((r) => r.id);

/** Routes served when `ENABLED_ROUTES` is unset. `player` is opt-in only. */
export const DEFAULT_ENABLED_ROUTES: ReadonlySet<RouteId> = new Set(ALL_ROUTE_IDS.filter((id) => id !== 'player'));

/** Parses a comma-separated list; throws on unknown ids so a typo cannot silently widen or narrow the allowlist. */
export function parseEnabledRoutes(value: string | undefined): ReadonlySet<RouteId> {
  if (value === undefined || value.trim() === '') return DEFAULT_ENABLED_ROUTES;
  const out = new Set<RouteId>();
  for (const raw of value.split(',')) {
    const id = raw.trim();
    if (!id) continue;
    if (!(ALL_ROUTE_IDS as readonly string[]).includes(id)) throw new Error(`unknown route: ${id}`);
    out.add(id as RouteId);
  }
  return out;
}

export function matchRoute(pathname: string, enabled: ReadonlySet<RouteId>): RouteSpec | null {
  return ROUTES.find((r) => enabled.has(r.id) && r.pattern.test(pathname)) ?? null;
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
    if (++count > MAX_PARAMS || value.length > MAX_VALUE_LENGTH) return false;
    if (!spec.allowedParams(name)) return false;
    if (spec.allowedValue && !spec.allowedValue(name, value)) return false;
  }
  return true;
}
