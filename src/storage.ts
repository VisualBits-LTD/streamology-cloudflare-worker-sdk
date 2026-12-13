import type { TileRecord, TileStorage } from './types';

/** Default backend: Workers KV (cheapest reads). One JSON value per tile. */
export class KvTileStorage implements TileStorage {
  constructor(private readonly kv: KVNamespace) {}

  async get(key: string): Promise<TileRecord | null> {
    const record = await this.kv.get<TileRecord>(key, 'json');
    return record ?? null;
  }

  async put(key: string, record: TileRecord, ttlSeconds: number): Promise<void> {
    // KV rejects expirationTtl below 60s; entries past staleUntil are treated
    // as misses anyway, so the TTL only reclaims space.
    await this.kv.put(key, JSON.stringify(record), { expirationTtl: Math.max(60, Math.ceil(ttlSeconds)) });
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}

/** In-memory backend for tests and local experiments. */
export class MemoryTileStorage implements TileStorage {
  readonly map = new Map<string, TileRecord>();
  reads = 0;
  writes = 0;

  async get(key: string): Promise<TileRecord | null> {
    this.reads++;
    return this.map.get(key) ?? null;
  }

  async put(key: string, record: TileRecord): Promise<void> {
    this.writes++;
    this.map.set(key, record);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}
