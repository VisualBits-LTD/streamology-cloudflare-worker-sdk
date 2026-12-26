import { describe, expect, it } from 'vitest';
import { setup, tileResponse, TILE_URL, TOKEN } from './helpers';

describe('state machine', () => {
  it('MISS fetches from origin, stores, and sends the token only as a header', async () => {
    const t = setup(() => tileResponse());
    const res = await t.get();
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Tile-Cache')).toBe('MISS');
    expect(res.headers.get('ETag')).toBe('"v1"');
    expect(t.origin.calls).toHaveLength(1);
    const call = t.origin.calls[0]!;
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(call.url).toBe('https://origin.example.com/api/v2/streams/tiles/5/10/12?format=json');
    expect(call.headers['If-None-Match']).toBeUndefined();
    const [stored] = [...t.storage.map.values()];
    expect(stored).toMatchObject({ etag: '"v1"', contentType: 'application/json', body: '{"results":[]}' });
    expect(stored!.fetchedAt).toBe(t.clock.t);
    expect(stored!.expiresAt).toBe(t.clock.t + 100_000);
    expect(stored!.staleUntil).toBe(t.clock.t + 1_100_000);
  });

  it('FRESH serves from storage with zero origin calls', async () => {
    const t = setup(() => tileResponse());
    await t.get();
    t.clock.t += 99_000;
    const res = await t.get();
    expect(res.headers.get('X-Tile-Cache')).toBe('FRESH');
    expect(await res.text()).toBe('{"results":[]}');
    expect(t.origin.calls).toHaveLength(1);
  });

  it('EXPIRED revalidates with If-None-Match; 304 keeps the body and extends expiresAt', async () => {
    let n = 0;
    const t = setup((call) => {
      n++;
      return n === 1 ? tileResponse() : new Response(null, { status: 304, headers: { ETag: call.headers['If-None-Match']!, 'X-Tile-Freshness': 'max-age=100, stale-if-error=1000' } });
    });
    await t.get();
    t.clock.t += 101_000;
    const res = await t.get();
    expect(res.headers.get('X-Tile-Cache')).toBe('REVALIDATED');
    expect(await res.text()).toBe('{"results":[]}');
    expect(t.origin.calls[1]!.headers['If-None-Match']).toBe('"v1"');
    const [stored] = [...t.storage.map.values()];
    expect(stored!.expiresAt).toBe(t.clock.t + 100_000);
    expect(stored!.etag).toBe('"v1"');
    // Now fresh again without another origin call.
    await t.get();
    expect(t.origin.calls).toHaveLength(2);
  });

  it('EXPIRED + 200 replaces body, etag and times', async () => {
    let n = 0;
    const t = setup(() => (++n === 1 ? tileResponse('{"a":1}', '"v1"') : tileResponse('{"a":2}', '"v2"')));
    await t.get();
    t.clock.t += 101_000;
    const res = await t.get();
    expect(res.headers.get('X-Tile-Cache')).toBe('REPLACED');
    expect(await res.text()).toBe('{"a":2}');
    expect(res.headers.get('ETag')).toBe('"v2"');
    expect([...t.storage.map.values()][0]).toMatchObject({ etag: '"v2"', body: '{"a":2}' });
  });

  for (const [name, respond] of [
    ['5xx', () => new Response('boom', { status: 503 })],
    ['429', () => new Response('slow down', { status: 429, headers: { 'Retry-After': '5' } })],
    ['network error', () => { throw new TypeError('network'); }],
  ] as const) {
    it(`EXPIRED + ${name} serves stale, keeps the old record, and backs off`, async () => {
      let fail = false;
      const t = setup(() => (fail ? (respond() as Response) : tileResponse()));
      await t.get();
      const before = { ...[...t.storage.map.values()][0]! };
      t.clock.t += 101_000;
      fail = true;
      const res = await t.get();
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Tile-Cache')).toBe('STALE');
      expect(t.origin.calls).toHaveLength(2);
      expect([...t.storage.map.values()][0]).toEqual(before);
      // Within the backoff window no further origin call is made.
      t.clock.t += 10_000;
      expect((await t.get()).headers.get('X-Tile-Cache')).toBe('STALE');
      expect(t.origin.calls).toHaveLength(2);
      // After the backoff it retries (and recovers).
      t.clock.t += 31_000;
      fail = false;
      expect((await t.get()).headers.get('X-Tile-Cache')).toBe('REPLACED');
      expect(t.origin.calls).toHaveLength(3);
    });
  }

  it('EXPIRED + timeout serves stale', async () => {
    let hang = false;
    const t = setup(() => tileResponse(), {
      config: { originTimeoutMs: 20 },
      // Honours the abort signal like real fetch does.
      fetch: ((_u: unknown, init?: RequestInit) =>
        hang
          ? new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
          : Promise.resolve(tileResponse())) as typeof fetch,
    });
    await t.get();
    t.clock.t += 101_000;
    hang = true;
    const res = await t.get();
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Tile-Cache')).toBe('STALE');
  });

  for (const status of [401, 403]) {
    it(`EXPIRED + ${status} passes the error through and does not serve stale`, async () => {
      let deny = false;
      const t = setup(() => (deny ? new Response('{"status":' + status + '}', { status, headers: { 'Content-Type': 'application/problem+json' } }) : tileResponse()));
      await t.get();
      t.clock.t += 101_000;
      deny = true;
      const res = await t.get();
      expect(res.status).toBe(status);
      expect(await res.text()).toContain(String(status));
      expect(res.headers.get('X-Tile-Cache')).toBe('BYPASS');
    });

    it(`MISS + ${status} passes through and stores nothing`, async () => {
      const t = setup(() => new Response('nope', { status }));
      const res = await t.get();
      expect(res.status).toBe(status);
      expect(t.storage.map.size).toBe(0);
    });
  }

  it('past staleUntil is treated as a miss and replaced from origin', async () => {
    let n = 0;
    const t = setup(() => (++n === 1 ? tileResponse('{"a":1}', '"v1"') : tileResponse('{"a":2}', '"v2"')));
    await t.get();
    t.clock.t += 1_100_001;
    const res = await t.get();
    expect(res.headers.get('X-Tile-Cache')).toBe('MISS');
    expect(await res.text()).toBe('{"a":2}');
    // A plain fetch, not a conditional one.
    expect(t.origin.calls[1]!.headers['If-None-Match']).toBeUndefined();
  });

  it('past staleUntil with origin down returns an error, not stale data', async () => {
    let down = false;
    const t = setup(() => (down ? new Response('x', { status: 500 }) : tileResponse()));
    await t.get();
    t.clock.t += 1_100_001;
    down = true;
    expect((await t.get()).status).toBe(502);
  });

  it('MISS + 5xx returns 502', async () => {
    const t = setup(() => new Response('x', { status: 500 }));
    expect((await t.get()).status).toBe(502);
    expect(t.storage.map.size).toBe(0);
  });

  it('client If-None-Match matching the stored etag gets 304 from the worker', async () => {
    const t = setup(() => tileResponse());
    await t.get();
    const res = await t.get(TILE_URL, { 'If-None-Match': '"v1"' });
    expect(res.status).toBe(304);
    expect(t.origin.calls).toHaveLength(1);
  });

  it('rejects non-tile paths and non-GET methods without calling the origin', async () => {
    const t = setup(() => tileResponse());
    expect((await t.get('https://worker.test/api/v2/streams/123')).status).toBe(404);
    expect((await t.proxy.handle(new Request(TILE_URL, { method: 'POST' }))).status).toBe(405);
    expect(t.origin.calls).toHaveLength(0);
  });

  it('serves the locations endpoint too', async () => {
    const t = setup(() => tileResponse());
    const res = await t.get('https://worker.test/api/v2/locations/tiles/3/1/2');
    expect(res.status).toBe(200);
    expect(t.origin.calls[0]!.url).toContain('/api/v2/locations/tiles/3/1/2');
  });

  it('allowlists documented tile query parameters and rejects unknown ones before calling the origin', async () => {
    const t = setup(() => tileResponse());
    expect((await t.get('https://worker.test/api/v2/streams/tiles/3/1/2?page=1&results=25&tag=coast&format=geojson&status=online')).status).toBe(200);
    expect((await t.get('https://worker.test/api/v2/locations/tiles/3/1/2?page=1&results=25&tag=coast&format=json')).status).toBe(200);
    expect(t.origin.calls).toHaveLength(2);

    for (const url of [
      'https://worker.test/api/v2/streams/tiles/3/1/2?evil=1',
      'https://worker.test/api/v2/streams/tiles/3/1/2?include=syndicated',
      'https://worker.test/api/v2/locations/tiles/3/1/2?status=online',
      'https://worker.test/api/v2/locations/tiles/3/1/2?evil=1',
    ]) {
      const res = await t.get(url);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ status: 400, code: 'unsupported_query_parameter' });
    }
    expect(t.origin.calls).toHaveLength(2);
  });
});

