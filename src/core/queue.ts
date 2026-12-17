import { EventEmitter } from 'node:events';
import { pool } from './db.js';
import type { SubjectRecord } from './types.js';

export interface MooseJobEvent {
  jobId: number;
  subjectId: string;
  externalKey: string;
  blueprint: string;
  name: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  stage: string;
  signalsFound?: number;
  leadsFound?: number;
  listingsFound?: number;
  error?: string | null;
  timestamp: string;
}

class MooseEventBus extends EventEmitter {
  emitJob(payload: MooseJobEvent): void {
    this.emit('job:update', payload);
  }
  emitQueueChanged(): void {
    this.emit('queue:changed');
  }
}

export const mooseEvents = new MooseEventBus();
mooseEvents.setMaxListeners(100);

export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export interface DiscoverSubjectInput {
  blueprint?: string;
  externalKey?: string;
  name: string;
  context?: Record<string, unknown>;
  priority?: number;
  webhookUrl?: string | null;
  force?: boolean;
}

export async function enqueueSubjectDiscovery(
  input: DiscoverSubjectInput,
): Promise<{ subject: SubjectRecord; enqueued: boolean }> {
  const blueprint = input.blueprint?.trim() || 'generic';
  const name = input.name.trim();
  const norm = normalizeName(name);
  const externalKey = input.externalKey?.trim() || `${blueprint}:${norm}`;
  const priority = Math.max(1, Math.min(100, Math.round(input.priority ?? 50)));
  const force = Boolean(input.force);

  const upsertSubject = await pool.query(
    `
    INSERT INTO moose.subjects (blueprint, external_key, name, normalized_name, context, updated_at)
    VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
    ON CONFLICT (external_key)
    DO UPDATE SET
      name = EXCLUDED.name,
      normalized_name = EXCLUDED.normalized_name,
      context = moose.subjects.context || EXCLUDED.context,
      updated_at = NOW()
    RETURNING
      id,
      blueprint,
      external_key AS "externalKey",
      name,
      normalized_name AS "normalizedName",
      context,
      enriched_metadata AS "enrichedMetadata",
      harvested_at AS "harvestedAt",
      resolved_at AS "resolvedAt"
    `,
    [blueprint, externalKey, name, norm, JSON.stringify(input.context ?? {})],
  );

  const subject = upsertSubject.rows[0] as SubjectRecord;

  if (!force && subject.resolvedAt) {
    const ageMs = Date.now() - new Date(subject.resolvedAt).getTime();
    if (ageMs < 24 * 60 * 60 * 1000) {
      return { subject, enqueued: false };
    }
  }

  await pool.query(
    `
    INSERT INTO moose.crawl_jobs (
      subject_id, status, priority, stage, attempts, max_attempts, webhook_url, next_run_at, updated_at
    )
    VALUES ($1, 'pending', $2, 'queued', 0, 4, $3, NOW(), NOW())
    ON CONFLICT (subject_id)
    DO UPDATE SET
      background = CASE WHEN $4 OR moose.crawl_jobs.status IN ('completed','failed') THEN FALSE ELSE moose.crawl_jobs.background END,
      catalog_retries = CASE WHEN $4 OR moose.crawl_jobs.status IN ('completed','failed') THEN '{}'::jsonb ELSE moose.crawl_jobs.catalog_retries END,
      research_pass = CASE WHEN $4 OR moose.crawl_jobs.status IN ('completed','failed') THEN 0 ELSE moose.crawl_jobs.research_pass END,
      generation = CASE WHEN $4 OR moose.crawl_jobs.status IN ('completed','failed') THEN gen_random_uuid() ELSE moose.crawl_jobs.generation END,
      priority = CASE WHEN moose.crawl_jobs.status IN ('completed','failed') OR
        ($4 AND moose.crawl_jobs.webhook_url IS DISTINCT FROM EXCLUDED.webhook_url)
        THEN EXCLUDED.priority ELSE GREATEST(moose.crawl_jobs.priority, EXCLUDED.priority) END,
      webhook_url = COALESCE(EXCLUDED.webhook_url, moose.crawl_jobs.webhook_url),
      status = CASE
        WHEN $4::boolean OR moose.crawl_jobs.status IN ('completed', 'failed') THEN 'pending'
        ELSE moose.crawl_jobs.status
      END,
      stage = CASE
        WHEN $4::boolean OR moose.crawl_jobs.status IN ('completed', 'failed') THEN 'queued'
        ELSE moose.crawl_jobs.stage
      END,
      attempts = CASE
        WHEN $4::boolean OR moose.crawl_jobs.status IN ('completed', 'failed') THEN 0
        ELSE moose.crawl_jobs.attempts
      END,
      next_run_at = CASE
        WHEN $4::boolean OR moose.crawl_jobs.status IN ('completed', 'failed') THEN NOW()
        ELSE moose.crawl_jobs.next_run_at
      END,
      last_error = CASE
        WHEN $4::boolean OR moose.crawl_jobs.status IN ('completed', 'failed') THEN NULL
        ELSE moose.crawl_jobs.last_error
      END,
      updated_at = NOW()
    `,
    [subject.id, priority, input.webhookUrl ?? null, force],
  );

  mooseEvents.emitQueueChanged();
  return { subject, enqueued: true };
}

// Match both subject and callback so a late promotion cannot affect a newer
// dispatch. Never change lease, retry deadlines, progress or callback state.
export async function promoteDiscoveries(jobs: { externalKey: string; webhookUrl: string; priority: number }[]) {
  const result = await pool.query(`
    WITH boosts AS (
      SELECT "externalKey", "webhookUrl", MAX(priority) AS priority
      FROM jsonb_to_recordset($1::jsonb) AS b("externalKey" text, "webhookUrl" text, priority int)
      GROUP BY "externalKey", "webhookUrl"
    )
    UPDATE moose.crawl_jobs j SET priority = b.priority
    FROM boosts b JOIN moose.subjects s ON s.external_key = b."externalKey"
    WHERE j.subject_id = s.id AND j.webhook_url = b."webhookUrl"
      AND j.status IN ('pending','processing') AND j.priority < b.priority
  `, [JSON.stringify(jobs)]);
  if (result.rowCount) mooseEvents.emitQueueChanged();
  return result.rowCount ?? 0;
}
