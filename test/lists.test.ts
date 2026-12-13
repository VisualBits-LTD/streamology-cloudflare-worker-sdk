import { describe, expect, it } from 'vitest';
import { buildCacheKey } from '../src/cache-key';
import { matchRoute, parseEnabledRoutes, ROUTES } from '../src/routes';
import { setup, TOKEN } from './helpers';

const W = 'https://worker.test';
const LIST_BODY = '{"data":[{"id":1}],"meta":{"current_page":1,"per_page":50,"total":1,"last_page":1}}';

// Mirrors the origin's list headers: strong ETag, private/no-cache, no freshness hint.
const listResponse = (body = LIST_BODY, etag = '"L1"', extra: Record<string, string> = {}) =>
  new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json', ETag: etag, 'Cache-Control': 'private, no-cache', Vary: 'Authorization, Accept', ...extra },
  });

describe.each(['streams', 'locations', 'clips'])('GET /api/v2/%s', (name) => {
  const url = `${W}/api/v2/${name}?results=10&page=2`;

  it('MISS then FRESH using the 4h default (no X-Tile-Freshness from the origin)', async () => {
    const t = setup(() => listResponse());
    const first = await t.get(url);
    expect(first.headers.get('X-Tile-Cache')).toBe('MISS');
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    const call = t.origin.calls[0]!;
    expect(call.url).toBe(`https://origin.example.com/api/v2/${name}?page=2&results=10`);
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(call.headers.Accept).toBe('application/json');
    t.clock.t += 14_399_000;
    expect((await t.get(url)).headers.get('X-Tile-Cache')).toBe('FRESH');
    expect(t.origin.calls).toHaveLength(1);
    expect([...t.storage.map.keys()].join()).not.toContain(TOKEN);
  });

  it('revalidates with If-None-Match after expiry, then serves stale on origin error', async () => {
    let n = 0;
    const t = setup((c) => {
      n++;
      if (n === 1) return listResponse();
      if (n === 2) return new Response(null, { status: 304, headers: { ETag: c.headers['If-None-Match']! } });
      return new Response('boom', { status: 503 });
    });
    await t.get(url);
    t.clock.t += 15_000_000;
    const res = await t.get(url);
    expect(res.headers.get('X-Tile-Cache')).toBe('REVALIDATED');
    expect(t.origin.calls[1]!.headers['If-None-Match']).toBe('"L1"');
    t.clock.t += 15_000_000;
    const stale = await t.get(url);
    expect(stale.headers.get('X-Tile-Cache')).toBe('STALE');
    expect(await stale.text()).toBe(LIST_BODY);
  });

  it('passes 401/403 through and never serves stale for them', async () => {
    let n = 0;
    const t = setup(() => (++n === 1 ? listResponse() : new Response('{"status":403}', { status: 403 })));
    await t.get(url);
    t.clock.t += 15_000_000;
    const res = await t.get(url);
    expect(res.status).toBe(403);
    expect(res.headers.get('X-Tile-Cache')).toBe('BYPASS');
  });

  it('LIST_FRESH_SECONDS overrides the default', async () => {
    const t = setup(() => listResponse(), { config: { listFreshSeconds: 60 } });
    await t.get(url);
    t.clock.t += 61_000;
    await t.get(url);
    expect(t.origin.calls).toHaveLength(2);
  });

  it('answers a matching If-None-Match with 304 and does not forward Link headers', async () => {
    const t = setup(() => listResponse(LIST_BODY, '"L1"', { Link: '<https://origin.example.com/api/v2/x?page=2>; rel="next"' }));
    const res = await t.get(url, { 'If-None-Match': '"L1"' });
    expect(res.status).toBe(304);
    expect(res.headers.get('Link')).toBeNull();
  });

  it('shares one entry across query order and credential params; separates different filters', async () => {
    const t = setup(() => listResponse());
    await t.get(`${W}/api/v2/${name}?page=1&results=5`);
    await t.get(`${W}/api/v2/${name}/?results=5&page=1&token=abc`);
    expect(t.origin.calls).toHaveLength(1);
    await t.get(`${W}/api/v2/${name}?page=2&results=5`);
    expect(t.origin.calls).toHaveLength(2);
  });

  it('does not store a 200 that is no-store or has no ETag', async () => {
    const t = setup(() => new Response(LIST_BODY, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } }));
    const res = await t.get(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(t.storage.map.size).toBe(0);
  });

  it('rejects unknown query parameters before any origin call', async () => {
    const t = setup(() => listResponse());
    const res = await t.get(`${W}/api/v2/${name}?format=geojson&x=1`);
    expect(res.status).toBe(400);
    expect(t.origin.calls).toHaveLength(0);
  });
});

