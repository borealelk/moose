import { Router } from 'express';
import { listBlueprints } from '../blueprints/index.js';
import { pool } from '../core/db.js';
import { enqueueSubjectDiscovery, promoteDiscoveries, type DiscoverSubjectInput } from '../core/queue.js';
import { wakeMooseWorker } from '../core/worker.js';

export const subjectsRouter = Router();

subjectsRouter.get('/blueprints', (_req, res) => {
  res.json({ blueprints: listBlueprints() });
});

subjectsRouter.post('/subjects/prioritize', async (req, res, next) => {
  try {
    const jobs = req.body?.jobs;
    if (!Array.isArray(jobs) || !jobs.length || jobs.length > 50 ||
        jobs.some(j => typeof j?.externalKey !== 'string' || !j.externalKey ||
          typeof j.webhookUrl !== 'string' || !j.webhookUrl ||
          !Number.isInteger(j.priority) || j.priority < 1 || j.priority > 100)) {
      res.status(400).json({ error: 'Expected 1–50 jobs with externalKey, webhookUrl and priority (1–100).' });
      return;
    }
    res.json({ promoted: await promoteDiscoveries(jobs) });
  } catch (err) { next(err); }
});

// Enqueue one subject or a batch of subjects for latent object discovery
subjectsRouter.post('/subjects/discover', async (req, res, next) => {
  try {
    const batch: DiscoverSubjectInput[] = Array.isArray(req.body?.subjects)
      ? req.body.subjects
      : req.body?.name
        ? [req.body as DiscoverSubjectInput]
        : [];

    if (batch.length === 0) {
      res.status(400).json({ error: 'Provide either { name, blueprint, ... } or { subjects: [...] }' });
      return;
    }

    const results = [];
    for (const item of batch.slice(0, 50)) {
      if (!item?.name) continue;
      const out = await enqueueSubjectDiscovery(item);
      results.push({
        id: out.subject.id,
        externalKey: out.subject.externalKey,
        blueprint: out.subject.blueprint,
        name: out.subject.name,
        enqueued: out.enqueued,
      });
    }

    wakeMooseWorker();
    res.json({
      ok: true,
      queued: results.filter((r) => r.enqueued).length,
      results,
    });
  } catch (err) {
    next(err);
  }
});

