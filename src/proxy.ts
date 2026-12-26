import { buildCacheKey, hashToken, normalizePath, normalizeQuery, resolveFormat, resolveRouteFormat } from './cache-key';
import { jitteredLifetimeMs, parseCacheControlMaxAge, parseFreshnessHint, resolveLifetimes } from './freshness';
import { problem } from './http';
import { LayoutStore, type LayoutKv } from './layouts';
import { defaultEnabledRoutes, matchRoute, queryAllowed, ROUTES, type RouteSpec } from './routes';
import {
  DEFAULT_MAX_NEW_TOKENS_PER_SECOND,
  DEFAULT_MAX_ORIGIN_BODY_BYTES,
  DEFAULT_PLAYER_CONFIG_FRESH_SECONDS,
  type Logger,
  TileConfig,
  TileRecord,
  TileStorage,
} from './types';

export interface ProxyDeps {
  storage: TileStorage;
  config: TileConfig;
  /** Origin mode only: the server-held bearer token. Only ever used in the Authorization header. */
  token?: string;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  log?: Logger;
  /** Player mode: KV for per-viewer layouts. Without it the layouts route is a 404. */
  layoutKv?: LayoutKv;
  /** Overrides the per-isolate cap on tracked backoff keys (default MAX_BACKOFF_ENTRIES). */
  maxBackoffEntries?: number;
}

type Outcome =
  | { type: 'stored'; record: TileRecord; via: '200' | '304' }
  | { type: 'passthrough'; status: number; body: string; headers: Record<string, string> }
  | { type: 'failed'; status: number }
  | { type: 'too_large' }
  | { type: 'capped' };

interface FetchContext {
  key: string;
  url: URL;
  accept: string | null;
  spec: RouteSpec;
  /** Player mode only: forwarded to the origin, never stored, logged or keyed. */
  token?: string;
  tokenHash?: string;
  /** An entry exists in storage (possibly past its stale window); an origin rejection removes it. */
  hadEntry: boolean;
}

type CacheState = 'MISS' | 'FRESH' | 'REVALIDATED' | 'REPLACED' | 'STALE';

const PASSTHROUGH_HEADERS = ['content-type', 'retry-after', 'www-authenticate'];

// A bearer credential: token68 characters plus "|" (Streamology tokens are "<id>|<secret>"), with a sane
// length. Anything else is rejected before any origin call so malformed input cannot reach the origin or the cache.
const TOKEN_PATTERN = /^[A-Za-z0-9\-._~+/|]{16,512}={0,2}$/;
const MAX_KNOWN_TOKENS = 10_000;
export const MAX_BACKOFF_ENTRIES = 10_000;
export const MAX_ORIGIN_BODY_BYTES = DEFAULT_MAX_ORIGIN_BODY_BYTES;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Finds a project UUID in a `/api/v2/player/config` body. The Streamology API returns `data.project_id`, and a few
 * fallback shapes are accepted defensively; only a well-formed UUID is ever returned.
 */
export function extractProjectUuid(body: string): string | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return undefined;
  }
  const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined);
  const root = obj(doc);
  const data = obj(root?.data) ?? root;
  const candidates = [
    data?.project_uuid,
    data?.project_id,
    data?.projectUuid,
    data?.projectId,
    obj(data?.project)?.uuid,
    obj(data?.project)?.id,
    obj(obj(data?.player)?.project)?.uuid,
    obj(data?.player)?.project_id,
  ];
  return candidates.find((c): c is string => typeof c === 'string' && UUID.test(c));
}

function bearerToken(header: string | null): string | undefined {
  const m = /^Bearer ([^\s]+)$/i.exec(header ?? '');
  return m && TOKEN_PATTERN.test(m[1]!) ? m[1] : undefined;
}

/**
 * Stateful per-isolate proxy. Keep one instance per isolate so in-flight
 * coalescing, the concurrency cap and backoff are shared across requests.
 */
export class TileProxy {
  private readonly inflight = new Map<string, Promise<Outcome>>();
  private readonly backoffUntil = new Map<string, number>();
  private activeFetches = 0;
  // Token hashes the origin has accepted in this isolate, and the project each resolved to. Hashes only.
  private readonly knownTokens = new Map<string, string | undefined>();
  private newTokenWindow = { second: 0, count: 0 };
  private readonly layouts?: LayoutStore;