describe('route-specific behaviour', () => {
  it('rejects parameters the origin serves uncached (syndicated, playlist_eligible, media)', async () => {
    const t = setup(() => listResponse());
    for (const u of [
      '/api/v2/streams?include=syndicated',
      '/api/v2/streams?playlist_eligible=true',
      '/api/v2/clips?include=media',
      '/api/v2/clips?include=drafts,media',
    ]) {
      expect((await t.get(W + u)).status).toBe(400);
    }
    expect((await t.get(`${W}/api/v2/clips?include=drafts&tags[]=a&tags[]=b`)).status).toBe(200);
  });

  it('keys streams by GeoJSON Accept and sends a normalized Accept to the origin', async () => {
    const t = setup(() => listResponse());
    await t.get(`${W}/api/v2/streams`, { Accept: 'text/html, application/geo+json;q=0.9' });
    await t.get(`${W}/api/v2/streams`, { Accept: '*/*' });
    expect(t.origin.calls.map((c) => c.headers.Accept)).toEqual(['application/geo+json', 'application/json']);
    // Locations and clips ignore Accept for the key.
    await t.get(`${W}/api/v2/locations`, { Accept: 'application/geo+json' });
    await t.get(`${W}/api/v2/locations`);
    expect(t.origin.calls).toHaveLength(3);
  });

  it('enforces the allowlist: other paths 404, disabled routes 404', async () => {
    const t = setup(() => listResponse(), { config: { enabledRoutes: parseEnabledRoutes('streams.list') } });
    for (const u of ['/api/v2/streams/12', '/api/v2/clips', '/api/v2/locations', '/api/v2/streams/tiles/1/1/1', '/api/v2/player', '/api/v1/streams']) {
      expect((await t.get(W + u)).status).toBe(404);
    }
    expect((await t.get(`${W}/api/v2/streams`)).status).toBe(200);
    expect(t.origin.calls).toHaveLength(1);
  });

  it('parses ENABLED_ROUTES strictly and keeps player opt-in', () => {
    expect(matchRoute('/api/v2/player', parseEnabledRoutes(undefined))).toBeNull();
    expect(matchRoute('/api/v2/player', parseEnabledRoutes('player'))?.id).toBe('player');
    expect(() => parseEnabledRoutes('streams.lst')).toThrow();
    expect(ROUTES.length).toBe(6);
  });

  it('prefix separates keys and the token never appears in one', async () => {
    const a = await buildCacheKey(new URL(`${W}/api/v2/clips?b=1&a=2`), null, matchRoute('/api/v2/clips', parseEnabledRoutes(undefined))!, 'proj-a');
    expect(a).toBe('proj-a:list:v1:json:/api/v2/clips?a=2&b=1');
  });
});

describe('client gate', () => {
  it('requires the client token when configured and never forwards it', async () => {
    const t = setup(() => listResponse(), { config: { clientToken: 'client-secret' } });
    expect((await t.get(`${W}/api/v2/locations`)).status).toBe(401);
    expect((await t.get(`${W}/api/v2/locations`, { Authorization: 'Bearer nope' })).status).toBe(401);
    expect(t.origin.calls).toHaveLength(0);
    expect((await t.get(`${W}/api/v2/locations`, { Authorization: 'Bearer client-secret' })).status).toBe(200);
    expect(t.origin.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('without a gate, a client Authorization header is ignored (cannot select another project)', async () => {
    const t = setup(() => listResponse());
    await t.get(`${W}/api/v2/locations`, { Authorization: 'Bearer someone-elses-token' });
    expect(t.origin.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe('player (opt-in)', () => {
  const cfg = { enabledRoutes: parseEnabledRoutes('player'), clientToken: 'client-secret' };
  const auth = { Authorization: 'Bearer client-secret' };
  const player = () => new Response('{"data":{"token":"x"}}', { headers: { 'Content-Type': 'application/json' } });

  it('refuses to serve without a client token', async () => {
    const t = setup(player, { config: { enabledRoutes: parseEnabledRoutes('player') } });
    expect((await t.get(`${W}/api/v2/player`)).status).toBe(403);
    expect(t.origin.calls).toHaveLength(0);
  });

  it('caches briefly (60s) and never serves stale', async () => {
    let n = 0;
    const t = setup(() => (++n === 1 ? player() : new Response('x', { status: 503 })), { config: cfg });
    expect((await t.get(`${W}/api/v2/player`, auth)).headers.get('X-Tile-Cache')).toBe('MISS');
    t.clock.t += 30_000;
    expect((await t.get(`${W}/api/v2/player`, auth)).headers.get('X-Tile-Cache')).toBe('FRESH');
    t.clock.t += 31_000;
    expect((await t.get(`${W}/api/v2/player`, auth)).status).toBe(502);
  });

  it('does not store no-store responses and rejects query parameters', async () => {
    const t = setup(() => new Response('{}', { headers: { 'Cache-Control': 'no-store' } }), { config: cfg });
    await t.get(`${W}/api/v2/player`, auth);
    expect(t.storage.map.size).toBe(0);
    expect((await t.get(`${W}/api/v2/player?x=1`, auth)).status).toBe(400);
  });
});
