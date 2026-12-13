import { describe, expect, it } from 'vitest';
import { buildCacheKey, normalizeQuery } from '../src/cache-key';
import { setup, tileResponse, TILE_URL, TOKEN } from './helpers';

const key = (url: string, accept: string | null = null) => buildCacheKey(new URL(url), accept);

describe('cache key', () => {
  it('sorts query parameters and normalizes the path', async () => {
    const a = await key('https://w.test/api/v2/streams/tiles/5/1/2?tag=b&results=10');
    const b = await key('https://w.test//api/v2/streams/tiles/5/1/2/?results=10&tag=b');
    expect(a).toBe(b);
  });

  it('keeps JSON and GeoJSON separate, chosen by Accept or format', async () => {
    const base = 'https://w.test/api/v2/streams/tiles/5/1/2';
    const json = await key(base);
    const geoAccept = await key(base, 'application/geo+json');
    const geoParam = await key(`${base}?format=geojson`);
    expect(geoAccept).not.toBe(json);
    expect(geoAccept).toBe(geoParam);
    expect(await key(`${base}?format=json`, 'application/geo+json')).toBe(json); // param wins over Accept
    expect(json).toContain(':json:');
    expect(geoParam).toContain(':geojson:');
  });

  it('never includes credentials, whether sent as query parameters or headers', async () => {
    const withToken = await key(`https://w.test/api/v2/streams/tiles/5/1/2?token=${TOKEN}&access_token=${TOKEN}&tag=x`);
    expect(withToken).not.toContain(TOKEN);
    expect(withToken).toBe(await key('https://w.test/api/v2/streams/tiles/5/1/2?tag=x'));
    expect(normalizeQuery(new URL(`https://w.test/p?api_key=${TOKEN}`))).toBe('');
  });

  it('hashes oversized keys to stay under the KV key limit', async () => {
    const long = await key(`https://w.test/api/v2/streams/tiles/5/1/2?tag=${'a'.repeat(600)}`);
    expect(long.length).toBeLessThan(120);
    expect(long).toContain('sha256');
  });

  it('end to end: stored keys and log lines never contain the token; format splits entries', async () => {
    const t = setup((c) => tileResponse(c.url.includes('format=geojson') ? '{"type":"FeatureCollection"}' : '{"results":[]}'));
    await t.get(`${TILE_URL}?token=${TOKEN}`);
    await t.get(TILE_URL, { Accept: 'application/geo+json' });
    await t.get(TILE_URL);
    expect(t.storage.map.size).toBe(2);
    for (const k of t.storage.map.keys()) expect(k).not.toContain(TOKEN);
    expect(t.logs.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify([...t.storage.map.values()])).not.toContain(TOKEN);
    const geo = await t.get(TILE_URL, { Accept: 'application/geo+json' });
    expect(await geo.text()).toContain('FeatureCollection');
    expect(t.origin.calls).toHaveLength(2); // json once, geojson once; third request was FRESH
    // Origin sees an explicit format and no credential in the URL.
    expect(t.origin.calls.map((c) => c.url).join('\n')).not.toContain(TOKEN);
    expect(t.origin.calls[1]!.url).toContain('format=geojson');
  });
});
