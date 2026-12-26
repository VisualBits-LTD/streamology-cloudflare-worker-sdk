import { TileProxy } from './proxy';
import { parseEnabledRoutes } from './routes';
import { KvTileStorage } from './storage';
import {
  DEFAULT_FRESH_SECONDS,
  DEFAULT_STALE_IF_ERROR_SECONDS,
  type AuthMode,
  type TileConfig,
} from './types';

export { TileProxy, extractProjectUuid, MAX_ORIGIN_BODY_BYTES, MAX_BACKOFF_ENTRIES } from './proxy';
export { hashToken } from './cache-key';
export { KvTileStorage, MemoryTileStorage } from './storage';
export type { TileStorage, TileRecord, TileConfig } from './types';

export interface Env {
  /** Tile store (KV binding). */
  TILE_KV: KVNamespace;
  /** Origin mode only: origin API token. Set with `wrangler secret put ORIGIN_TOKEN`; never put it in config files. */
  ORIGIN_TOKEN?: string;
  /** `origin` (default): one server-held token. `player`: each browser sends its own token, which is forwarded. */
  AUTH_MODE?: string;
  /** Comma-separated browser origins allowed to call the Worker (exact match, or `*`). Default: none. */
  ALLOWED_ORIGINS?: string;
  /** Player mode: cap on unseen tokens sent to the origin per second per isolate (default 20). */
  MAX_NEW_TOKENS_PER_SECOND?: string;
  /** e.g. https://api.example.com */
  ORIGIN_BASE_URL: string;
  /** Optional overrides (strings, as Worker vars are). */
  FRESH_SECONDS?: string;
  STALE_IF_ERROR_SECONDS?: string;
  JITTER_RATIO?: string;
  ORIGIN_TIMEOUT_MS?: string;
  MAX_ORIGIN_CONCURRENCY?: string;
  BACKOFF_SECONDS?: string;
  /** Comma-separated route ids; default depends on AUTH_MODE (player-only routes need `player`). */
  ENABLED_ROUTES?: string;
  LIST_FRESH_SECONDS?: string;
  LIST_STALE_IF_ERROR_SECONDS?: string;
  /** `/api/v2/player/config` lifetime; default is the origin's max-age, else 60. */
  PLAYER_CONFIG_FRESH_SECONDS?: string;
  /** Non-secret key label; change it when ORIGIN_TOKEN is switched to another project. */
  CACHE_PREFIX?: string;
  /** Origin mode only: when set, clients must send `Authorization: Bearer <CLIENT_TOKEN>`. */
  CLIENT_TOKEN?: string;
}

function num(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function authModeFromEnv(env: Env): AuthMode | undefined {
  const mode = (env.AUTH_MODE || 'origin').trim().toLowerCase();
  return mode === 'origin' || mode === 'player' ? mode : undefined;
}

export function configFromEnv(env: Env): TileConfig {
  const authMode = authModeFromEnv(env) ?? 'origin';
  return {
    authMode,
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    maxNewTokensPerSecond: num(env.MAX_NEW_TOKENS_PER_SECOND),
    originBaseUrl: env.ORIGIN_BASE_URL,
    freshSeconds: num(env.FRESH_SECONDS),
    staleIfErrorSeconds: num(env.STALE_IF_ERROR_SECONDS),
    defaultFreshSeconds: DEFAULT_FRESH_SECONDS,
    defaultStaleIfErrorSeconds: DEFAULT_STALE_IF_ERROR_SECONDS,
    jitterRatio: num(env.JITTER_RATIO) ?? 0.15,
    originTimeoutMs: num(env.ORIGIN_TIMEOUT_MS) ?? 5000,
    maxOriginConcurrency: num(env.MAX_ORIGIN_CONCURRENCY) ?? 20,
    backoffSeconds: num(env.BACKOFF_SECONDS) ?? 30,
    enabledRoutes: parseEnabledRoutes(env.ENABLED_ROUTES, authMode),
    listFreshSeconds: num(env.LIST_FRESH_SECONDS),
    listStaleIfErrorSeconds: num(env.LIST_STALE_IF_ERROR_SECONDS),
    playerConfigFreshSeconds: num(env.PLAYER_CONFIG_FRESH_SECONDS),
    cachePrefix: env.CACHE_PREFIX || undefined,
    clientToken: env.CLIENT_TOKEN || undefined,
  };
}

// One proxy per isolate so coalescing, the concurrency cap and backoff are shared.
let proxy: TileProxy | undefined;

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const mode = authModeFromEnv(env);
    // Player mode forwards each caller's own token, so a server-held token or client gate would be a
    // contradictory setup; refuse it rather than guess which one was meant.
    const misconfigured =
      !mode ||
      !env.ORIGIN_BASE_URL ||
      (mode === 'origin' && !env.ORIGIN_TOKEN) ||
      (mode === 'player' && (env.ORIGIN_TOKEN || env.CLIENT_TOKEN));
    if (misconfigured) {
      return new Response(JSON.stringify({ status: 500, code: 'misconfigured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/problem+json' },
      });
    }
    proxy ??= new TileProxy({
      storage: new KvTileStorage(env.TILE_KV),
      config: configFromEnv(env),
      token: env.ORIGIN_TOKEN,
      // Layouts share the tile namespace; their keys all start with `viewer-layouts:`.
      layoutKv: env.TILE_KV,
      // Only event names and states are logged; never URLs, headers or the token.
      log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
    });
    return proxy.handle(request, ctx ? (p) => ctx.waitUntil(p) : undefined);
  },
};
