import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, runMigrations } from '../core/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../../data/datasets');

/**
 * Exports two clean ML training datasets from Moose's non-Spotify open-signal tables:
 *   1. extractor.jsonl            — ChatML/Unsloth pairs: (raw_signals -> verified object_leads)
 *   2. relevance-classifier.jsonl — Classification pairs: (lead + listing -> approved/rejected)
 */
async function main(): Promise<void> {
  await runMigrations();
  await fs.mkdir(OUT_DIR, { recursive: true });

  const subjectsRes = await pool.query(`
    SELECT id, blueprint, name
    FROM moose.subjects
    WHERE resolved_at IS NOT NULL
    ORDER BY name ASC
  `);

  const extractorLines: string[] = [];
  const classifierLines: string[] = [];

  for (const subject of subjectsRes.rows as Array<{ id: string; blueprint: string; name: string }>) {
    const [signalsRes, leadsRes, listingsRes] = await Promise.all([
      pool.query(
        `SELECT source, signal_type, title, content, source_url FROM moose.raw_signals WHERE subject_id = $1`,
        [subject.id],
      ),
      pool.query(
        `
        SELECT
          lead_key, category, name, subtitle, why_it_matters, associated_person,
          search_query, preferred_resolver, evidence_url
        FROM moose.object_leads
        WHERE subject_id = $1
        ORDER BY confidence DESC
        `,
        [subject.id],
      ),
      pool.query(
        `
        SELECT
          lead_key, category, resolver, title, subtitle, why_it_matters,
          associated_person, price_display, buy_url, quality_score::float AS quality_score,
          relevance_label, metadata
        FROM moose.resolved_listings
        WHERE subject_id = $1
        `,
        [subject.id],
      ),
    ]);

    // 1. Extractor ChatML training example
    if (signalsRes.rows.length > 0 && leadsRes.rows.length > 0) {
      const evidenceDigest = signalsRes.rows
        .slice(0, 10)
        .map(
          (s, i) =>
            `[${i + 1}] (${s.source}/${s.signal_type}) ${s.title}\n${String(s.content).slice(0, 500)}`,
        )
        .join('\n\n');

      const targetItems = leadsRes.rows.map((l) => ({
        category: l.category,
        name: l.name,
        subtitle: l.subtitle,
        whyItMatters: l.why_it_matters,
        associatedPerson: l.associated_person,
        searchQuery: l.search_query,
        preferredResolver: l.preferred_resolver,
        evidenceUrl: l.evidence_url,
      }));

      extractorLines.push(
        JSON.stringify({
          messages: [
            {
              role: 'system',
              content:
                'You are Moose, a latent-object discovery engine that extracts specific, verifiable physical items from unstructured cultural evidence. Return JSON with an "items" array.',
            },
            {
              role: 'user',
              content: `Subject: "${subject.name}" (blueprint: ${subject.blueprint})\n\nEvidence:\n${evidenceDigest}`,
            },
            {
              role: 'assistant',
              content: JSON.stringify({ items: targetItems }),
            },
          ],
        }),
      );
    }

    // 2. Relevance Classifier training examples
    const leadsByKey = new Map(leadsRes.rows.map((l) => [l.lead_key as string, l]));
    for (const item of listingsRes.rows) {
      const lead = item.lead_key ? leadsByKey.get(item.lead_key as string) ?? null : null;
      classifierLines.push(
        JSON.stringify({
          subject: subject.name,
          blueprint: subject.blueprint,
          lead: lead
            ? { name: lead.name, category: lead.category, searchQuery: lead.search_query }
            : null,
          listing: {
            title: item.title,
            subtitle: item.subtitle,
            category: item.category,
            resolver: item.resolver,
            priceDisplay: item.price_display,
            associatedPerson: item.associated_person,
            qualityScore: item.quality_score,
            reasons: item.metadata?.relevanceReasons ?? [],
          },
          label: item.relevance_label,
        }),
      );
    }
  }

  const extractorPath = path.join(OUT_DIR, 'extractor.jsonl');
  const classifierPath = path.join(OUT_DIR, 'relevance-classifier.jsonl');

  await fs.writeFile(extractorPath, extractorLines.join('\n') + (extractorLines.length ? '\n' : ''), 'utf8');
  await fs.writeFile(
    classifierPath,
    classifierLines.join('\n') + (classifierLines.length ? '\n' : ''),
    'utf8',
  );

  console.log(`[moose] Exported ${extractorLines.length} extractor examples -> ${extractorPath}`);
  console.log(
    `[moose] Exported ${classifierLines.length} relevance classifier examples -> ${classifierPath}`,
  );
  await pool.end();
}

main().catch((err) => {
  console.error('[moose] dataset:export failed:', err);
  process.exit(1);
});
