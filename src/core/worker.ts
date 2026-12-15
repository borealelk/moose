import { webhookHeaders } from './webhook.js';
import { getBlueprint } from '../blueprints/index.js';
import { runRelevancePipeline } from '../classifiers/relevanceFilter.js';
import { extractLatentObjectLeads } from '../extractors/latentExtractor.js';
import { harvestMusicBrainz } from '../harvesters/musicbrainz.js';
import { harvestRedditSignals } from '../harvesters/reddit.js';
import { harvestShopifyStore } from '../harvesters/shopify.js';
import { harvestWikipedia } from '../harvesters/wikipedia.js';
import { harvestYouTubeSignals } from '../harvesters/youtube.js';
import { reconcileListings } from '../reconcilers/entityReconciler.js';
import { resolveMarketplaceLead } from '../resolvers/marketplace.js';
import { resolveReverbGearLead } from '../resolvers/reverb.js';
import { resolveLiveShows } from '../resolvers/shows.js';
import { resolveVinylListings } from '../resolvers/vinyl.js';
import { pool } from './db.js';
import { mooseEvents } from './queue.js';
import { politeFetch } from './rateLimiter.js';
import type {
  HarvesterResult,
  RawSignalInput,
  ResolvedListingInput,
  SubjectRecord,
} from './types.js';

const JOB_WATCHDOG_MS = 90_000;
const STALE_LOCK_SECONDS = 120;
const IDLE_POLL_MS = 3500;
const INTER_JOB_PAUSE_MS = 900;

interface ClaimedCrawlJob {
  id: number;
  subject_id: string;
  attempts: number;
  max_attempts: number;
  webhook_url: string | null;
  subject: SubjectRecord;
}

let started = false;
let stopping = false;
let wakeFn: (() => void) | null = null;

export function wakeMooseWorker(): void {
  if (wakeFn) {
    const fn = wakeFn;
    wakeFn = null;
    fn();
  }
}

function sleepOrWake(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      wakeFn = null;
      resolve();
    }, ms);
    wakeFn = () => {
      clearTimeout(t);
      resolve();
    };
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

async function claimNextJob(): Promise<ClaimedCrawlJob | null> {
  await pool.query(
    `
    UPDATE moose.crawl_jobs
    SET
      status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
      stage = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
      locked_at = NULL,
      next_run_at = NOW(),
      updated_at = NOW()
    WHERE status = 'processing'
      AND locked_at < NOW() - ($1 || ' seconds')::interval
    `,
    [String(STALE_LOCK_SECONDS)],
  );

  const res = await pool.query(`
    WITH next_job AS (
      SELECT id
      FROM moose.crawl_jobs
      WHERE status = 'pending' AND next_run_at <= NOW()
      ORDER BY priority DESC, created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    ),
    updated AS (
      UPDATE moose.crawl_jobs j
      SET
        status = 'processing',
        stage = 'harvesting',
        attempts = j.attempts + 1,
        locked_at = NOW(),
        started_at = NOW(),
        last_error = NULL,
        updated_at = NOW()
      FROM next_job
      WHERE j.id = next_job.id
      RETURNING j.id, j.subject_id, j.attempts, j.max_attempts, j.webhook_url
    )
    SELECT
      u.id::int AS id,
      u.subject_id,
      u.attempts,
      u.max_attempts,
      u.webhook_url,
      s.blueprint,
      s.external_key AS "externalKey",
      s.name,
      s.normalized_name AS "normalizedName",
      s.context,
      s.enriched_metadata AS "enrichedMetadata",
      s.harvested_at AS "harvestedAt",
      s.resolved_at AS "resolvedAt"
    FROM updated u
    JOIN moose.subjects s ON s.id = u.subject_id
  `);

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    subject_id: row.subject_id,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
    webhook_url: row.webhook_url,
    subject: {
      id: row.subject_id,
      blueprint: row.blueprint,
      externalKey: row.externalKey,
      name: row.name,
      normalizedName: row.normalizedName,
      context: row.context ?? {},
      enrichedMetadata: row.enrichedMetadata ?? {},
      harvestedAt: row.harvestedAt,
      resolvedAt: row.resolvedAt,
    },
  };
}

async function setStage(job: ClaimedCrawlJob, stage: string): Promise<void> {
  await pool.query(
    `UPDATE moose.crawl_jobs SET stage = $1, locked_at = NOW(), updated_at = NOW() WHERE id = $2`,
    [stage, job.id],
  );
  mooseEvents.emitJob({
    jobId: job.id,
    subjectId: job.subject.id,
    externalKey: job.subject.externalKey,
    blueprint: job.subject.blueprint,
    name: job.subject.name,
    status: 'processing',
    stage,
    timestamp: new Date().toISOString(),
  });
}

