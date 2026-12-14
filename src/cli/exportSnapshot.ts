import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, runMigrations } from '../core/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.resolve(__dirname, '../../data/moose-snapshot.json');

async function main(): Promise<void> {
  const outPath = process.argv[2] ? path.resolve(process.cwd(), process.argv[2]) : DEFAULT_OUT;
  await runMigrations();

  const [subjectsRes, signalsRes, leadsRes, listingsRes] = await Promise.all([
    pool.query(`SELECT * FROM moose.subjects WHERE resolved_at IS NOT NULL ORDER BY name ASC`),
    pool.query(`SELECT * FROM moose.raw_signals`),
    pool.query(`SELECT * FROM moose.object_leads`),
    pool.query(`SELECT * FROM moose.resolved_listings`),
  ]);

  const snapshot = {
    version: 1,
    engine: 'moose',
    exportedAt: new Date().toISOString(),
    counts: {
      subjects: subjectsRes.rows.length,
      signals: signalsRes.rows.length,
      leads: leadsRes.rows.length,
      listings: listingsRes.rows.length,
    },
    subjects: subjectsRes.rows,
    signals: signalsRes.rows,
    leads: leadsRes.rows,
    listings: listingsRes.rows,
  };

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(snapshot, null, 2), 'utf8');
  console.log(
    `[moose] Exported ${snapshot.counts.subjects} subjects, ${snapshot.counts.leads} leads, ${snapshot.counts.listings} listings -> ${outPath}`,
  );
  await pool.end();
}

main().catch((err) => {
  console.error('[moose] snapshot:export failed:', err);
  process.exit(1);
});