describe('backoff bounding and origin body caps', () => {
  it('prunes expired backoff entries and enforces the hard entry cap', async () => {
    let fail = false;
    const t = setup(() => (fail ? new Response('boom', { status: 503 }) : tileResponse()), { maxBackoffEntries: 2 });
    const urls = [
      'https://worker.test/api/v2/streams/tiles/5/1/1',
      'https://worker.test/api/v2/streams/tiles/5/1/2',
      'https://worker.test/api/v2/streams/tiles/5/1/3',
    ];
    for (const u of urls) await t.get(u);
    t.clock.t += 101_000;
    fail = true;

    // Trigger 3 transient failures with maxBackoffEntries=2: oldest (urls[0]) must be evicted.
    for (const u of urls) expect((await t.get(u)).headers.get('X-Tile-Cache')).toBe('STALE');
    expect(t.proxy.backoffSize).toBe(2);
    const callsAfterFailures = t.origin.calls.length;

    // urls[1] and urls[2] remain backed off (no origin call); evicted urls[0] retries the origin.
    expect((await t.get(urls[1]!)).headers.get('X-Tile-Cache')).toBe('STALE');
    expect((await t.get(urls[2]!)).headers.get('X-Tile-Cache')).toBe('STALE');
    expect(t.origin.calls).toHaveLength(callsAfterFailures);
    expect((await t.get(urls[0]!)).headers.get('X-Tile-Cache')).toBe('STALE');
    expect(t.origin.calls).toHaveLength(callsAfterFailures + 1);
    expect(t.proxy.backoffSize).toBe(2);

    // Advance past backoffSeconds (30s): next failure prunes all expired entries before inserting.
    t.clock.t += 31_000;
    expect((await t.get(urls[1]!)).headers.get('X-Tile-Cache')).toBe('STALE');
    expect(t.proxy.backoffSize).toBe(1);
  });

  it('rejects oversized cached origin bodies via Content-Length and cancels oversized streams without caching', async () => {
    const encoder = new TextEncoder();

    // 1. Content-Length exceeds maxOriginBodyBytes upfront (stream cancelled without reading).
    let declaredCancelled = false;
    let declaredPulls = 0;
    const tDeclared = setup(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              declaredPulls++;
              if (declaredPulls <= 10) controller.enqueue(encoder.encode('x'.repeat(20)));
              else controller.close();
            },
            cancel() {
              declaredCancelled = true;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': '200', ETag: '"big1"' } },
        ),
      { config: { maxOriginBodyBytes: 64 } },
    );
    const resDeclared = await tDeclared.get();
    expect(resDeclared.status).toBe(502);
    expect(await resDeclared.json()).toMatchObject({ status: 502, code: 'origin_response_too_large' });
    expect(declaredCancelled).toBe(true);
    expect(declaredPulls).toBeLessThanOrEqual(1);
    expect(tDeclared.storage.map.size).toBe(0);

    // 2. Chunked response without Content-Length exceeds maxOriginBodyBytes mid-stream.
    let chunksPulled = 0;
    let streamCancelled = false;
    const tStream = setup(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              chunksPulled++;
              if (chunksPulled <= 10) controller.enqueue(encoder.encode('a'.repeat(30)));
              else controller.close();
            },
            cancel() {
              streamCancelled = true;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"big2"' } },
        ),
      { config: { maxOriginBodyBytes: 64 } },
    );
    const resStream = await tStream.get();
    expect(resStream.status).toBe(502);
    expect(await resStream.json()).toMatchObject({ status: 502, code: 'origin_response_too_large' });
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(10);
    expect(tStream.storage.map.size).toBe(0);

    // 3. Body at the exact limit succeeds and is cached.
    const exactBody = 'x'.repeat(64);
    const tExact = setup(() => tileResponse(exactBody, '"ok"'), { config: { maxOriginBodyBytes: 64 } });
    const resExact = await tExact.get();
    expect(resExact.status).toBe(200);
    expect(await resExact.text()).toBe(exactBody);
    expect(tExact.storage.map.size).toBe(1);
  });
});