async function runDiscoveryPipeline(job: ClaimedCrawlJob): Promise<{
  signalsFound: number;
  leadsFound: number;
  listingsFound: number;
  metadata: Record<string, unknown>;
  listings: ResolvedListingInput[];
}> {
  const { subject } = job;
  const blueprint = getBlueprint(subject.blueprint);

  let metadata: Record<string, unknown> = { ...(subject.enrichedMetadata ?? {}) };
  const allSignals: RawSignalInput[] = [];
  const allListings: ResolvedListingInput[] = [];

  // Stage 1: Run Blueprint Harvesters in order (MusicBrainz -> Wikipedia -> Shopify -> Reddit -> YouTube)
  await setStage(job, 'harvesting_signals');
  for (const hName of blueprint.harvesters) {
    let result: HarvesterResult | null = null;
    try {
      const ctx = { subject, accumulatedMetadata: metadata, existingSignals: allSignals };
      if (hName === 'musicbrainz') result = await harvestMusicBrainz(ctx);
      else if (hName === 'wikipedia') result = await harvestWikipedia(ctx);
      else if (hName === 'shopify') result = await harvestShopifyStore(ctx);
      else if (hName === 'reddit') result = await harvestRedditSignals(ctx, blueprint);
      else if (hName === 'youtube') result = await harvestYouTubeSignals(ctx, blueprint);
    } catch (err) {
      console.warn(`[moose:worker] Harvester ${hName} warning for ${subject.name}:`, err);
    }

    if (result) {
      if (result.metadataPatch) {
        metadata = { ...metadata, ...result.metadataPatch };
      }
      if (result.signals.length > 0) allSignals.push(...result.signals);
      if (result.directListings?.length) allListings.push(...result.directListings);
    }
  }

  // Persist harvested signals
  for (const sig of allSignals) {
    await pool.query(
      `
      INSERT INTO moose.raw_signals (
        subject_id, source, signal_type, external_key, title, content, source_url, payload, fetched_at, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW(), NOW() + ($9 || ' days')::interval)
      ON CONFLICT (subject_id, source, external_key)
      DO UPDATE SET
        title = EXCLUDED.title,
        content = EXCLUDED.content,
        source_url = EXCLUDED.source_url,
        payload = EXCLUDED.payload,
        fetched_at = NOW(),
        expires_at = EXCLUDED.expires_at
      `,
      [
        subject.id,
        sig.source,
        sig.signalType,
        sig.externalKey,
        sig.title,
        sig.content,
        sig.sourceUrl ?? null,
        JSON.stringify(sig.payload ?? {}),
        String(sig.ttlDays ?? 30),
      ],
    );
  }

  await pool.query(
    `UPDATE moose.subjects SET enriched_metadata = $1::jsonb, harvested_at = NOW(), updated_at = NOW() WHERE id = $2`,
    [JSON.stringify(metadata), subject.id],
  );

  // Stage 2: Distill Raw Signals → Latent Object Leads
  await setStage(job, 'extracting_leads');
  const leads = await extractLatentObjectLeads(subject, allSignals, metadata, blueprint);

  for (const lead of leads) {
    await pool.query(
      `
      INSERT INTO moose.object_leads (
        subject_id, category, lead_key, name, subtitle, why_it_matters, associated_person,
        search_query, preferred_resolver, evidence_source, evidence_url, confidence, metadata, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, NOW())
      ON CONFLICT (subject_id, lead_key)
      DO UPDATE SET
        name = EXCLUDED.name,
        subtitle = EXCLUDED.subtitle,
        why_it_matters = EXCLUDED.why_it_matters,
        associated_person = EXCLUDED.associated_person,
        search_query = EXCLUDED.search_query,
        preferred_resolver = EXCLUDED.preferred_resolver,
        evidence_source = EXCLUDED.evidence_source,
        evidence_url = EXCLUDED.evidence_url,
        confidence = EXCLUDED.confidence,
        updated_at = NOW()
      `,
      [
        subject.id,
        lead.category,
        lead.leadKey,
        lead.name,
        lead.subtitle ?? null,
        lead.whyItMatters,
        lead.associatedPerson ?? null,
        lead.searchQuery,
        lead.preferredResolver,
        lead.evidenceSource,
        lead.evidenceUrl ?? null,
        lead.confidence,
        JSON.stringify(lead.metadata ?? {}),
      ],
    );
  }

  // Stage 3: Resolve Leads + Domain Extras → Concrete Buyable Listings
  await setStage(job, 'resolving_commerce');
  const fallbackImage =
    (typeof subject.context.imageUrl === 'string' ? subject.context.imageUrl : null) ??
    (typeof metadata.wikipediaThumbnail === 'string' ? metadata.wikipediaThumbnail : null);

  const leadPromises = leads.map(async (lead): Promise<ResolvedListingInput | null> => {
    if (lead.preferredResolver === 'reverb' || lead.category === 'gear') {
      return resolveReverbGearLead(subject, lead);
    }
    return resolveMarketplaceLead(subject, lead, fallbackImage);
  });

  const [resolvedLeads, vinylListings, showListings] = await Promise.all([
    Promise.allSettled(leadPromises),
    blueprint.includeVinyl ? resolveVinylListings(subject, metadata) : Promise.resolve([]),
    blueprint.includeLiveShows ? resolveLiveShows(subject, metadata) : Promise.resolve([]),
  ]);

  for (const res of resolvedLeads) {
    if (res.status === 'fulfilled' && res.value) {
      allListings.push(res.value);
    }
  }
  allListings.push(...vinylListings, ...showListings);

  // Stage 4: Reconcile & fuse multi-source listings using source-authority hierarchy
  await setStage(job, 'reconciling_entities');
  const { listings: reconciledListings, stats: reconcileStats } = reconcileListings(allListings, {
    subject,
    metadata,
    signals: allSignals,
  });

  if (reconcileStats.fusedCount > 0 || reconcileStats.dedupedCount > 0) {
    console.log(
      `[moose:reconciler] "${subject.name}": ${reconcileStats.inputCount} -> ${reconcileStats.outputCount} listings (${reconcileStats.fusedCount} fused, ${reconcileStats.dedupedCount} deduped)`,
    );
  }

  // Stage 5: Run Relevance Filter Classifiers before persisting & pushing to webhooks
  const judged = runRelevancePipeline(reconciledListings, leads);
  const keptListings = judged.filter((j) => j.judgment.keep).map((j) => j.listing);

  const persistedListings: Array<ResolvedListingInput & { id?: string }> = [];

  for (const { listing: item, judgment } of judged) {
    const upserted = await pool.query(
      `
      INSERT INTO moose.resolved_listings (
        subject_id, lead_key, category, resolver, external_key, title, subtitle,
        why_it_matters, associated_person, image_url, price_display, currency,
        event_date, venue_location, buy_url, cta_label, quality_score, relevance_label,
        evidence_url, metadata, fetched_at, expires_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12,
        $13, $14, $15, $16, $17, $18,
        $19, $20::jsonb, NOW(), NOW() + ($21 || ' hours')::interval
      )
      ON CONFLICT (subject_id, resolver, external_key)
      DO UPDATE SET
        title = EXCLUDED.title,
        subtitle = EXCLUDED.subtitle,
        why_it_matters = EXCLUDED.why_it_matters,
        associated_person = EXCLUDED.associated_person,
        image_url = COALESCE(EXCLUDED.image_url, moose.resolved_listings.image_url),
        price_display = EXCLUDED.price_display,
        currency = EXCLUDED.currency,
        event_date = EXCLUDED.event_date,
        venue_location = EXCLUDED.venue_location,
        buy_url = EXCLUDED.buy_url,
        cta_label = EXCLUDED.cta_label,
        quality_score = EXCLUDED.quality_score,
        relevance_label = CASE
          WHEN moose.resolved_listings.relevance_label = 'unreviewed' THEN EXCLUDED.relevance_label
          ELSE moose.resolved_listings.relevance_label
        END,
        evidence_url = EXCLUDED.evidence_url,
        metadata = EXCLUDED.metadata,
        fetched_at = NOW(),
        expires_at = EXCLUDED.expires_at
      RETURNING id
      `,
      [
        subject.id,
        item.leadKey ?? null,
        item.category,
        item.resolver,
        item.externalKey,
        item.title,
        item.subtitle ?? null,
        item.whyItMatters,
        item.associatedPerson ?? null,
        item.imageUrl ?? null,
        item.priceDisplay ?? null,
        item.currency ?? null,
        item.eventDate ?? null,
        item.venueLocation ?? null,
        item.buyUrl,
        item.ctaLabel,
        item.qualityScore,
        judgment.label,
        item.evidenceUrl ?? null,
        JSON.stringify(item.metadata ?? {}),
        String(item.ttlHours ?? 48),
      ],
    );
    if (judgment.keep) {
      persistedListings.push({ ...item, id: upserted.rows[0]?.id as string | undefined });
    }
  }

  await pool.query(
    `UPDATE moose.subjects SET resolved_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [subject.id],
  );

  return {
    signalsFound: allSignals.length,
    leadsFound: leads.length,
    listingsFound: persistedListings.length,
    metadata,
    listings: persistedListings,
  };
}

export async function processNextMooseJob(): Promise<boolean> {
  const job = await claimNextJob();
  if (!job) return false;

  console.log(
    `[moose:worker] Job #${job.id} (${job.subject.blueprint}): "${job.subject.name}" (attempt ${job.attempts}/${job.max_attempts})`,
  );

  try {
    const out = await withTimeout(
      runDiscoveryPipeline(job),
      JOB_WATCHDOG_MS,
      `Moose job ${job.subject.name}`,
    );

    if (job.webhook_url) {
      const body = JSON.stringify({
        dispatchId: new URL(job.webhook_url).searchParams.get('dispatchId'),
        event: 'subject.discovered',
        blueprint: job.subject.blueprint,
        externalKey: job.subject.externalKey,
        name: job.subject.name,
        metadata: out.metadata,
        listings: out.listings,
      });
      const response = await politeFetch(job.webhook_url, {
        provider: 'webhook',
        subjectId: job.subject.id,
        subjectName: job.subject.name,
        method: 'POST',
        headers: webhookHeaders(body, process.env.MOOSE_WEBHOOK_SECRET),
        body,
        timeoutMs: 8000,
        maxAttempts: 2,
      });
      if (!response.ok) throw new Error('Webhook returned HTTP ' + response.status);
    }

    await pool.query(
      `
      UPDATE moose.crawl_jobs
      SET
        status = 'completed',
        stage = 'done',
        signals_found = $1,
        leads_found = $2,
        listings_found = $3,
        locked_at = NULL,
        finished_at = NOW(),
        updated_at = NOW()
      WHERE id = $4 AND webhook_url IS NOT DISTINCT FROM $5
      `,
      [out.signalsFound, out.leadsFound, out.listingsFound, job.id, job.webhook_url],
    );

    console.log(
      `[moose:worker] Done "${job.subject.name}": ${out.signalsFound} signals -> ${out.leadsFound} leads -> ${out.listingsFound} listings`,
    );

    mooseEvents.emitJob({
      jobId: job.id,
      subjectId: job.subject.id,
      externalKey: job.subject.externalKey,
      blueprint: job.subject.blueprint,
      name: job.subject.name,
      status: 'completed',
      stage: 'done',
      signalsFound: out.signalsFound,
      leadsFound: out.leadsFound,
      listingsFound: out.listingsFound,
      timestamp: new Date().toISOString(),
    });

  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    const retry = job.attempts < job.max_attempts;
    const backoffMins = job.attempts <= 1 ? 5 : job.attempts === 2 ? 15 : 45;

    await pool.query(
      `
      UPDATE moose.crawl_jobs
      SET
        status = $1,
        stage = $2,
        last_error = $3,
        locked_at = NULL,
        next_run_at = CASE WHEN $4::boolean THEN NOW() + ($5 || ' minutes')::interval ELSE next_run_at END,
        finished_at = CASE WHEN $4::boolean THEN NULL ELSE NOW() END,
        updated_at = NOW()
      WHERE id = $6 AND webhook_url IS NOT DISTINCT FROM $7
      `,
      [
        retry ? 'pending' : 'failed',
        retry ? 'retry_scheduled' : 'failed',
        message.slice(0, 500),
        retry,
        String(backoffMins),
        job.id, job.webhook_url,
      ],
    );

    mooseEvents.emitJob({
      jobId: job.id,
      subjectId: job.subject.id,
      externalKey: job.subject.externalKey,
      blueprint: job.subject.blueprint,
      name: job.subject.name,
      status: retry ? 'pending' : 'failed',
      stage: retry ? 'retry_scheduled' : 'failed',
      error: message,
      timestamp: new Date().toISOString(),
    });
  }

  await new Promise((resolve) => setTimeout(resolve, INTER_JOB_PAUSE_MS));
  return true;
}

export function startMooseWorker(): void {
  if (started) return;
  started = true;
  stopping = false;

  mooseEvents.on('queue:changed', () => wakeMooseWorker());
  console.log('[moose:worker] Background latent-object worker started.');

  void (async () => {
    while (!stopping) {
      try {
        const worked = await processNextMooseJob();
        if (!worked) await sleepOrWake(IDLE_POLL_MS);
      } catch (err) {
        console.error('[moose:worker] Loop error:', err);
        await sleepOrWake(IDLE_POLL_MS);
      }
    }
  })();
}
