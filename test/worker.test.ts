import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { configFromEnv, type Env } from '../src/index';
import { parseFreshnessHint } from '../src/freshness';

const workerEnv = env as unknown as Env;

afterEach(() => vi.restoreAllMocks());

describe('auth mode configuration', () => {
  it('refuses player mode alongside a server-held token, and unknown modes', async () => {
    for (const AUTH_MODE of ['player', 'bogus']) {
      const res = await worker.fetch(new Request('https://worker.test/api/v2/player-config'), { ...workerEnv, AUTH_MODE });
      expect(res.status).toBe(500);
    }
  });
});

describe('worker entry with a real KV binding', () => {
  it('stores in KV, then serves FRESH without calling the origin; token only in the header', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('{"results":[1]}', {
          headers: { 'Content-Type': 'application/json', ETag: '"kv1"', 'X-Tile-Freshness': 'max-age=3600, stale-if-error=7200' },
        }),
    );
    const url = 'https://worker.test/api/v2/streams/tiles/4/3/3';
    const first = await worker.fetch(new Request(url), workerEnv);
    expect(first.headers.get('X-Tile-Cache')).toBe('MISS');
    const second = await worker.fetch(new Request(url), workerEnv);
    expect(second.headers.get('X-Tile-Cache')).toBe('FRESH');
    expect(await second.text()).toBe('{"results":[1]}');
    expect(spy).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = spy.mock.calls[0]!;
    expect(String(calledUrl)).toBe('https://origin.test/api/v2/streams/tiles/4/3/3?format=json');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer test-token-not-a-real-secret');

    const keys = (await workerEnv.TILE_KV.list()).keys.map((k) => k.name);
    expect(keys).toHaveLength(1);
    expect(keys.join()).not.toContain('test-token-not-a-real-secret');
    const stored = await workerEnv.TILE_KV.get<Record<string, unknown>>(keys[0]!, 'json');
    expect(Object.keys(stored!).sort()).toEqual(['body', 'contentType', 'etag', 'expiresAt', 'fetchedAt', 'staleUntil']);
  });

  it('refuses to run without a token or origin', async () => {
    const res = await worker.fetch(new Request('https://worker.test/api/v2/streams/tiles/4/3/3'), {
      ...workerEnv,
      ORIGIN_TOKEN: '',
    });
    expect(res.status).toBe(500);
  });
});

describe('config and hint parsing', () => {
  it('parses X-Tile-Freshness and ignores junk', () => {
    expect(parseFreshnessHint('max-age=300, stale-if-error=86400')).toEqual({ maxAge: 300, staleIfError: 86400 });
    expect(parseFreshnessHint('max-age=abc, foo=1, stale-if-error=-5')).toEqual({});
    expect(parseFreshnessHint(null)).toEqual({});
  });

  it('reads optional overrides from string vars', () => {
    const c = configFromEnv({ ...workerEnv, FRESH_SECONDS: '60', MAX_ORIGIN_CONCURRENCY: '3' });
    expect(c).toMatchObject({ freshSeconds: 60, maxOriginConcurrency: 3, defaultFreshSeconds: 14400, jitterRatio: 0.15 });
  });
});
