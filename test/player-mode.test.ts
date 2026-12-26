import { describe, expect, it } from 'vitest';
import { buildCacheKey, hashToken } from '../src/cache-key';
import { extractProjectUuid } from '../src/proxy';
import { parseEnabledRoutes } from '../src/routes';
import { setup } from './helpers';

const W = 'https://worker.test';
const TOKEN_A = 'player-token-AAAAAAAAAAAAAAAA';
const TOKEN_B = 'player-token-BBBBBBBBBBBBBBBB';
const PROJECT = '0b9f3c1e-7a52-4d0e-8f6b-3c2a1d4e5f60';
const bearer = (t: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${t}`, ...extra });
const CFG = `${W}/api/v2/player/config`;
const LIST = `${W}/api/v2/player/locations`;
const STREAMS_LIST = `${W}/api/v2/player/streams`;

const cfg = (extra = {}) => ({ authMode: 'player' as const, enabledRoutes: parseEnabledRoutes(undefined, 'player'), ...extra });

// Origin that answers per token, like the Streamology API: the body names the caller.
const perToken = (call: { headers: Record<string, string> }) => {
  const token = call.headers.Authorization!.replace('Bearer ', '');
  if (token !== TOKEN_A && token !== TOKEN_B) return new Response('{"echo":"nope"}', { status: 401 });
  return new Response(JSON.stringify({ data: { owner: token === TOKEN_A ? 'A' : 'B', project_id: PROJECT } }), {
    headers: { 'Content-Type': 'application/json', ETag: `"e-${token.slice(13, 14)}"`, 'Cache-Control': 'private, max-age=60' },
  });
};

describe('player mode: token handling', () => {
  it('rejects missing or malformed tokens with 401 before any origin call', async () => {
    const t = setup(perToken, { config: cfg() });
    for (const h of [{} as Record<string, string>, { Authorization: 'Basic abc' }, { Authorization: 'Bearer short' }, { Authorization: 'Bearer a b c' }, { Authorization: `Bearer ${'x'.repeat(600)}` }]) {
      expect((await t.get(LIST, h)).status).toBe(401);
    }
    expect(t.origin.calls).toHaveLength(0);
  });

  it('accepts the "<id>|<secret>" token format', async () => {
    const piped = '106|abcdefghijklmnopqrstuvwxyz0123456789ABCD';
    const t = setup(() => new Response('{"data":{}}', { headers: { 'Content-Type': 'application/json' } }), { config: cfg() });
    expect((await t.get(LIST, bearer(piped))).status).toBe(200);
    expect(t.origin.calls[0]!.headers.Authorization).toBe(`Bearer ${piped}`);
  });

  it('forwards the caller token, never another one', async () => {
    const t = setup(perToken, { config: cfg() });
    await t.get(LIST, bearer(TOKEN_A));
    expect(t.origin.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN_A}`);
  });

  it('isolates cache entries per token', async () => {
    const t = setup(perToken, { config: cfg() });
    const a = await (await t.get(LIST, bearer(TOKEN_A))).text();
    const b = await (await t.get(LIST, bearer(TOKEN_B))).text();
    expect(a).toContain('"A"');
    expect(b).toContain('"B"');
    expect(t.origin.calls).toHaveLength(2);
    expect((await t.get(LIST, bearer(TOKEN_A))).headers.get('X-Tile-Cache')).toBe('FRESH');
    expect(t.storage.map.size).toBe(2);
  });

  it('keeps the token out of keys, records, logs and error bodies', async () => {
    const t = setup(perToken, { config: cfg() });
    await t.get(CFG, bearer(TOKEN_A));
    const bad = await t.get(LIST, bearer('player-token-CCCCCCCCCCCCCCCC'));
    expect(bad.status).toBe(401);
    const dump = JSON.stringify([...t.storage.map.entries()]) + t.logs.join('') + (await bad.text());
    for (const tok of [TOKEN_A, 'player-token-CCCCCCCCCCCCCCCC']) expect(dump).not.toContain(tok);
    const key = await buildCacheKey(new URL(CFG), null, undefined, '', await hashToken(TOKEN_A));
    expect(key).not.toContain(TOKEN_A);
    expect(key).toContain((await hashToken(TOKEN_A)));
    expect((await hashToken(TOKEN_A))).toMatch(/^[0-9a-f]{32}$/);
  });

  it('401 passes through, is never stored, and drops the cached entry with no stale copy', async () => {
    let revoked = false;
    const t = setup((c) => (revoked ? new Response('{"detail":"revoked"}', { status: 401 }) : perToken(c)), { config: cfg() });
    expect((await t.get(CFG, bearer(TOKEN_A))).status).toBe(200);
    expect(t.storage.map.size).toBe(1);
    revoked = true;
    t.clock.t += 120_000;
    const res = await t.get(CFG, bearer(TOKEN_A));
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain('revoked');
    expect(t.storage.map.size).toBe(0);
    expect((await t.get(CFG, bearer(TOKEN_A))).status).toBe(401);
  });

  it('never stores junk-token responses and caps new tokens per second', async () => {
    const t = setup(() => new Response('{}', { status: 401 }), { config: cfg({ maxNewTokensPerSecond: 3 }) });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await t.get(LIST, bearer(`junk-token-${String(i).padStart(16, '0')}`))).status);
    expect(statuses).toEqual([401, 401, 401, 429, 429, 429]);
    expect(t.origin.calls).toHaveLength(3);
    expect(t.storage.map.size).toBe(0);
    expect(t.storage.writes).toBe(0);
    t.clock.t += 1000;
    expect((await t.get(LIST, bearer('junk-token-zzzzzzzzzzzzzzzz'))).status).toBe(401);
  });

  it('coalesces per token only', async () => {
    const t = setup(perToken, { config: cfg() });
    await Promise.all([t.get(LIST, bearer(TOKEN_A)), t.get(LIST, bearer(TOKEN_A)), t.get(LIST, bearer(TOKEN_B))]);
    expect(t.origin.calls).toHaveLength(2);
  });

  it('keeps the query allowlist on player lists and config', async () => {
    const t = setup(perToken, { config: cfg() });
    expect((await t.get(`${LIST}?page=1&results=50`, bearer(TOKEN_A))).status).toBe(200);
    expect((await t.get(`${STREAMS_LIST}?page=2&results=25`, bearer(TOKEN_A))).status).toBe(200);
    expect(t.origin.calls.map((c) => c.url)).toEqual([
      'https://origin.example.com/api/v2/player/locations?page=1&results=50',
      'https://origin.example.com/api/v2/player/streams?page=2&results=25',
    ]);
    // Player lists only accept pagination params (no general-list filters or unknown params).
    expect((await t.get(`${LIST}?evil=1`, bearer(TOKEN_A))).status).toBe(400);
    expect((await t.get(`${LIST}?search=harbor`, bearer(TOKEN_A))).status).toBe(400);
    expect((await t.get(`${STREAMS_LIST}?tag=foo`, bearer(TOKEN_A))).status).toBe(400);
    expect((await t.get(`${CFG}?x=1`, bearer(TOKEN_A))).status).toBe(400);
    expect(t.origin.calls).toHaveLength(2);
  });

  it('rejects retired /api/v2/player-config, management /api/v2/player, and origin-only routes with 404', async () => {
    const t = setup(perToken, { config: cfg() });
    const id = '0123456789abcdef0123456789abcdef';
    for (const path of [
      '/api/v2/player',
      '/api/v2/player-config',
      '/api/v2/streams',
      '/api/v2/locations',
      '/api/v2/clips',
      '/api/v2/streams/tiles/3/1/2',
      '/api/v2/locations/tiles/3/1/2',
      `/api/v2/streams/${id}`,
      `/api/v2/streams/${id}/dvr`,
      '/api/v2/streams/status',
    ]) {
      expect((await t.get(`${W}${path}`, bearer(TOKEN_A))).status).toBe(404);
    }
    expect(t.origin.calls).toHaveLength(0);
  });
});

