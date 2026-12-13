import { TileProxy, type ProxyDeps } from '../src/proxy';
import { MemoryTileStorage } from '../src/storage';
import { DEFAULT_FRESH_SECONDS, DEFAULT_STALE_IF_ERROR_SECONDS, type TileConfig } from '../src/types';

export const TOKEN = 'secret-token-value-123';
export const TILE_URL = 'https://worker.test/api/v2/streams/tiles/5/10/12';

export const baseConfig: TileConfig = {
  originBaseUrl: 'https://origin.example.com',
  defaultFreshSeconds: DEFAULT_FRESH_SECONDS,
  defaultStaleIfErrorSeconds: DEFAULT_STALE_IF_ERROR_SECONDS,
  jitterRatio: 0.15,
  originTimeoutMs: 1000,
  maxOriginConcurrency: 20,
  backoffSeconds: 30,
};

export interface OriginCall {
  url: string;
  headers: Record<string, string>;
}

type Responder = (call: OriginCall) => Response | Promise<Response>;

/** Scripted origin: records every call, answers with `responder`. */
export function makeOrigin(responder: Responder) {
  const calls: OriginCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), headers: { ...(init?.headers as Record<string, string>) } };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

export function tileResponse(body = '{"results":[]}', etag = '"v1"', hint = 'max-age=100, stale-if-error=1000'): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json', ETag: etag, 'X-Tile-Freshness': hint },
  });
}

export function setup(responder: Responder, overrides: Omit<Partial<ProxyDeps>, "config"> & { config?: Partial<TileConfig> } = {}) {
  const storage = new MemoryTileStorage();
  const origin = makeOrigin(responder);
  const clock = { t: 1_700_000_000_000 };
  const logs: string[] = [];
  const proxy = new TileProxy({
    storage,
    token: TOKEN,
    fetch: origin.fetchImpl,
    now: () => clock.t,
    random: () => 0.5, // jitter factor exactly 1
    log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
    ...overrides,
    config: { ...baseConfig, ...overrides.config },
  });
  const get = (url = TILE_URL, headers: Record<string, string> = {}) => proxy.handle(new Request(url, { headers }));
  return { proxy, storage, origin, clock, logs, get };
}
