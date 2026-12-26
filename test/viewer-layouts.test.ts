import { describe, expect, it } from 'vitest';
import { parseEnabledRoutes } from '../src/routes';
import { RENEW_AFTER_MS, TTL_SECONDS, type LayoutKv } from '../src/layouts';
import { setup } from './helpers';

const URL_ = 'https://worker.test/api/v2/viewer-layouts';
const TOKEN = 'player-token-AAAAAAAAAAAAAAAA';
const PROJECT = '0b9f3c1e-7a52-4d0e-8f6b-3c2a1d4e5f60';
const ANON = 'a'.repeat(32);
const auth = { Authorization: `Bearer ${TOKEN}` };

const origin = (call: { headers: Record<string, string> }) =>
  call.headers.Authorization === `Bearer ${TOKEN}`
    ? new Response(JSON.stringify({ data: { project_id: PROJECT } }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=60' } })
    : new Response('{}', { status: 401 });

function memoryKv() {
  const map = new Map<string, string>();
  const puts: { key: string; ttl: number }[] = [];
  const kv: LayoutKv = {
    get: async (key) => (map.has(key) ? JSON.parse(map.get(key)!) : null),
    put: async (key, value, o) => {
      map.set(key, value);
      puts.push({ key, ttl: o.expirationTtl });
    },
  };
  return { kv, map, puts };
}

function layoutSetup() {
  const store = memoryKv();
  const t = setup(origin, {
    layoutKv: store.kv,
    config: { authMode: 'player', enabledRoutes: parseEnabledRoutes(undefined, 'player') },
  });
  const waits: Promise<unknown>[] = [];
  const call = (method: string, headers: Record<string, string>, body?: BodyInit) =>
    t.proxy.handle(new Request(URL_, { method, headers, body }), (p) => waits.push(p));
  const put = (layouts: unknown, headers: Record<string, string> = { ...auth, 'X-Viewer-Id': ANON }) =>
    call('PUT', headers, JSON.stringify({ layouts }));
  return { ...t, ...store, call, put, waits };
}

describe('viewer layouts', () => {
  it('rejects bad tokens like other routes, and never writes', async () => {
    const t = layoutSetup();
    expect((await t.call('GET', { 'X-Viewer-Id': ANON })).status).toBe(401);
    expect((await t.call('GET', { Authorization: 'Bearer wrong-token-XXXXXXXXXXXX', 'X-Viewer-Id': ANON })).status).toBe(401);
    expect(t.map.size).toBe(0);
  });

  it('requires exactly one valid identity header', async () => {
    const t = layoutSetup();
    for (const extra of <Record<string, string>[]>[{}, { 'X-Viewer-Id': ANON, 'X-Viewer-User': 'bob' }, { 'X-Viewer-Id': 'ABCDEF'.repeat(6) }, { 'X-Viewer-Id': 'a'.repeat(31) }, { 'X-Viewer-User': '' }, { 'X-Viewer-User': 'u'.repeat(129) }]) {
      expect((await t.call('GET', { ...auth, ...extra })).status).toBe(400);
    }
  });

  it('round-trips, keeps anonymous and user ids apart, and sets no-store', async () => {
    const t = layoutSetup();
    const layouts = [{ id: 'one', anything: [1, 2] }];
    const saved = await t.put(layouts);
    expect(saved.status).toBe(200);
    expect(t.origin.calls[0]!.url).toBe('https://origin.example.com/api/v2/player/config');
    expect(saved.headers.get('Cache-Control')).toBe('private, no-store');
    const { data } = (await saved.json()) as { data: { updatedAt: number } };
    expect(data.updatedAt).toBe(t.clock.t);

    const got = await (await t.call('GET', { ...auth, 'X-Viewer-Id': ANON })).json();
    expect(got).toEqual({ data: { layouts, updatedAt: t.clock.t } });
    // Same string as a user id must not read the anonymous entry.
    expect(await (await t.call('GET', { ...auth, 'X-Viewer-User': ANON })).json()).toEqual({ data: { layouts: [], updatedAt: 0 } });

    t.clock.t += 5000;
    await t.put([], { ...auth, 'X-Viewer-User': 'bob@example.com' });
    const keys = [...t.map.keys()];
    expect(keys[0]).toBe(`viewer-layouts:${PROJECT}:a:${ANON}`);
    expect(keys[1]).toMatch(new RegExp(`^viewer-layouts:${PROJECT}:u:[0-9a-f]{64}$`));
    expect(keys[1]).not.toContain('bob');
    expect(t.puts.every((p) => p.ttl === TTL_SECONDS)).toBe(true);
  });

  it('enforces body size and layouts shape', async () => {
    const t = layoutSetup();
    const big = await t.call('PUT', { ...auth, 'X-Viewer-Id': ANON }, JSON.stringify({ layouts: [{ pad: 'x'.repeat(33 * 1024) }] }));
    expect(big.status).toBe(413);
    for (const layouts of ['nope', [1], Array.from({ length: 51 }, () => ({}))]) {
      t.clock.t += 5000;
      expect((await t.put(layouts)).status).toBe(422);
    }
    expect((await t.call('PUT', { ...auth, 'X-Viewer-Id': ANON }, '{bad')).status).toBe(400);
    t.clock.t += 5000;
    expect((await t.put(Array.from({ length: 50 }, () => ({})))).status).toBe(200);
  });

  it('limits saves to one per 2 seconds per viewer', async () => {
    const t = layoutSetup();
    expect((await t.put([{}])).status).toBe(200);
    t.clock.t += 500;
    const limited = await t.put([{ n: 2 }]);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('2');
    // Another viewer is unaffected.
    expect((await t.put([], { ...auth, 'X-Viewer-Id': 'b'.repeat(32) })).status).toBe(200);
    t.clock.t += 2000;
    expect((await t.put([{ n: 3 }])).status).toBe(200);
  });

  it('renews the TTL on read only once the entry is over 24h since renewal', async () => {
    const t = layoutSetup();
    await t.put([{ a: 1 }]);
    const key = [...t.map.keys()][0]!;
    const read = async () => {
      await t.call('GET', { ...auth, 'X-Viewer-Id': ANON });
      await Promise.all(t.waits);
    };
    t.clock.t += RENEW_AFTER_MS - 1000;
    await read();
    expect(t.puts).toHaveLength(1);

    t.clock.t += 2000;
    await read();
    expect(t.puts).toHaveLength(2);
    const stored = JSON.parse(t.map.get(key)!);
    expect(stored.renewedAt).toBe(t.clock.t);
    expect(stored.updatedAt).toBe(t.clock.t - RENEW_AFTER_MS - 1000);

    t.clock.t += 60_000;
    await read();
    expect(t.puts).toHaveLength(2);
  });
});