  constructor(private readonly deps: ProxyDeps) {
    if (this.mode === 'origin' && !deps.token) throw new Error('origin auth mode requires a token');
    if (deps.layoutKv) this.layouts = new LayoutStore(deps.layoutKv, () => this.now());
  }

  private get mode() {
    return this.deps.config.authMode ?? 'origin';
  }

  /** Current number of keys tracked in this isolate's origin-backoff map. */
  get backoffSize(): number {
    return this.backoffUntil.size;
  }

  /**
   * Project UUID last seen for a player token via `/api/v2/player/config`, if this isolate has seen it.
   */
  async projectUuidFor(token: string): Promise<string | undefined> {
    return this.knownTokens.get(await hashToken(token));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(event: string, fields?: Record<string, string | number | boolean>): void {
    this.deps.log?.(event, fields);
  }

  async handle(request: Request, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
    const origin = request.headers.get('Origin');
    const allowed = this.deps.config.allowedOrigins ?? [];
    const allowOrigin = origin === null ? undefined : allowed.includes('*') ? '*' : allowed.includes(origin) ? origin : null;
    // A browser Origin that is not on the allowlist is refused outright, so other sites cannot drive traffic.
    if (allowOrigin === null) return this.withCors(problem(403, 'origin_not_allowed'), undefined);
    if (request.method === 'OPTIONS') {
      return this.withCors(new Response(null, { status: 204, headers: { Allow: this.allowedMethods() } }), allowOrigin, true);
    }
    return this.withCors(await this.serve(request, waitUntil), allowOrigin);
  }

  private allowedMethods(): string {
    return this.mode === 'player' ? 'GET, PUT, OPTIONS' : 'GET, OPTIONS';
  }

  /** CORS plus the Vary list that keeps shared caches from mixing origins or tokens. */
  private withCors(res: Response, allowOrigin: string | undefined, preflight = false): Response {
    const headers = new Headers(res.headers);
    const vary = ['Origin', ...(this.mode === 'player' ? ['Authorization', 'Accept'] : [])];
    headers.set('Vary', vary.join(', '));
    if (allowOrigin) {
      headers.set('Access-Control-Allow-Origin', allowOrigin);
      headers.set('Access-Control-Expose-Headers', 'ETag, X-Tile-Freshness, X-Tile-Cache, Retry-After');
      if (preflight) {
        headers.set('Access-Control-Allow-Methods', this.allowedMethods());
        // The viewer headers and Content-Type only matter to the player-mode layouts route.
        headers.set(
          'Access-Control-Allow-Headers',
          this.mode === 'player'
            ? 'Authorization, If-None-Match, Accept, Content-Type, X-Viewer-Id, X-Viewer-User'
            : 'Authorization, If-None-Match, Accept',
        );
        headers.set('Access-Control-Max-Age', '3600');
      }
    }
    return new Response(res.body, { status: res.status, headers });
  }

  private async serve(request: Request, waitUntil?: (p: Promise<unknown>) => void, forcedSpec?: RouteSpec): Promise<Response> {
    const url = new URL(request.url);
    const { config } = this.deps;
    const isLayouts = this.layouts !== undefined && /^\/api\/v2\/viewer-layouts$/.test(normalizePath(url.pathname));
    if (request.method !== 'GET' && !(request.method === 'PUT' && isLayouts)) {
      return problem(405, 'method_not_allowed', { Allow: this.allowedMethods() });
    }
    const spec = forcedSpec ?? matchRoute(normalizePath(url.pathname), config.enabledRoutes ?? defaultEnabledRoutes(this.mode), this.mode);
    if (!spec || (spec.kind === 'layouts' && !this.layouts)) {
      return problem(404, 'not_found');
    }
    let token: string | undefined;
    let tokenHash: string | undefined;
    if (this.mode === 'player') {
      // The player's own token is forwarded to the origin, so it must look like a credential first.
      token = bearerToken(request.headers.get('Authorization'));
      if (!token) return problem(401, 'unauthorized', { 'WWW-Authenticate': 'Bearer' });
      tokenHash = await hashToken(token);
    } else if (config.clientToken && !(await bearerMatches(request.headers.get('Authorization'), config.clientToken))) {
      // Origin mode: the client's Authorization is never forwarded; it is only compared with the optional gate token.
      return problem(401, 'unauthorized', { 'WWW-Authenticate': 'Bearer' });
    }
    if (spec.validPath && !spec.validPath.test(normalizePath(url.pathname))) {
      return problem(400, 'invalid_path_parameter');
    }
    if (!queryAllowed(spec, url)) {
      return problem(400, 'unsupported_query_parameter');
    }
    if (spec.kind === 'layouts') return this.serveLayouts(request, waitUntil);
    if (spec.kind === 'live') return this.serveLive(request, url, spec, token!, tokenHash!);

    const accept = request.headers.get('Accept');
    const key = await buildCacheKey(url, accept, spec, config.cachePrefix, tokenHash);
    const now = this.now();
    const record = await this.deps.storage.get(key);
    const clientEtag = request.headers.get('If-None-Match');
    const ctx: FetchContext = { key, url, accept, spec, token, tokenHash, hadEntry: record !== null };

    if (record && now < record.staleUntil) {
      if (now < record.expiresAt) {
        this.log('tile', { state: 'FRESH' });
        this.noteProject(tokenHash, record);
        return recordResponse(record, 'FRESH', clientEtag);
      }
      // EXPIRED: while backing off, skip the origin entirely and serve stale.
      if (this.isBackedOff(key, now)) {
        this.log('tile', { state: 'STALE', reason: 'backoff' });
        return recordResponse(record, 'STALE', clientEtag);
      }
      const outcome = await this.refresh(ctx, record);
      switch (outcome.type) {
        case 'stored':
          this.noteProject(tokenHash, outcome.record);
          return recordResponse(outcome.record, outcome.via === '304' ? 'REVALIDATED' : 'REPLACED', clientEtag);
        case 'passthrough':
          // Includes 401/403: never serve a stale copy for an auth failure.
          return passthrough(outcome);
        case 'too_large':
          return problem(502, 'origin_response_too_large');
        case 'capped':
        case 'failed':
          return recordResponse(record, 'STALE', clientEtag);
      }
    }

    // MISS, or past staleUntil (treated as a miss). A token never seen before is rate limited so a flood of
    // junk tokens cannot turn into a flood of origin calls.
    if (tokenHash && !this.knownTokens.has(tokenHash) && !this.admitNewToken(now)) {
      this.log('tile', { state: 'NEW_TOKEN_LIMITED' });
      return problem(429, 'too_many_new_tokens', { 'Retry-After': '1' });
    }
    const outcome = await this.refresh(ctx, undefined);
    switch (outcome.type) {
      case 'stored':
        this.noteProject(tokenHash, outcome.record);
        return recordResponse(outcome.record, 'MISS', clientEtag);
      case 'passthrough':
        return passthrough(outcome);
      case 'too_large':
        return problem(502, 'origin_response_too_large');
      case 'capped':
        return problem(503, 'origin_busy', { 'Retry-After': '1' });
      case 'failed':
        return problem(outcome.status === 0 ? 504 : 502, 'origin_unavailable');
    }
  }

  /**
   * Per-viewer layouts. The token is validated by resolving the project through the normal (cached) `/api/v2/player/config`
   * path, so a bad token gets exactly the 401/403 other routes give and the project id never comes from the client.
   * `forcedSpec` makes this work even if `player.config` was removed from ENABLED_ROUTES.
   */
  private async serveLayouts(request: Request, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
    const configSpec = ROUTES.find((r) => r.id === 'player.config')!;
    const configUrl = new URL('/api/v2/player/config', request.url);
    const resolved = await this.serve(
      new Request(configUrl, { headers: { Authorization: request.headers.get('Authorization')! } }),
      undefined,
      configSpec,
    );
    if (resolved.status !== 200) {
      // Auth and origin failures are relayed as they are for any other route; never cache a failure.
      const headers = new Headers(resolved.headers);
      headers.set('Cache-Control', 'private, no-store');
      return new Response(resolved.body, { status: resolved.status, headers });
    }
    const projectUuid = extractProjectUuid(await resolved.text());
    if (!projectUuid) return problem(502, 'project_unresolved', { 'Cache-Control': 'private, no-store' });
    return this.layouts!.handle(request, projectUuid, waitUntil);
  }

  /**
   * Live pass-through (stream detail, DVR, bulk status). These bodies carry live status and short-lived signed
   * playback URLs, so nothing is read from or written to storage, nothing is coalesced across callers and no stale
   * copy is ever served: an origin failure is an error, not a cached answer. The player's own token is forwarded
   * (player mode only), so the origin stays the authority on what that token may see. The browser's
   * `If-None-Match` goes to the origin and the origin's `ETag` / `304` come straight back, which keeps the
   * player's own revalidation working without the Worker holding any copy.
   */
  private async serveLive(request: Request, url: URL, spec: RouteSpec, token: string, tokenHash: string): Promise<Response> {
    const { config } = this.deps;
    // Same junk-token guard as cached routes: an unseen token may only cost the origin a call within the cap.
    if (!this.knownTokens.has(tokenHash) && !this.admitNewToken(this.now())) {
      this.log('live', { state: 'NEW_TOKEN_LIMITED' });
      return problem(429, 'too_many_new_tokens', { 'Retry-After': '1' });
    }
    if (this.activeFetches >= config.maxOriginConcurrency) {
      this.log('live', { state: 'CAPPED' });
      return problem(503, 'origin_busy', { 'Retry-After': '1' });
    }

    const target = new URL(normalizePath(url.pathname), ensureSlashless(config.originBaseUrl));
    target.search = normalizeQuery(url);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const clientEtag = request.headers.get('If-None-Match');
    // Header-safe and bounded; an odd value is simply not forwarded and the caller gets a full response.
    if (clientEtag && clientEtag.length <= 1024 && /^[\x20-\x7e]+$/.test(clientEtag)) headers['If-None-Match'] = clientEtag;

    let response: Response | undefined;
    let body = '';
    let tooLarge = false;
    const maxBytes = config.maxOriginBodyBytes ?? MAX_ORIGIN_BODY_BYTES;
    this.activeFetches++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.originTimeoutMs);
    try {
      response = await (this.deps.fetch ?? fetch)(target.toString(), { method: 'GET', headers, signal: controller.signal });
      if (response.status !== 304) {
        const read = await readResponseBodyCapped(response, maxBytes);
        if (read.ok) body = read.body;
        else tooLarge = true;
      }
    } catch {
      response = undefined;
    } finally {
      clearTimeout(timer);
      this.activeFetches--;
    }

    const noStore = { 'Cache-Control': 'private, no-store', 'X-Tile-Cache': 'BYPASS' };
    if (tooLarge) {
      this.log('live', { state: 'ORIGIN_TOO_LARGE' });
      return problem(502, 'origin_response_too_large', noStore);
    }
    const status = response?.status ?? 0;
    if (response && (status === 200 || status === 304)) {
      this.markKnown(tokenHash);
      const out: Record<string, string> = { ...noStore };
      const etag = response.headers.get('ETag');
      if (etag) out.ETag = etag;
      if (status === 304) return new Response(null, { status, headers: out });
      out['Content-Type'] = response.headers.get('Content-Type') ?? 'application/json';
      return new Response(body, { status, headers: out });
    }
    // Anything that is not a success or a client error (including unexpected 2xx/3xx) is not relayable.
    if (status === 0 || status >= 500 || status < 400) {
      this.log('live', { state: 'ORIGIN_ERROR', status });
      return problem(status === 0 ? 504 : 502, 'origin_unavailable', noStore);
    }
    // 4xx (401/403/404/429...): relayed, never stored. A rejected token is forgotten so it is rate limited again.
    this.log('live', { state: 'ORIGIN_REJECTED', status });
    if (status === 401 || status === 403) this.knownTokens.delete(tokenHash);
    const rejected = toPassthrough(response!, body, true);
    return new Response(rejected.body, { status: rejected.status, headers: { ...rejected.headers, ...noStore } });
  }

