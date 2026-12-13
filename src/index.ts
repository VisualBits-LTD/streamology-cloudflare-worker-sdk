import { TileProxy } from './proxy';
import { parseEnabledRoutes } from './routes';
import { KvTileStorage } from './storage';
import {
  DEFAULT_FRESH_SECONDS,
  DEFAULT_STALE_IF_ERROR_SECONDS,
  type TileConfig,
} from './types';

export { TileProxy } from './proxy';
export { KvTileStorage, MemoryTileStorage } from './storage';
export type { TileStorage, TileRecord, TileConfig } from './types';

export interface Env {
  /** Tile store (KV binding). */
  TILE_KV: KVNamespace;
  /** Origin API token. Set with `wrangler secret put ORIGIN_TOKEN`; never put it in config files. */
  ORIGIN_TOKEN: string;
  /** e.g. https://api.example.com */
  ORIGIN_BASE_URL: string;
  /** Optional overrides (strings, as Worker vars are). */
  FRESH_SECONDS?: string;
  STALE_IF_ERROR_SECONDS?: string;
  JITTER_RATIO?: string;
  ORIGIN_TIMEOUT_MS?: string;
  MAX_ORIGIN_CONCURRENCY?: string;
  BACKOFF_SECONDS?: string;
  /** Comma-separated route ids; default is every route except `player`. */
  ENABLED_ROUTES?: string;
  LIST_FRESH_SECONDS?: string;
  LIST_STALE_IF_ERROR_SECONDS?: string;
  PLAYER_FRESH_SECONDS?: string;
  /** Non-secret key label; change it when ORIGIN_TOKEN is switched to another project. */
  CACHE_PREFIX?: string;
  /** Optional secret: when set, clients must send `Authorization: Bearer <CLIENT_TOKEN>`. */
  CLIENT_TOKEN?: string;
}

function num(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function configFromEnv(env: Env): TileConfig {
  return {
    originBaseUrl: env.ORIGIN_BASE_URL,
    freshSeconds: num(env.FRESH_SECONDS),
    staleIfErrorSeconds: num(env.STALE_IF_ERROR_SECONDS),
    defaultFreshSeconds: DEFAULT_FRESH_SECONDS,
    defaultStaleIfErrorSeconds: DEFAULT_STALE_IF_ERROR_SECONDS,
    jitterRatio: num(env.JITTER_RATIO) ?? 0.15,
    originTimeoutMs: num(env.ORIGIN_TIMEOUT_MS) ?? 5000,
    maxOriginConcurrency: num(env.MAX_ORIGIN_CONCURRENCY) ?? 20,
    backoffSeconds: num(env.BACKOFF_SECONDS) ?? 30,
    enabledRoutes: parseEnabledRoutes(env.ENABLED_ROUTES),
    listFreshSeconds: num(env.LIST_FRESH_SECONDS),
    listStaleIfErrorSeconds: num(env.LIST_STALE_IF_ERROR_SECONDS),
    playerFreshSeconds: num(env.PLAYER_FRESH_SECONDS),
    cachePrefix: env.CACHE_PREFIX || undefined,
    clientToken: env.CLIENT_TOKEN || undefined,
  };
}

// One proxy per isolate so coalescing, the concurrency cap and backoff are shared.
let proxy: TileProxy | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.ORIGIN_TOKEN || !env.ORIGIN_BASE_URL) {
      return new Response(JSON.stringify({ status: 500, code: 'misconfigured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/problem+json' },
      });
    }
    proxy ??= new TileProxy({
      storage: new KvTileStorage(env.TILE_KV),
      config: configFromEnv(env),
      token: env.ORIGIN_TOKEN,
      // Only event names and states are logged; never URLs, headers or the token.
      log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
    });
    return proxy.handle(request);
  },
};
