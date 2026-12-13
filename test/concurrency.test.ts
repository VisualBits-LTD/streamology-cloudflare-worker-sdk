import { describe, expect, it } from 'vitest';
import { setup, tileResponse } from './helpers';

const deferred = () => {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
};

describe('coalescing and concurrency cap', () => {
  it('shares one origin fetch between concurrent identical requests', async () => {
    const d = deferred();
    const t = setup(() => d.promise);
    const pending = [t.get(), t.get(), t.get(), t.get(), t.get()];
    await new Promise((r) => setTimeout(r, 0));
    d.resolve(tileResponse());
    const responses = await Promise.all(pending);
    expect(t.origin.calls).toHaveLength(1);
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(await r.text()).toBe('{"results":[]}');
    }
    expect(t.storage.writes).toBe(1);
  });

  it('coalesces concurrent revalidations too', async () => {
    let n = 0;
    const d = deferred();
    const t = setup(() => (++n === 1 ? tileResponse() : d.promise));
    await t.get();
    t.clock.t += 101_000;
    const pending = [t.get(), t.get(), t.get()];
    await new Promise((r) => setTimeout(r, 0));
    d.resolve(new Response(null, { status: 304 }));
    await Promise.all(pending);
    expect(t.origin.calls).toHaveLength(2);
  });

  it('different keys are not coalesced', async () => {
    const t = setup(() => tileResponse());
    await Promise.all([t.get('https://w.test/api/v2/streams/tiles/5/1/1'), t.get('https://w.test/api/v2/streams/tiles/5/1/2')]);
    expect(t.origin.calls).toHaveLength(2);
  });

  it('over the cap: MISS gets 503, EXPIRED serves stale, and the cap holds', async () => {
    const gates: ReturnType<typeof deferred>[] = [];
    let seed = true;
    const t = setup(
      () => {
        if (seed) return tileResponse();
        const d = deferred();
        gates.push(d);
        return d.promise;
      },
      { config: { maxOriginConcurrency: 2 } },
    );
    // Seed one tile, then let it expire.
    const stale = 'https://w.test/api/v2/streams/tiles/5/9/9';
    await t.get(stale);
    t.clock.t += 101_000;
    seed = false;

    // Occupy both slots with distinct misses.
    const a = t.get('https://w.test/api/v2/streams/tiles/5/0/1');
    const b = t.get('https://w.test/api/v2/streams/tiles/5/0/2');
    await new Promise((r) => setTimeout(r, 0));
    expect(gates).toHaveLength(2);

    const miss = await t.get('https://w.test/api/v2/streams/tiles/5/0/3');
    expect(miss.status).toBe(503);
    expect(miss.headers.get('Retry-After')).toBe('1');

    const expired = await t.get(stale);
    expect(expired.status).toBe(200);
    expect(expired.headers.get('X-Tile-Cache')).toBe('STALE');
    expect(t.origin.calls).toHaveLength(3); // seed + the two in-flight; nothing over the cap

    gates.forEach((g) => g.resolve(tileResponse()));
    await Promise.all([a, b]);
    // Slots are released afterwards.
    seed = true;
    expect((await t.get('https://w.test/api/v2/streams/tiles/5/0/3')).status).toBe(200);
  });
});