describe('player mode: /api/v2/player/config', () => {
  it('uses 60s by default, honours origin max-age, never serves stale', async () => {
    let n = 0;
    const t = setup((c) => (++n === 1 ? perToken(c) : new Response('x', { status: 503 })), { config: cfg() });
    expect((await t.get(CFG, bearer(TOKEN_A))).headers.get('X-Tile-Cache')).toBe('MISS');
    t.clock.t += 59_000;
    expect((await t.get(CFG, bearer(TOKEN_A))).headers.get('X-Tile-Cache')).toBe('FRESH');
    t.clock.t += 2_000;
    expect((await t.get(CFG, bearer(TOKEN_A))).status).toBe(502);
  });

  it('falls back to 60s without a hint, honours max-age=10, and config overrides', async () => {
    const mk = (cc: string | null, config = {}) =>
      setup(() => new Response('{}', { headers: { ETag: '"x"', ...(cc ? { 'Cache-Control': cc } : {}) } }), { config: cfg(config) });
    const expiry = async (t: ReturnType<typeof mk>) => {
      await t.get(CFG, bearer(TOKEN_A));
      return [...t.storage.map.values()][0]!.expiresAt - t.clock.t;
    };
    expect(await expiry(mk(null))).toBe(60_000);
    expect(await expiry(mk('private, max-age=10'))).toBe(10_000);
    expect(await expiry(mk('private, max-age=10', { playerConfigFreshSeconds: 5 }))).toBe(5_000);
  });

  it('parses the project uuid, stores it with the record and exposes it per token', async () => {
    const t = setup(perToken, { config: cfg() });
    await t.get(CFG, bearer(TOKEN_A));
    expect([...t.storage.map.values()][0]!.projectUuid).toBe(PROJECT);
    expect(await t.proxy.projectUuidFor(TOKEN_A)).toBe(PROJECT);
    expect(await t.proxy.projectUuidFor(TOKEN_B)).toBeUndefined();
    expect(extractProjectUuid('{"data":{"project":{"uuid":"nope"}}}')).toBeUndefined();
    expect(extractProjectUuid(`{"data":{"project":{"uuid":"${PROJECT}"}}}`)).toBe(PROJECT);
  });

  it('returns 304 to the browser for a matching ETag', async () => {
    const t = setup(perToken, { config: cfg() });
    await t.get(CFG, bearer(TOKEN_A));
    const res = await t.get(CFG, bearer(TOKEN_A, { 'If-None-Match': '"e-A"' }));
    expect(res.status).toBe(304);
  });

  it('no longer serves the v1 layouts route', async () => {
    const t = setup(perToken, { config: cfg() });
    expect((await t.get(`${W}/api/v1/streaming/layouts`, bearer(TOKEN_A))).status).toBe(404);
    expect(t.origin.calls).toHaveLength(0);
  });
});