subjectsRouter.get('/subjects', async (req, res, next) => {
  try {
    const blueprint = String(req.query.blueprint ?? 'all');
    const q = String(req.query.q ?? '').trim();

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (blueprint !== 'all') {
      params.push(blueprint);
      clauses.push(`s.blueprint = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      clauses.push(`s.name ILIKE $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const rows = await pool.query(
      `
      SELECT
        s.id,
        s.blueprint,
        s.external_key AS "externalKey",
        s.name,
        s.harvested_at AS "harvestedAt",
        s.resolved_at AS "resolvedAt",
        j.status AS "jobStatus",
        j.stage AS "jobStage",
        (SELECT COUNT(*)::int FROM moose.raw_signals rs WHERE rs.subject_id = s.id) AS "signalsCount",
        (SELECT COUNT(*)::int FROM moose.object_leads ol WHERE ol.subject_id = s.id) AS "leadsCount",
        (SELECT COUNT(*)::int FROM moose.resolved_listings rl WHERE rl.subject_id = s.id) AS "listingsCount"
      FROM moose.subjects s
      LEFT JOIN moose.crawl_jobs j ON j.subject_id = s.id
      ${where}
      ORDER BY s.updated_at DESC
      LIMIT 200
      `,
      params,
    );

    res.json({ subjects: rows.rows });
  } catch (err) {
    next(err);
  }
});

subjectsRouter.get('/subjects/:externalKey', async (req, res, next) => {
  try {
    const key = decodeURIComponent(String(req.params.externalKey));
    const subjectRes = await pool.query(
      `
      SELECT
        id,
        blueprint,
        external_key AS "externalKey",
        name,
        context,
        enriched_metadata AS "enrichedMetadata",
        harvested_at AS "harvestedAt",
        resolved_at AS "resolvedAt"
      FROM moose.subjects
      WHERE external_key = $1 OR id::text = $1
      LIMIT 1
      `,
      [key],
    );

    if (subjectRes.rows.length === 0) {
      res.status(404).json({ error: 'Subject not found' });
      return;
    }

    const subject = subjectRes.rows[0];
    const [signalsRes, leadsRes, listingsRes, jobRes] = await Promise.all([
      pool.query(
        `
        SELECT source, signal_type AS "signalType", title, content, source_url AS "sourceUrl", fetched_at AS "fetchedAt"
        FROM moose.raw_signals
        WHERE subject_id = $1
        ORDER BY fetched_at DESC
        `,
        [subject.id],
      ),
      pool.query(
        `
        SELECT
          lead_key AS "leadKey", category, name, subtitle, why_it_matters AS "whyItMatters",
          associated_person AS "associatedPerson", search_query AS "searchQuery",
          preferred_resolver AS "preferredResolver", evidence_source AS "evidenceSource",
          evidence_url AS "evidenceUrl", confidence
        FROM moose.object_leads
        WHERE subject_id = $1
        ORDER BY confidence DESC, created_at DESC
        `,
        [subject.id],
      ),
      pool.query(
        `
        SELECT
          id, lead_key AS "leadKey", category, resolver, external_key AS "externalKey",
          title, subtitle, why_it_matters AS "whyItMatters", associated_person AS "associatedPerson",
          image_url AS "imageUrl", price_display AS "priceDisplay", currency,
          event_date AS "eventDate", venue_location AS "venueLocation",
          buy_url AS "buyUrl", cta_label AS "ctaLabel", quality_score::float AS "qualityScore",
          evidence_url AS "evidenceUrl", fetched_at AS "fetchedAt"
        FROM moose.resolved_listings
        WHERE subject_id = $1
        ORDER BY quality_score DESC, fetched_at DESC
        `,
        [subject.id],
      ),
      pool.query(
        `
        SELECT id::int AS id, status, stage, attempts, signals_found AS "signalsFound",
               leads_found AS "leadsFound", listings_found AS "listingsFound", last_error AS "lastError"
        FROM moose.crawl_jobs
        WHERE subject_id = $1
        `,
        [subject.id],
      ),
    ]);

    res.json({
      subject,
      job: jobRes.rows[0] ?? null,
      signals: signalsRes.rows,
      leads: leadsRes.rows,
      listings: listingsRes.rows,
    });
  } catch (err) {
    next(err);
  }
});

// Paginated read endpoint for subject stories/connections so webhooks stay thin.
subjectsRouter.get('/subjects/:externalKey/connections', async (req, res, next) => {
  try {
    const key = decodeURIComponent(String(req.params.externalKey));
    const cursor = Math.max(0, Number.parseInt(String(req.query.cursor ?? '0'), 10) || 0);
    const rawLimit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const limit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 50));

    const subjectRes = await pool.query(
      `SELECT external_key AS "externalKey", enriched_metadata AS "enrichedMetadata"
       FROM moose.subjects
       WHERE external_key = $1 OR id::text = $1
       LIMIT 1`,
      [key],
    );
    if (subjectRes.rows.length === 0) {
      res.status(404).json({ error: 'Subject not found' });
      return;
    }

    const row = subjectRes.rows[0];
    const all = Array.isArray(row.enrichedMetadata?.connections) ? row.enrichedMetadata.connections : [];
    const items = all.slice(cursor, cursor + limit);
    const nextCursor = cursor + items.length < all.length ? String(cursor + items.length) : null;
    res.json({ externalKey: row.externalKey, total: all.length, items, nextCursor });
  } catch (err) {
    next(err);
  }
});

// Human feedback endpoint for training future Relevance Classifiers (e.g. from Save / Hide actions)
subjectsRouter.post('/listings/:listingId/label', async (req, res, next) => {
  try {
    const label = String(req.body?.label ?? '');
    if (!['approved', 'rejected', 'unreviewed'].includes(label)) {
      res.status(400).json({ error: 'label must be approved, rejected, or unreviewed' });
      return;
    }

    const updated = await pool.query(
      `
      UPDATE moose.resolved_listings
      SET relevance_label = $1
      WHERE id = $2
      RETURNING id, relevance_label AS "relevanceLabel"
      `,
      [label, req.params.listingId],
    );

    if (updated.rows.length === 0) {
      res.status(404).json({ error: 'Listing not found' });
      return;
    }

    res.json({ ok: true, listing: updated.rows[0] });
  } catch (err) {
    next(err);
  }
});
