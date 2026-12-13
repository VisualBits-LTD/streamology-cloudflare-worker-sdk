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
const CFG = `${W}/api/v2/player-config`;
const LIST = `${W}/api/v2/locations`;

const cfg = (extra = {}) => ({ authMode: 'player' as const, enabledRoutes: parseEnabledRoutes(undefined, 'player'), ...extra });

// Origin that answers per token, like Console: the body names the caller.
const perToken = (call: { headers: Record<string, string> }) => {
  const token = call.headers.Authorization!.replace('Bearer ', '');
  if (token !== TOKEN_A && token !== TOKEN_B) return new Response('{"echo":"nope"}', { status: 401 });
  return new Response(JSON.stringify({ data: { owner: token === TOKEN_A ? 'A' : 'B', project_uuid: PROJECT } }), {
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

  it('keeps the query allowlist', async () => {
    const t = setup(perToken, { config: cfg() });
    expect((await t.get(`${LIST}?evil=1`, bearer(TOKEN_A))).status).toBe(400);
    expect((await t.get(`${CFG}?x=1`, bearer(TOKEN_A))).status).toBe(400);
  });

  it('removed /api/v2/player is not found, even when authenticated', async () => {
    const t = setup(perToken, { config: cfg() });
    expect((await t.get(`${W}/api/v2/player`, bearer(TOKEN_A))).status).toBe(404);
    expect(t.origin.calls).toHaveLength(0);
  });
});

describe('player mode: player-config and layouts', () => {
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

  it('caches v1 layouts without an ETag using the origin max-age', async () => {
    const t = setup(() => new Response('[{"id":1}]', { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } }), { config: cfg() });
    const url = `${W}/api/v1/streaming/layouts`;
    expect((await t.get(url, bearer(TOKEN_A))).headers.get('X-Tile-Cache')).toBe('MISS');
    t.clock.t += 299_000;
    expect((await t.get(url, bearer(TOKEN_A))).headers.get('X-Tile-Cache')).toBe('FRESH');
    t.clock.t += 2_000;
    expect((await t.get(url, bearer(TOKEN_A))).headers.get('X-Tile-Cache')).toBe('REPLACED');
  });

  it('layouts default to the 4h list lifetime when the origin gives no hint', async () => {
    const t = setup(() => new Response('[]'), { config: cfg() });
    await t.get(`${W}/api/v1/streaming/layouts`, bearer(TOKEN_A));
    expect([...t.storage.map.values()][0]!.expiresAt - t.clock.t).toBe(14_400_000);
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
    expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, If-None-Match, Accept');
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('GET');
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