  /** Admits at most `maxNewTokensPerSecond` previously unseen tokens per wall-clock second in this isolate. */
  private admitNewToken(now: number): boolean {
    const second = Math.floor(now / 1000);
    if (this.newTokenWindow.second !== second) this.newTokenWindow = { second, count: 0 };
    const cap = this.deps.config.maxNewTokensPerSecond ?? DEFAULT_MAX_NEW_TOKENS_PER_SECOND;
    return ++this.newTokenWindow.count <= cap;
  }

  private markKnown(tokenHash: string | undefined, record?: TileRecord): void {
    if (!tokenHash) return;
    const project = record?.projectUuid ?? this.knownTokens.get(tokenHash);
    this.knownTokens.delete(tokenHash);
    this.knownTokens.set(tokenHash, project);
    if (this.knownTokens.size > MAX_KNOWN_TOKENS) this.knownTokens.delete(this.knownTokens.keys().next().value!);
  }

  private noteProject(tokenHash: string | undefined, record: TileRecord): void {
    if (tokenHash && record.projectUuid) this.markKnown(tokenHash, record);
  }

  /** Coalesces concurrent refreshes of the same key (which includes the token hash) within this isolate. */
  private refresh(ctx: FetchContext, existing?: TileRecord): Promise<Outcome> {
    const pending = this.inflight.get(ctx.key);
    if (pending) return pending;
    const run = this.fetchAndPersist(ctx, existing).finally(() => this.inflight.delete(ctx.key));
    this.inflight.set(ctx.key, run);
    return run;
  }

