import { randomUUID } from 'node:crypto';
import { pool } from './db.js';
import type { ProviderRate } from './providerRate.js';

// No database connection is retained during network I/O. One expiring
// lease per provider also limits half-open recovery to one probe.
export async function reserveProvider(provider: string, rate: ProviderRate, background: boolean, timeoutMs: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO moose.provider_budgets(provider) VALUES($1) ON CONFLICT DO NOTHING', [provider]);
    const { rows: [row] } = await client.query(`
      SELECT state, lease_until FROM moose.provider_budgets WHERE provider=$1 FOR UPDATE`, [provider]);
    const { rows: [clock] } = await client.query(`
      SELECT clock_timestamp() AS stamp, (SELECT count(*)::int FROM
        (SELECT 1 FROM moose.crawl_jobs WHERE NOT background AND
          (status='processing' OR (status='pending' AND next_run_at<=now())) LIMIT 3) demand) AS active`);
    const now = clock.stamp.getTime();
    rate.restore(row.state);
    rate.setDemand(clock.active);
    const snapshot = rate.snapshot(now, background);
    const busy = row.lease_until?.getTime() > now;
    if (busy || snapshot.waitMs > 0) {
      await client.query('COMMIT');
      return { waitMs: Math.max(busy ? 150 : 0, snapshot.waitMs), lease: null };
    }
    const lease = randomUUID();
    rate.start(now, background);
    await client.query(`UPDATE moose.provider_budgets SET state=$2::jsonb,lease=$3,
      lease_until=clock_timestamp()+($4::int * interval '1 millisecond') WHERE provider=$1`,
      [provider, JSON.stringify(rate.state()), lease, timeoutMs + 5000]);
    await client.query('COMMIT');
    return { waitMs: 0, lease };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

export async function releaseProvider(provider: string, rate: ProviderRate, lease: string) {
  await pool.query(`UPDATE moose.provider_budgets SET state=$2::jsonb, lease=NULL, lease_until=NULL
    WHERE provider=$1 AND lease=$3`, [provider, JSON.stringify(rate.state()), lease]);
}
