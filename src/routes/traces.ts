import { Router } from 'express';
import { providerRates } from '../core/rateLimiter.js';
import { pool } from '../core/db.js';

export const tracesRouter = Router();

tracesRouter.get('/rates', async (_req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ providers: await providerRates() }); }
  catch (err) { next(err); }
});

tracesRouter.get('/traces', async (req, res, next) => {
  try {
    const provider = String(req.query.provider ?? 'all');
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (provider !== 'all') {
      params.push(provider);
      clauses.push(`provider = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const rows = await pool.query(
      `
      SELECT
        id::int AS id,
        provider,
        subject_id AS "subjectId",
        subject_name AS "subjectName",
        method,
        url,
        in_flight AS "inFlight",
        status_code AS "statusCode",
        ok,
        duration_ms AS "durationMs",
        request_headers AS "requestHeaders",
        response_headers AS "responseHeaders",
        response_preview AS "responsePreview",
        error_message AS "errorMessage",
        created_at AS "createdAt"
      FROM moose.http_traces
      ${where}
      ORDER BY id DESC
      LIMIT 150
      `,
      params,
    );

    res.json({ traces: rows.rows });
  } catch (err) {
    next(err);
  }
});

tracesRouter.delete('/traces', async (_req, res, next) => {
  try {
    await pool.query(`TRUNCATE TABLE moose.http_traces`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