  private async fetchAndPersist(ctx: FetchContext, existing?: TileRecord): Promise<Outcome> {
    const { key, spec, tokenHash } = ctx;
    const { config } = this.deps;
    if (this.activeFetches >= config.maxOriginConcurrency) {
      this.log('tile', { state: 'CAPPED' });
      return { type: 'capped' };
    }

    this.activeFetches++;
    let response: Response | undefined;
    let body = '';
    let tooLarge = false;
    const maxBytes = config.maxOriginBodyBytes ?? MAX_ORIGIN_BODY_BYTES;
    try {
      response = await this.fetchOrigin(ctx, existing?.etag);
      // Read the body inside the guarded block so a mid-stream failure is a failure, not a throw.
      if (response.status !== 304) {
        const read = await readResponseBodyCapped(response, maxBytes);
        if (read.ok) body = read.body;
        else tooLarge = true;
      }
    } catch {
      response = undefined;
    } finally {
      this.activeFetches--;
    }

    if (tooLarge) {
      this.log('tile', { state: 'ORIGIN_TOO_LARGE' });
      return { type: 'too_large' };
    }

    const now = this.now();
    const status = response?.status ?? 0;

    if (response && status === 200) {
      const etag = response.headers.get('ETag');
      // Lists must be revalidatable and not marked uncacheable by the origin (e.g. responses carrying
      // signed URLs or served after a cache-backend failure). Those are relayed once and never stored.
      if (spec.kind !== 'tile' && (/\bno-store\b/i.test(response.headers.get('Cache-Control') ?? '') || (spec.kind === 'list' && spec.requireEtag !== false && !etag))) {
        this.log('tile', { state: 'UNCACHEABLE' });
        this.backoffUntil.delete(key);
        const out = toPassthrough(response, body);
        out.headers['Cache-Control'] = 'private, no-store';
        return out;
      }
      const record = this.buildRecord(response, body, etag ?? '', now, spec);
      // Only a 200 from the origin is ever stored, so junk or revoked tokens never create entries.
      await this.persist(key, record, etag === null && spec.requireEtag !== false);
      this.markKnown(tokenHash, record);
      this.backoffUntil.delete(key);
      return { type: 'stored', record, via: '200' };
    }

    if (response && status === 304 && existing) {
      const record = this.timed(existing, response, now, spec);
      await this.persist(key, record, false);
      this.markKnown(tokenHash, record);
      this.backoffUntil.delete(key);
      return { type: 'stored', record, via: '304' };
    }

    // Transient failures: timeout/network (0), 429, 5xx. Back off this key.
    if (status === 0 || status === 429 || status >= 500 || status === 304) {
      this.recordBackoff(key, now);
      this.log('tile', { state: 'ORIGIN_ERROR', status });
      // 429 with nothing to fall back on is surfaced as-is so clients can honour Retry-After.
      if (status === 429 && !existing && response) return toPassthrough(response, body);
      return { type: 'failed', status };
    }

    // Other 4xx (401/403/404/422...): pass through, never store, never serve stale, and drop any entry that
    // this token+key held (a revoked token must not keep being served once the origin has said so).
    this.log('tile', { state: 'ORIGIN_REJECTED', status });
    if (tokenHash && (status === 401 || status === 403)) this.knownTokens.delete(tokenHash);
    if (existing || ctx.hadEntry) await this.drop(key);
    // In player mode the origin's body is replaced, so nothing the origin echoes can reach another party.
    return toPassthrough(response!, body, this.mode === 'player');
  }