describe('lifetime configuration', () => {
  it('defaults to 14400s fresh when there is no hint and no override', async () => {
    const t = setup(() => new Response('{}', { headers: { ETag: '"a"' } }));
    await t.get();
    const [s] = [...t.storage.map.values()];
    expect(s!.expiresAt - s!.fetchedAt).toBe(14_400_000);
    expect(s!.staleUntil - s!.fetchedAt).toBe(14_400_000 + 86_400_000);
  });

  it('uses the origin hint, and worker config overrides the hint', async () => {
    const hinted = setup(() => tileResponse('{}', '"a"', 'max-age=300, stale-if-error=600'));
    await hinted.get();
    const [h] = [...hinted.storage.map.values()];
    expect(h!.expiresAt - h!.fetchedAt).toBe(300_000);
    expect(h!.staleUntil - h!.fetchedAt).toBe(900_000);

    const overridden = setup(() => tileResponse('{}', '"a"', 'max-age=300, stale-if-error=600'), {
      config: { freshSeconds: 60, staleIfErrorSeconds: 120 },
    });
    await overridden.get();
    const [o] = [...overridden.storage.map.values()];
    expect(o!.expiresAt - o!.fetchedAt).toBe(60_000);
    expect(o!.staleUntil - o!.fetchedAt).toBe(180_000);
  });

  it('keeps jitter within +/-15% at both extremes and never puts staleUntil before expiresAt', async () => {
    for (const [r, expected] of [
      [0, 85_000],
      [0.999999, 115_000],
    ] as const) {
      const t = setup(() => tileResponse('{}', '"a"', 'max-age=100, stale-if-error=0'), { random: () => r });
      await t.get();
      const [s] = [...t.storage.map.values()];
      expect(Math.abs(s!.expiresAt - s!.fetchedAt - expected)).toBeLessThanOrEqual(1);
      expect(s!.staleUntil).toBeGreaterThanOrEqual(s!.expiresAt);
    }
  });

  it('applies jitter on 304 revalidation too', async () => {
    let n = 0;
    const t = setup(() => (++n === 1 ? tileResponse() : new Response(null, { status: 304, headers: { 'X-Tile-Freshness': 'max-age=100, stale-if-error=1000' } })), { random: () => 1 });
    await t.get();
    t.clock.t += 200_000;
    await t.get();
    const [s] = [...t.storage.map.values()];
    expect(s!.expiresAt - t.clock.t).toBe(115_000);
  });
});
