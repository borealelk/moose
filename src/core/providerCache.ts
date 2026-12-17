import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

// Public JSON resources only. The caller owns the resource identity, schema version,
// validation and lifetime. Entries survive subject refreshes and worker restarts.
export class ProviderCache {
  private pending = new Map<string, Promise<unknown>>();
  readonly stats = { hits: 0, misses: 0, joined: 0, writes: 0, errors: 0 };

  constructor(private db: Pick<Pool, 'query'>) {}

  async get<T>(provider: string, resource: string, ttlMs: number,
    load: () => Promise<T>, valid: (value: unknown) => boolean): Promise<T> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return load();
    const key = createHash('sha256').update(resource).digest('hex');
    const id = provider + ':' + key;
    const existing = this.pending.get(id);
    if (existing) {
      this.stats.joined++;
      return existing as Promise<T>;
    }
    const read = async () => {
      try {
        const { rows } = await this.db.query(
          `SELECT value FROM moose.provider_cache WHERE provider=$1 AND resource=$2
           AND expires_at > now() AND fetched_at > now() - $3 * interval '1 millisecond'`, [provider, key, ttlMs]);
        if (rows.length && valid(rows[0].value)) {
          this.stats.hits++;
          return rows[0].value as T;
        }
      } catch { this.stats.errors++; }
      this.stats.misses++;
      const value = await load();
      if (!valid(value)) return value;
      try {
        await this.db.query(
          `INSERT INTO moose.provider_cache(provider,resource,value,expires_at)
           VALUES ($1,$2,$3,now() + $4 * interval '1 millisecond')
           ON CONFLICT(provider,resource) DO UPDATE SET value=excluded.value,
             fetched_at=excluded.fetched_at, expires_at=excluded.expires_at`,
          [provider, key, JSON.stringify(value), ttlMs]);
        this.stats.writes++;
      } catch { this.stats.errors++; }
      return value;
    };
    this.pending.set(id, read());
    try { return await this.pending.get(id) as T; }
    finally { this.pending.delete(id); }
  }
}