  private async fetchOrigin(ctx: FetchContext, etag?: string): Promise<Response> {
    const { url, accept, spec } = ctx;
    const { config } = this.deps;
    // Player mode forwards the caller's own token; origin mode uses the server-held one.
    const token = this.mode === 'player' ? ctx.token : this.deps.token;
    const target = new URL(normalizePath(url.pathname), ensureSlashless(config.originBaseUrl));
    const query = normalizeQuery(url);
    target.search = query;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (spec.kind === 'tile') {
      // The resolved format is always sent explicitly so the origin's representation matches the cache key.
      target.searchParams.set('format', resolveFormat(url, accept));
      headers.Accept = accept ?? 'application/json';
    } else {
      // List endpoints have no `format` parameter; negotiation is by Accept only. Send a normalized value
      // (never the raw client header) so the response always matches the key.
      headers.Accept = resolveRouteFormat(spec, url, accept) === 'geojson' ? 'application/geo+json' : 'application/json';
    }
    if (etag) headers['If-None-Match'] = etag;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.originTimeoutMs);
    try {
      return await (this.deps.fetch ?? fetch)(target.toString(), { method: 'GET', headers, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private buildRecord(response: Response, body: string, etag: string, now: number, spec: RouteSpec): TileRecord {
    return this.timed(
      {
        body,
        etag,
        contentType: response.headers.get('Content-Type') ?? 'application/json',
        fetchedAt: now,
        projectUuid: spec.kind === 'config' ? extractProjectUuid(body) : undefined,
      },
      response,
      now,
      spec,
    );
  }

  /** Applies the route's lifetimes. Player config gets a short lifetime and is never served stale. */
  private timed(
    base: Pick<TileRecord, 'body' | 'etag' | 'contentType'> & Partial<TileRecord>,
    response: Response,
    now: number,
    spec: RouteSpec,
  ): TileRecord {
    const { config } = this.deps;
    const hint = parseFreshnessHint(response.headers.get('X-Tile-Freshness'));
    if (spec.honourCacheControl && hint.maxAge === undefined) {
      hint.maxAge = parseCacheControlMaxAge(response.headers.get('Cache-Control'));
    }
    if (spec.kind === 'config') {
      const fresh = config.playerConfigFreshSeconds ?? hint.maxAge ?? DEFAULT_PLAYER_CONFIG_FRESH_SECONDS;
      const record = this.withTimes(base, fresh, 0, now);
      return { ...record, staleUntil: record.expiresAt, ...(base.projectUuid ? { projectUuid: base.projectUuid } : {}) };
    }
    const { freshSeconds, staleIfErrorSeconds } = resolveLifetimes(hint, config, spec.kind === 'list' ? 'list' : 'tile');
    return this.withTimes(base, freshSeconds, staleIfErrorSeconds, now);
  }

  private withTimes(
    base: Pick<TileRecord, 'body' | 'etag' | 'contentType'> & Partial<TileRecord>,
    freshSeconds: number,
    staleIfErrorSeconds: number,
    now: number,
  ): TileRecord {
    const { config } = this.deps;
    const random = this.deps.random ?? Math.random;
    const expiresAt = now + jitteredLifetimeMs(freshSeconds, config.jitterRatio, random);
    // staleUntil never precedes expiresAt, even with stale-if-error=0 and positive jitter.
    const staleUntil = Math.max(expiresAt, now + freshSeconds * 1000 + staleIfErrorSeconds * 1000);
    return {
      body: base.body,
      etag: base.etag,
      contentType: base.contentType,
      fetchedAt: now,
      expiresAt,
      staleUntil,
      ...(base.projectUuid ? { projectUuid: base.projectUuid } : {}),
    };
  }

  private isBackedOff(key: string, now: number): boolean {
    const until = this.backoffUntil.get(key);
    if (until === undefined) return false;
    if (until <= now) {
      this.backoffUntil.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Records a backoff deadline for `key` while keeping `backoffUntil` bounded in memory.
   * Expired entries are pruned first; if the map is still at its hard cap, the oldest active entry is evicted.
   */
  private recordBackoff(key: string, now: number): void {
    const backoffMs = this.deps.config.backoffSeconds * 1000;
    this.backoffUntil.delete(key);
    // Entries share a uniform backoff duration and are refreshed on write, so expired entries sit at the front.
    for (const [k, exp] of this.backoffUntil) {
      if (exp <= now) this.backoffUntil.delete(k);
      else break;
    }
    if (backoffMs <= 0) return;
    const max = this.deps.maxBackoffEntries ?? MAX_BACKOFF_ENTRIES;
    if (max <= 0) return;
    while (this.backoffUntil.size >= max) {
      const oldest = this.backoffUntil.keys().next().value;
      if (oldest === undefined) break;
      this.backoffUntil.delete(oldest);
    }
    this.backoffUntil.set(key, now + backoffMs);
  }

  private async drop(key: string): Promise<void> {
    try {
      await this.deps.storage.delete?.(key);
    } catch {
      this.log('tile', { warning: 'storage_delete_failed' });
    }
  }

  private async persist(key: string, record: TileRecord, missingEtag: boolean): Promise<void> {
    if (missingEtag) this.log('tile', { warning: 'origin_response_without_etag' });
    try {
      await this.deps.storage.put(key, record, (record.staleUntil - this.now()) / 1000);
    } catch {
      // A failed write must not fail the request; the next request will refetch.
      this.log('tile', { warning: 'storage_write_failed' });
    }
  }
}

/**
 * Reads an origin response body as UTF-8 text up to `maxBytes`. Checks `Content-Length` upfront and bounds
 * streaming chunks so an oversized or misbehaving origin cannot exhaust isolate memory. Cancels the stream
 * immediately if the limit is exceeded.
 */
async function readResponseBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; body: string } | { ok: false; reason: 'too_large' }> {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'too_large' };
    }
  }
  if (!response.body) return { ok: true, body: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    return { ok: true, body };
  } finally {
    reader.releaseLock();
  }
}

/** Constant-time comparison of a bearer credential (digests are compared so lengths do not leak). */
async function bearerMatches(header: string | null, expected: string): Promise<boolean> {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(m[1]!.trim())),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

function ensureSlashless(base: string): string {
  return base.replace(/\/+$/, '') + '/';
}

function toPassthrough(response: Response, body: string, sanitize = false): Extract<Outcome, { type: 'passthrough' }> {
  const headers: Record<string, string> = {};
  for (const name of PASSTHROUGH_HEADERS) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  if (sanitize) {
    headers['content-type'] = 'application/problem+json';
    body = JSON.stringify({ type: 'about:blank', status: response.status, code: 'origin_rejected' });
  }
  return { type: 'passthrough', status: response.status, body, headers };
}

function passthrough(o: Extract<Outcome, { type: 'passthrough' }>): Response {
  return new Response(o.body, { status: o.status, headers: { ...o.headers, 'X-Tile-Cache': 'BYPASS' } });
}

function recordResponse(record: TileRecord, state: CacheState, clientEtag: string | null): Response {
  const headers: Record<string, string> = {
    'Content-Type': record.contentType,
    'X-Tile-Cache': state,
    // The consumer's own clients should revalidate with this Worker, not hold tiles privately for long.
    'Cache-Control': 'private, no-cache',
  };
  if (record.etag) headers.ETag = record.etag;
  if (record.etag && clientEtag && clientEtag.split(',').some((t) => t.trim().replace(/^W\//, '') === record.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(record.body, { status: 200, headers });
}
