import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, runMigrations } from '../core/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_IN = path.resolve(__dirname, '../../data/moose-snapshot.json');

async function main(): Promise<void> {
  const inPath = process.argv[2] ? path.resolve(process.cwd(), process.argv[2]) : DEFAULT_IN;
  await runMigrations();

  const raw = await fs.readFile(inPath, 'utf8');
  const snap = JSON.parse(raw) as {
    subjects: Array<Record<string, unknown>>;
    signals: Array<Record<string, unknown>>;
    leads: Array<Record<string, unknown>>;
    listings: Array<Record<string, unknown>>;
  };

  const idMap = new Map<string, string>();

  for (const s of snap.subjects ?? []) {
    const res = await pool.query(
      `
      INSERT INTO moose.subjects (
        blueprint, external_key, name, normalized_name, context, enriched_metadata, harvested_at, resolved_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, NOW())
      ON CONFLICT (external_key)
      DO UPDATE SET
        name = EXCLUDED.name,
        enriched_metadata = EXCLUDED.enriched_metadata,
        harvested_at = COALESCE(EXCLUDED.harvested_at, moose.subjects.harvested_at),
        resolved_at = COALESCE(EXCLUDED.resolved_at, moose.subjects.resolved_at),
        updated_at = NOW()
      RETURNING id
      `,
      [
        s.blueprint,
        s.external_key,
        s.name,
        s.normalized_name,
        JSON.stringify(s.context ?? {}),
        JSON.stringify(s.enriched_metadata ?? {}),
        s.harvested_at,
        s.resolved_at,
      ],
    );
    idMap.set(String(s.id), res.rows[0].id as string);
  }

  for (const l of snap.leads ?? []) {
    const sid = idMap.get(String(l.subject_id));
    if (!sid) continue;
    await pool.query(
      `
      INSERT INTO moose.object_leads (
        subject_id, category, lead_key, name, subtitle, why_it_matters, associated_person,
        search_query, preferred_resolver, evidence_source, evidence_url, confidence, metadata, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, NOW())
      ON CONFLICT (subject_id, lead_key) DO NOTHING
      `,
      [
        sid,
        l.category,
        l.lead_key,
        l.name,
        l.subtitle,
        l.why_it_matters,
        l.associated_person,
        l.search_query,
        l.preferred_resolver,
        l.evidence_source,
        l.evidence_url,
        l.confidence,
        JSON.stringify(l.metadata ?? {}),
      ],
    );
  }

  let listingCount = 0;
  for (const item of snap.listings ?? []) {
    const sid = idMap.get(String(item.subject_id));
    if (!sid) continue;
    await pool.query(
      `
      INSERT INTO moose.resolved_listings (
        subject_id, lead_key, category, resolver, external_key, title, subtitle,
        why_it_matters, associated_person, image_url, price_display, currency,
        event_date, venue_location, buy_url, cta_label, quality_score, evidence_url,
        metadata, fetched_at, expires_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12,
        $13, $14, $15, $16, $17, $18,
        $19::jsonb, COALESCE($20::timestamptz, NOW()), $21::timestamptz
      )
      ON CONFLICT (subject_id, resolver, external_key) DO NOTHING
      `,
      [
        sid,
        item.lead_key,
        item.category,
        item.resolver,
        item.external_key,
        item.title,
        item.subtitle,
        item.why_it_matters,
        item.associated_person,
        item.image_url,
        item.price_display,
        item.currency,
        item.event_date,
        item.venue_location,
        item.buy_url,
        item.cta_label,
        item.quality_score,
        item.evidence_url,
        JSON.stringify(item.metadata ?? {}),
        item.fetched_at,
        item.expires_at,
      ],
    );
    listingCount += 1;
  }

  console.log(`[moose] Imported ${idMap.size} subjects and ${listingCount} listings from ${inPath}`);
  await pool.end();
}

main().catch((err) => {
  console.error('[moose] snapshot:import failed:', err);
  process.exit(1);
});
