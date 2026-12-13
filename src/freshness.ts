import type { TileConfig } from './types';

export interface FreshnessHint {
  maxAge?: number;
  staleIfError?: number;
}

/** Parses `X-Tile-Freshness: max-age=N, stale-if-error=M`. Ignores junk. */
export function parseFreshnessHint(header: string | null): FreshnessHint {
  const hint: FreshnessHint = {};
  if (!header) return hint;
  for (const part of header.split(',')) {
    const [name, value] = part.trim().split('=');
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) continue;
    if (name?.toLowerCase() === 'max-age') hint.maxAge = Math.floor(n);
    else if (name?.toLowerCase() === 'stale-if-error') hint.staleIfError = Math.floor(n);
  }
  return hint;
}

/** Worker config overrides the origin hint; the hint overrides built-in defaults. */
export function resolveLifetimes(
  hint: FreshnessHint,
  config: TileConfig,
  kind: 'tile' | 'list' = 'tile',
): { freshSeconds: number; staleIfErrorSeconds: number } {
  const list = kind === 'list';
  return {
    freshSeconds: (list ? config.listFreshSeconds : undefined) ?? config.freshSeconds ?? hint.maxAge ?? config.defaultFreshSeconds,
    staleIfErrorSeconds:
      (list ? config.listStaleIfErrorSeconds : undefined) ??
      config.staleIfErrorSeconds ??
      hint.staleIfError ??
      config.defaultStaleIfErrorSeconds,
  };
}

/**
 * Spreads expiry by +/- `ratio` so tiles stored together do not all expire
 * together. `random` is injectable (0..1) for deterministic tests.
 */
export function jitteredLifetimeMs(freshSeconds: number, ratio: number, random: () => number): number {
  const factor = 1 + (random() * 2 - 1) * ratio;
  return Math.round(freshSeconds * 1000 * factor);
}
