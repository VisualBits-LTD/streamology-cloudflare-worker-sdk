import { buildCacheKey, normalizePath, normalizeQuery, resolveFormat, TILE_PATH } from './cache-key';
import { jitteredLifetimeMs, parseFreshnessHint, resolveLifetimes } from './freshness';
import type { Logger, TileConfig, TileRecord, TileStorage } from './types';

export interface ProxyDeps {
  storage: TileStorage;
  config: TileConfig;
  /** Secret bearer token for the origin. Only ever used in the Authorization header. */
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  log?: Logger;
}

type Outcome =
  | { type: 'stored'; record: TileRecord; via: '200' | '304' }
  | { type: 'passthrough'; status: number; body: string; headers: Record<string, string> }
  | { type: 'failed'; status: number }
  | { type: 'capped' };

type CacheState = 'MISS' | 'FRESH' | 'REVALIDATED' | 'REPLACED' | 'STALE';

const PASSTHROUGH_HEADERS = ['content-type', 'retry-after', 'www-authenticate'];

/**
 * Stateful per-isolate proxy. Keep one instance per isolate so in-flight
 * coalescing, the concurrency cap and backoff are shared across requests.
 */
export class TileProxy {
  private readonly inflight = new Map<string, Promise<Outcome>>();
  private readonly backoffUntil = new Map<string, number>();
  private activeFetches = 0;

  constructor(private readonly deps: ProxyDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(event: string, fields?: Record<string, string | number | boolean>): void {
    this.deps.log?.(event, fields);
  }

  async handle(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return problem(405, 'method_not_allowed', { Allow: 'GET' });
    }
    const url = new URL(request.url);
    if (!TILE_PATH.test(normalizePath(url.pathname))) {
      return problem(404, 'not_found');
    }

    const accept = request.headers.get('Accept');
    const key = await buildCacheKey(url, accept);
    const now = this.now();
    const record = await this.deps.storage.get(key);
    const clientEtag = request.headers.get('If-None-Match');

    if (record && now < record.staleUntil) {
      if (now < record.expiresAt) {
        this.log('tile', { state: 'FRESH' });
        return recordResponse(record, 'FRESH', clientEtag);
      }
      // EXPIRED: while backing off, skip the origin entirely and serve stale.
      if ((this.backoffUntil.get(key) ?? 0) > now) {
        this.log('tile', { state: 'STALE', reason: 'backoff' });
        return recordResponse(record, 'STALE', clientEtag);
      }
      const outcome = await this.refresh(key, url, accept, record);
      switch (outcome.type) {
        case 'stored':
          return recordResponse(outcome.record, outcome.via === '304' ? 'REVALIDATED' : 'REPLACED', clientEtag);
        case 'passthrough':
          // Includes 401/403: never serve a stale copy for an auth failure.
          return passthrough(outcome);
        case 'capped':
        case 'failed':
          return recordResponse(record, 'STALE', clientEtag);
      }
    }

    // MISS, or past staleUntil (treated as a miss).
    const outcome = await this.refresh(key, url, accept, undefined);
    switch (outcome.type) {
      case 'stored':
        return recordResponse(outcome.record, 'MISS', clientEtag);
      case 'passthrough':
        return passthrough(outcome);
      case 'capped':
        return problem(503, 'origin_busy', { 'Retry-After': '1' });
      case 'failed':
        return problem(outcome.status === 0 ? 504 : 502, 'origin_unavailable');
    }
  }

  /** Coalesces concurrent refreshes of the same key within this isolate. */
  private refresh(key: string, url: URL, accept: string | null, existing?: TileRecord): Promise<Outcome> {
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const run = this.fetchAndPersist(key, url, accept, existing).finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }

  private async fetchAndPersist(
    key: string,
    url: URL,
    accept: string | null,
    existing?: TileRecord,
  ): Promise<Outcome> {
    const { config } = this.deps;
    if (this.activeFetches >= config.maxOriginConcurrency) {
      this.log('tile', { state: 'CAPPED' });
      return { type: 'capped' };
    }

    this.activeFetches++;
    let response: Response | undefined;
    let body = '';
    try {
      response = await this.fetchOrigin(url, accept, existing?.etag);
      // Read the body inside the guarded block so a mid-stream failure is a failure, not a throw.
      if (response.status !== 304) body = await response.text();
    } catch {
      response = undefined;
    } finally {
      this.activeFetches--;
    }

    const now = this.now();
    const status = response?.status ?? 0;

    if (response && status === 200) {
      const etag = response.headers.get('ETag');
      const record = this.buildRecord(response, body, etag ?? '', now);
      await this.persist(key, record, etag === null);
      this.backoffUntil.delete(key);
      return { type: 'stored', record, via: '200' };
    }

    if (response && status === 304 && existing) {
      const { freshSeconds, staleIfErrorSeconds } = resolveLifetimes(
        parseFreshnessHint(response.headers.get('X-Tile-Freshness')),
        config,
      );
      const record = this.withTimes(existing, freshSeconds, staleIfErrorSeconds, now);
      await this.persist(key, record, false);
      this.backoffUntil.delete(key);
      return { type: 'stored', record, via: '304' };
    }

    // Transient failures: timeout/network (0), 429, 5xx. Back off this key.
    if (status === 0 || status === 429 || status >= 500 || status === 304) {
      this.backoffUntil.set(key, now + config.backoffSeconds * 1000);
      this.log('tile', { state: 'ORIGIN_ERROR', status });
      // 429 with nothing to fall back on is surfaced as-is so clients can honour Retry-After.
      if (status === 429 && !existing && response) return toPassthrough(response, body);
      return { type: 'failed', status };
    }

    // Other 4xx (401/403/404/422...): pass through, never store, never serve stale.
    this.log('tile', { state: 'ORIGIN_REJECTED', status });
    return toPassthrough(response!, body);
  }

  private async fetchOrigin(url: URL, accept: string | null, etag?: string): Promise<Response> {
    const { config, token } = this.deps;
    const target = new URL(normalizePath(url.pathname), ensureSlashless(config.originBaseUrl));
    const query = normalizeQuery(url);
    target.search = query;
    // The resolved format is always sent explicitly so the origin's representation matches the cache key.
    target.searchParams.set('format', resolveFormat(url, accept));

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: accept ?? 'application/json',
    };
    if (etag) headers['If-None-Match'] = etag;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.originTimeoutMs);
    try {
      return await (this.deps.fetch ?? fetch)(target.toString(), { method: 'GET', headers, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private buildRecord(response: Response, body: string, etag: string, now: number): TileRecord {
    const { freshSeconds, staleIfErrorSeconds } = resolveLifetimes(
      parseFreshnessHint(response.headers.get('X-Tile-Freshness')),
      this.deps.config,
    );
    return this.withTimes(
      { body, etag, contentType: response.headers.get('Content-Type') ?? 'application/json', fetchedAt: now },
      freshSeconds,
      staleIfErrorSeconds,
      now,
    );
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
    return { body: base.body, etag: base.etag, contentType: base.contentType, fetchedAt: now, expiresAt, staleUntil };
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

function ensureSlashless(base: string): string {
  return base.replace(/\/+$/, '') + '/';
}

function toPassthrough(response: Response, body: string): Outcome {
  const headers: Record<string, string> = {};
  for (const name of PASSTHROUGH_HEADERS) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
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

function problem(status: number, code: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type: 'about:blank', status, code }), {
    status,
    headers: { 'Content-Type': 'application/problem+json', ...extra },
  });
}