describe('CORS', () => {
  const allowed = 'https://customer.example';
  const c = () => cfg({ allowedOrigins: [allowed] });

  it('answers preflight without an origin call', async () => {
    const t = setup(perToken, { config: c() });
    const res = await t.proxy.handle(new Request(CFG, { method: 'OPTIONS', headers: { Origin: allowed, 'Access-Control-Request-Method': 'GET' } }));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(allowed);
    expect(res.headers.get('Access-Control-Allow-Headers')).toBe(
      'Authorization, If-None-Match, Accept, Content-Type, X-Viewer-Id, X-Viewer-User',
    );
    expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, PUT, OPTIONS');
    expect(res.headers.get('Vary')).toContain('Origin');
    expect(t.origin.calls).toHaveLength(0);
  });

  it('adds CORS and Vary to responses, including errors and 304', async () => {
    const t = setup(perToken, { config: c() });
    const ok = await t.get(CFG, { ...bearer(TOKEN_A), Origin: allowed });
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(allowed);
    expect(ok.headers.get('Access-Control-Expose-Headers')).toContain('ETag');
    expect(ok.headers.get('Access-Control-Expose-Headers')).toContain('X-Tile-Freshness');
    expect(ok.headers.get('Vary')).toBe('Origin, Authorization, Accept');
    const nm = await t.get(CFG, { ...bearer(TOKEN_A, { 'If-None-Match': '"e-A"' }), Origin: allowed });
    expect(nm.status).toBe(304);
    expect(nm.headers.get('Access-Control-Allow-Origin')).toBe(allowed);
    const unauth = await t.get(CFG, { Origin: allowed });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('Access-Control-Allow-Origin')).toBe(allowed);
  });

  it('refuses browser origins that are not allowed (default: none), without an origin call', async () => {
    for (const config of [c(), cfg()]) {
      const t = setup(perToken, { config });
      const res = await t.get(CFG, { ...bearer(TOKEN_A), Origin: 'https://evil.example' });
      expect(res.status).toBe(403);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(t.origin.calls).toHaveLength(0);
    }
  });

  it('supports an explicit wildcard', async () => {
    const t = setup(perToken, { config: cfg({ allowedOrigins: ['*'] }) });
    const res = await t.get(CFG, { ...bearer(TOKEN_A), Origin: 'https://any.example' });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('player mode: cached stream detail route', () => {
  const ID = '0123456789abcdef0123456789abcdef';
  const DETAIL = `${W}/api/v2/player/streams/${ID}`;
  const detailOrigin = (call: { headers: Record<string, string> }) => {
    const label = call.headers.Authorization === `Bearer ${TOKEN_A}` ? 'd-A' : 'd-B';
    const tag = `"${label}"`;
    if (call.headers['If-None-Match'] === tag) {
      return new Response(null, { status: 304, headers: { ETag: tag, 'Cache-Control': 'private, max-age=300' } });
    }
    return new Response(JSON.stringify({ data: { name: ID, urls: { hls: `https://cdn/${label}` } } }), {
      headers: { 'Content-Type': 'application/json', ETag: tag, 'Cache-Control': 'private, max-age=300' },
    });
  };

  it('caches stream detail per token in KV, honors origin max-age, and revalidates with 304', async () => {
    const t = setup(detailOrigin, { config: cfg({ jitterRatio: 0 }) });
    const first = await t.get(DETAIL, bearer(TOKEN_A));
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Tile-Cache')).toBe('MISS');
    expect(await first.text()).toContain('https://cdn/d-A');

    // Second viewer with the same player token hits KV without calling the Streamology API.
    const second = await t.get(DETAIL, bearer(TOKEN_A));
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Tile-Cache')).toBe('FRESH');
    expect(t.origin.calls).toHaveLength(1);

    // Different embed token gets an isolated cache key.
    const other = await t.get(DETAIL, bearer(TOKEN_B));
    expect(other.status).toBe(200);
    expect(other.headers.get('X-Tile-Cache')).toBe('MISS');
    expect(await other.text()).toContain('https://cdn/d-B');
    expect(t.origin.calls).toHaveLength(2);

    // After the origin's 300s max-age elapses, the Worker revalidates with If-None-Match -> 304.
    t.clock.t += 301_000;
    const revalidated = await t.get(DETAIL, bearer(TOKEN_A));
    expect(revalidated.status).toBe(200);
    expect(revalidated.headers.get('X-Tile-Cache')).toBe('REVALIDATED');
    expect(t.origin.calls[2]!.headers['If-None-Match']).toBe('"d-A"');
  });

  it('does not cache when the origin sends no-store or 4xx', async () => {
    const tNoStore = setup(
      () => new Response('{"data":{}}', { headers: { 'Content-Type': 'application/json', ETag: '"ns"', 'Cache-Control': 'private, no-store' } }),
      { config: cfg() },
    );
    expect((await tNoStore.get(DETAIL, bearer(TOKEN_A))).status).toBe(200);
    expect(tNoStore.storage.map.size).toBe(0);

    for (const status of [401, 403, 404]) {
      const t = setup(() => new Response('{"secret":"echo"}', { status }), { config: cfg() });
      const res = await t.get(DETAIL, bearer(TOKEN_A));
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain('echo');
      expect(t.storage.map.size).toBe(0);
    }
  });
});

describe('player mode: live pass-through routes', () => {
  const ID = '0123456789abcdef0123456789abcdef';
  const DETAIL = `${W}/api/v2/player/streams/${ID}`;
  const DVR = `${DETAIL}/dvr`;
  const STATUS = `${W}/api/v2/player/streams/status`;
  const live = (call: { headers: Record<string, string> }) =>
    call.headers['If-None-Match'] === '"d1"'
      ? new Response(null, { status: 304, headers: { ETag: '"d1"' } })
      : new Response('{"data":{"urls":{"hls":"https://cdn/x?sig=1"}}}', { headers: { 'Content-Type': 'application/json', ETag: '"d1"', 'Cache-Control': 'max-age=600' } });

  it('forwards the caller token and relays the body, never touching storage', async () => {
    const t = setup(live, { config: cfg() });
    for (const url of [DVR, `${STATUS}?names[]=${ID}`]) {
      const res = await t.get(url, bearer(TOKEN_A));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('sig=1');
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
    expect(t.origin.calls.map((c) => c.url)).toEqual([
      `https://origin.example.com/api/v2/player/streams/${ID}/dvr`,
      `https://origin.example.com/api/v2/player/streams/status?names%5B%5D=${ID}`,
    ]);
    expect(t.origin.calls.map((c) => c.headers.Authorization)).toEqual(Array(2).fill(`Bearer ${TOKEN_A}`));
    expect(t.storage.map.size).toBe(0);
  });

  it('passes ETag, If-None-Match and 304 through, and always asks the origin', async () => {
    const t = setup(live, { config: cfg() });
    const first = await t.get(DVR, bearer(TOKEN_A));
    expect(first.headers.get('ETag')).toBe('"d1"');
    const second = await t.get(DVR, bearer(TOKEN_A, { 'If-None-Match': '"d1"' }));
    expect(second.status).toBe(304);
    expect(second.headers.get('ETag')).toBe('"d1"');
    expect(t.origin.calls[1]!.headers['If-None-Match']).toBe('"d1"');
    expect(t.origin.calls).toHaveLength(2);
    expect(t.storage.map.size).toBe(0);
  });

  it('never serves stale on origin errors', async () => {
    let fail = false;
    const t = setup((c) => (fail ? new Response('x', { status: 503 }) : live(c)), { config: cfg() });
    expect((await t.get(DVR, bearer(TOKEN_A))).status).toBe(200);
    fail = true;
    expect((await t.get(DVR, bearer(TOKEN_A))).status).toBe(502);
  });

  it('relays 401/403/404 with a generic body and caches nothing', async () => {
    for (const status of [401, 403, 404]) {
      const t = setup(() => new Response('{"secret":"echo"}', { status }), { config: cfg() });
      const res = await t.get(DVR, bearer(TOKEN_A));
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain('echo');
      expect(t.storage.map.size).toBe(0);
    }
  });

  it('rejects malformed ids and unsupported query before any origin call', async () => {
    const t = setup(live, { config: cfg() });
    for (const url of [
      `${W}/api/v2/player/streams/not-a-stream-id`,
      `${W}/api/v2/player/streams/${ID}x/dvr`,
      `${STATUS}?names[]=nope`,
      `${DETAIL}?include=token`,
    ]) {
      expect((await t.get(url, bearer(TOKEN_A))).status).toBe(400);
    }
    expect(t.origin.calls).toHaveLength(0);
  });

  it('needs a valid token, applies the new-token cap, and keeps unknown routes 404', async () => {
    const t = setup(live, { config: cfg({ maxNewTokensPerSecond: 1 }) });
    expect((await t.get(DETAIL)).status).toBe(401);
    expect((await t.get(DETAIL, bearer(TOKEN_A))).status).toBe(200);
    expect((await t.get(DETAIL, bearer(TOKEN_B))).status).toBe(429);
    for (const path of [
      `/api/v2/player/streams/${ID}/embed-token`,
      `/api/v2/player/streams/${ID}/dvr/x`,
      '/api/v2/player/streams/status/x',
    ]) {
      expect((await t.get(`${W}${path}`, bearer(TOKEN_A))).status).toBe(404);
    }
  });

  it('is not served in origin mode', async () => {
    const t = setup(live);
    for (const url of [CFG, STREAMS_LIST, LIST, DETAIL, DVR, `${STATUS}?names[]=${ID}`]) {
      expect((await t.get(url)).status).toBe(404);
    }
    expect(t.origin.calls).toHaveLength(0);
  });

  it('rejects oversized live origin bodies (Content-Length and streamed) with 502 and cancels the stream', async () => {
    const encoder = new TextEncoder();

    const tDeclared = setup(
      () => new Response('x'.repeat(200), { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': '200' } }),
      { config: cfg({ maxOriginBodyBytes: 64 }) },
    );
    const resDeclared = await tDeclared.get(DVR, bearer(TOKEN_A));
    expect(resDeclared.status).toBe(502);
    expect(resDeclared.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await resDeclared.json()).toMatchObject({ status: 502, code: 'origin_response_too_large' });

    let cancelled = false;
    let pulled = 0;
    const tStream = setup(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulled++;
              if (pulled <= 10) controller.enqueue(encoder.encode('b'.repeat(30)));
              else controller.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      { config: cfg({ maxOriginBodyBytes: 64 }) },
    );
    const resStream = await tStream.get(DVR, bearer(TOKEN_A));
    expect(resStream.status).toBe(502);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
    expect(await resStream.json()).toMatchObject({ status: 502, code: 'origin_response_too_large' });
  });
});
