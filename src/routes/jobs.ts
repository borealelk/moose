import { Router } from 'express';
import { pool } from '../core/db.js';
import { mooseEvents, type MooseJobEvent } from '../core/queue.js';
import { wakeMooseWorker } from '../core/worker.js';

export const jobsRouter = Router();

jobsRouter.get('/jobs', async (req, res, next) => {
  try {
    const status = String(req.query.status ?? 'all');
    const valid = new Set(['pending', 'processing', 'completed', 'failed']);
    const hasFilter = valid.has(status);

    const [jobsRes, countsRes] = await Promise.all([
      pool.query(
        `
        SELECT
          j.id::int AS id,
          j.subject_id AS "subjectId",
          s.blueprint,
          s.external_key AS "externalKey",
          s.name,
          j.status,
          j.priority,
          j.stage,
          j.attempts,
          j.max_attempts AS "maxAttempts",
          j.signals_found AS "signalsFound",
          j.leads_found AS "leadsFound",
          j.listings_found AS "listingsFound",
          j.last_error AS "lastError",
          j.next_run_at AS "nextRunAt",
          j.updated_at AS "updatedAt"
        FROM moose.crawl_jobs j
        JOIN moose.subjects s ON s.id = j.subject_id
        ${hasFilter ? 'WHERE j.status = $1' : ''}
        ORDER BY
          CASE j.status WHEN 'processing' THEN 0 WHEN 'pending' THEN 1 WHEN 'failed' THEN 2 ELSE 3 END,
          j.priority DESC,
          j.updated_at DESC
        LIMIT 200
        `,
        hasFilter ? [status] : [],
      ),
      pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'processing')::int AS processing,
          COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM moose.crawl_jobs
      `),
    ]);

    res.json({ counts: countsRes.rows[0], jobs: jobsRes.rows });
  } catch (err) {
    next(err);
  }
});

jobsRouter.post('/jobs/retry-failed', async (_req, res, next) => {
  try {
    const updated = await pool.query(`
      UPDATE moose.crawl_jobs
      SET status = 'pending', stage = 'queued', attempts = 0, last_error = NULL,
          locked_at = NULL, next_run_at = NOW(), updated_at = NOW()
      WHERE status = 'failed'
      RETURNING id
    `);
    if (updated.rows.length > 0) wakeMooseWorker();
    res.json({ ok: true, retried: updated.rows.length });
  } catch (err) {
    next(err);
  }
});

// Live SSE event stream for consuming apps or dev dashboards
jobsRouter.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const onJob = (payload: MooseJobEvent) => {
    if (!res.writableEnded) {
      res.write(`event: job:update\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  };

  mooseEvents.on('job:update', onJob);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': heartbeat\n\n');
  }, 25_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    mooseEvents.off('job:update', onJob);
  });
});
