import { config } from '../config.js';
import { advanceRelationships, type Graph } from './relationships.js';
import { providerStep, type Lane } from './providerWork.js';
import { collectCatalog, type CatalogRetries } from './catalog.js';
import { webhookHeaders } from './webhook.js';
import { getBlueprint } from '../blueprints/index.js';
import { runRelevancePipeline } from '../classifiers/relevanceFilter.js';
import { extractLatentObjectLeads } from '../extractors/latentExtractor.js';
import { extractConnections } from '../extractors/connections.js';
import { discoverStories } from '../resolvers/storyBooks.js';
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
import { politeFetch, withRequestScope } from './rateLimiter.js';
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
  generation: string;
  background: boolean;
  research_pass: number;
  research_at: Date | null;
  catalog_retries: CatalogRetries;
  attempts: number;
  max_attempts: number;
  webhook_url: string | null;
  subject: SubjectRecord;
}

let started = false;
let stopping = false;
const sleepers = new Set<() => void>();

export function wakeMooseWorker(): void {
  for (const wake of sleepers) wake();
}

function sleepOrWake(ms: number): Promise<void> {
  return new Promise(resolve => {
    const wake = () => {
      clearTimeout(timer);
      sleepers.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    sleepers.add(wake);
  });
}

function withTimeout<T>(p: Promise<T>, controller: AbortController, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms / 1000}s`);
      controller.abort(err);
      reject(err);
    }, ms);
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

async function claimNextJob(background: boolean, lane: Lane): Promise<ClaimedCrawlJob | null> {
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
      WHERE status = 'pending' AND next_run_at <= NOW() AND background = $1
        AND CASE
          WHEN $2::text='research' THEN research_at <= now()
          WHEN $2='catalog' THEN EXISTS (
            SELECT 1 FROM jsonb_each(catalog_retries - 'artwork' - 'discogs' - 'relationships') r
            WHERE (r.value->>'at')::bigint <= extract(epoch FROM now()) * 1000)
          WHEN $2 IN ('artwork','discogs','relationships') THEN
            (catalog_retries->$2->>'at')::bigint <= extract(epoch FROM now()) * 1000
          ELSE TRUE END
      -- Foreground uses strict priority. Background gets up to one minute
      -- of head start, measured from when this lane actually became eligible.
      ORDER BY CASE WHEN background THEN
        GREATEST(next_run_at, CASE
          WHEN $2='research' THEN research_at
          WHEN $2 IN ('artwork','discogs','relationships')
            THEN to_timestamp((catalog_retries->$2->>'at')::double precision / 1000)
          ELSE next_run_at END) - INTERVAL '1 minute' * (priority / 100.0)
        END, priority DESC, next_run_at, created_at, id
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
      RETURNING j.id, j.subject_id, j.attempts, j.max_attempts, j.webhook_url, j.background, j.generation, j.research_pass, j.research_at, j.catalog_retries
    )
    SELECT
      u.id::int AS id,
      u.subject_id,
      u.attempts,
      u.max_attempts,
      u.webhook_url, u.background, u.generation, u.research_pass, u.research_at, u.catalog_retries,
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
  `, [background, lane]);

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    research_at: row.research_at, catalog_retries: row.catalog_retries, subject_id: row.subject_id, background: row.background, research_pass: row.research_pass, generation: row.generation,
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
    `UPDATE moose.crawl_jobs SET stage = $1, locked_at = NOW(), updated_at = NOW() WHERE id = $2 AND generation = $3`,
    [stage, job.id, job.generation],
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

function incremental(job: ClaimedCrawlJob) {
  return !!getBlueprint(job.subject.blueprint).relationships &&
    (job.webhook_url ? new URL(job.webhook_url).searchParams.get('updates') === 'incremental' : started);
}

async function deliver(job: ClaimedCrawlJob, event: string, metadata: Record<string, unknown>,
  listings: ResolvedListingInput[]) {
  if (!job.webhook_url) return;
  const parsedUrl = new URL(job.webhook_url);
  const revision = incremental(job)
    ? Number((await pool.query("SELECT nextval('moose.delivery_revision') AS revision")).rows[0].revision)
    : undefined;
  let outboundMetadata = metadata;
  if (parsedUrl.searchParams.get('connections') === 'pull' && Array.isArray(metadata.connections)) {
    const { connections, ...rest } = metadata;
    outboundMetadata = { ...rest, connectionsCount: connections.length };
  }
  const body = JSON.stringify({
    dispatchId: parsedUrl.searchParams.get('dispatchId'),
    event, revision, blueprint: job.subject.blueprint, externalKey: job.subject.externalKey,
    name: job.subject.name, metadata: outboundMetadata, listings,
  });
  const preview = event === 'subject.preview';
  const response = await politeFetch(job.webhook_url, {
    provider: 'webhook', subjectId: job.subject.id, subjectName: job.subject.name,
    method: 'POST', headers: webhookHeaders(body, process.env.MOOSE_WEBHOOK_SECRET), body,
    timeoutMs: preview ? 2500 : 8000, maxAttempts: preview ? 1 : 2,
  });
  if (!response.ok) throw new Error('Webhook returned HTTP ' + response.status);
}

async function runDiscoveryPipeline(job: ClaimedCrawlJob, lane: Lane, signal: AbortSignal): Promise<{
  retries: CatalogRetries;
  researchDelay: number;
  researchAt: Date | null;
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

  const progressive = incremental(job);
  const initial = progressive && !job.background && subject.blueprint === 'music-artist';
  await setStage(job, job.background ? 'researching' : 'harvesting_signals');
  let retries = { ...job.catalog_retries };
  const auxiliary = lane === 'artwork' || lane === 'discogs';
  const research = lane === 'combined' || lane === 'research';
  if (auxiliary) {
    const result = await providerStep(lane, subject, retries);
    allSignals.push(...result.signals);
    allListings.push(...result.listings);
  }
  const retrying = job.background && (lane === 'catalog' || lane === 'combined') &&
    Object.entries(retries).some(([k, r]) => !['artwork', 'discogs', 'relationships'].includes(k) && r.at <= Date.now());
  if (initial || retrying) {
    const base = await collectCatalog({ progressive, subject, accumulatedMetadata: metadata, existingSignals: [] },
      async (patch, listings) => {
        if (!initial) return;
        const accepted = runRelevancePipeline(listings, []).filter(j => j.judgment.keep).map(j => j.listing);
        await deliver(job, 'subject.preview', patch, accepted);
      }, undefined, initial ? undefined : retries);
    retries = base.retries;
    if (base.listings.some(item => item.resolver === 'coverart-vinyl')) {
      retries.artwork = { at: Date.now(), attempts: 0 };
    }
    if (config.providers.discogsToken && base.metadata.discogsId &&
        (initial || metadata.discogsId !== base.metadata.discogsId)) {
      retries.discogs = { at: Date.now(), attempts: 0 };
    }
    metadata = base.metadata;
    allSignals.push(...base.signals);
    allListings.push(...base.listings);
  }
  const cached: RawSignalInput[] = [];
  if (job.background && !auxiliary && subject.blueprint === 'music-artist') {
    const rows = await pool.query<RawSignalInput>(
      `SELECT source, signal_type AS "signalType", external_key AS "externalKey", title, content,
              source_url AS "sourceUrl", payload FROM moose.raw_signals
       WHERE subject_id = $1 AND expires_at > NOW() AND source IN ('wikipedia','musicbrainz','youtube','discogs','member-equipment','member-article')
         AND signal_type NOT IN ('catalog_page','recording_page','article_page') ORDER BY fetched_at DESC, external_key`, [subject.id]);
    cached.push(...rows.rows);
  }
  for (const hName of blueprint.harvesters) {
    if (!research || initial || (job.background && (job.research_pass > 0 || hName !== 'youtube' || cached.some(s => s.source === 'youtube')))) continue;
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

  let previous: RawSignalInput[] = [];
  if ((blueprint.expand || blueprint.relationships) && !initial && !auxiliary) {
    previous = (await pool.query<RawSignalInput>(
      `SELECT source, signal_type AS "signalType", external_key AS "externalKey", title, content,
              source_url AS "sourceUrl", payload
       FROM moose.raw_signals WHERE subject_id = $1 AND expires_at > NOW()
         AND ($2::boolean OR signal_type IN ('article_page','catalog_page','song_evidence','recording_page','relationship_graph'))
       ORDER BY fetched_at DESC, external_key`, [subject.id, subject.blueprint !== 'music-artist'])).rows;
    if (research && blueprint.expand) {
      try {
        allSignals.push(...await blueprint.expand({
          subject, accumulatedMetadata: metadata, existingSignals: [...cached, ...allSignals],
          identityRetryAt: retries.profile?.at,
          refresh: job.background && job.research_pass === 0,
        }, previous));
      } catch (err) {
        if (job.background) throw err;
        console.warn('[moose:worker] Related subject lookup failed', err);
      }
    }
  }

  const following = lane === 'relationships';
  if (following) delete retries.relationships;
  const plan = blueprint.relationships;
  if (plan && progressive && (research || following)) {
    const identity = (s: RawSignalInput) => JSON.stringify([s.source, s.externalKey]);
    const fresh = new Set(allSignals.map(identity));
    const seeds = plan.seeds([...allSignals, ...cached,
      ...previous.filter(s => s.signalType !== 'relationship_graph' && !fresh.has(identity(s)))], subject.name);
    const prior = previous.find(s => s.signalType === 'relationship_graph');
    const graph = (prior?.payload?.graph ?? {}) as Graph;
    const result = await advanceRelationships(plan, seeds, graph, following);
    if (plan.project) Object.assign(metadata, plan.project(result.paths));
    if (Number.isFinite(result.next)) retries.relationships = { attempts: 0, at: result.next };
    else delete retries.relationships;
    if (following && (prior || seeds.length)) {
      allSignals.push({ signalType: 'relationship_graph', source: 'relationships', externalKey: 'links-v1',
        title: subject.name, content: '', payload: { graph: result.graph }, ttlDays: 14 });
    }
  }

  // A forced refresh supersedes any earlier background pass for this subject.
  signal.throwIfAborted();
  const current = await pool.query(
    'SELECT 1 FROM moose.crawl_jobs WHERE id = $1 AND generation = $2', [job.id, job.generation]);
  if (!current.rowCount) throw Error('Discovery superseded');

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

  // Retire the article-only cursor only after its successor is durable.
  if (previous.some(s => s.signalType === 'catalog_page' && s.externalKey === 'article') &&
      allSignals.some(s => s.signalType === 'catalog_page' && s.externalKey !== 'article')) {
    await pool.query(
      `DELETE FROM moose.raw_signals WHERE subject_id=$1 AND signal_type='catalog_page'
       AND external_key='article' AND EXISTS (
         SELECT 1 FROM moose.crawl_jobs WHERE id=$2 AND generation=$3)`,
      [subject.id, job.id, job.generation]);
  }

  // Stage 2: Distill Raw Signals → Latent Object Leads
  await setStage(job, 'extracting_leads');
  const firstPass = (research && job.research_pass === 0) || allSignals.some(s => s.source === 'musicbrainz' && s.signalType === 'entity_profile');
  const leadSignals = [...(firstPass ? cached : []), ...allSignals].filter(s => s.signalType !== 'article_page' && s.signalType !== 'catalog_page' && s.signalType !== 'recording_page' && s.signalType !== 'relationship_graph');
  const leads = auxiliary || following || initial || (!firstPass && !leadSignals.some(s => s.signalType !== 'song_evidence'))
    ? [] : await extractLatentObjectLeads(subject, leadSignals, firstPass ? metadata : { ...metadata, members: [] }, blueprint);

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
    !progressive && blueprint.includeVinyl ? resolveVinylListings(subject, metadata) : Promise.resolve([]),
    !progressive && blueprint.includeLiveShows ? resolveLiveShows(subject, metadata) : Promise.resolve([]),
  ]);

  for (const res of resolvedLeads) {
    if (res.status === 'fulfilled' && res.value) {
      allListings.push(res.value);
    }
  }
  allListings.push(...vinylListings, ...showListings);

  if (job.background) {
    // Include cached evidence in curation only. Reads must not extend its expiration.
    allSignals.push(...cached);
  }
  signal.throwIfAborted();
  const newStories = allSignals.some(s => s.signalType === 'song_evidence' && s.content)
    || allSignals.some(s => ['member-equipment','member-article','wikipedia'].includes(s.source) && s.signalType === 'lore_text' && !cached.includes(s));
  const hasEvidence = newStories || allSignals.some(s => s.source === 'wikipedia' || s.source === 'member-equipment') ||
    previous.some(s => s.signalType === 'song_evidence' && s.content);
  if (!auxiliary && subject.blueprint === 'music-artist' && hasEvidence && (initial || following || firstPass || retrying || newStories || job.attempts > 1)) {
    // Reuse live evidence without extending its expiry on every refresh.
    const fresh = new Set(allSignals.map(s => s.externalKey));
    const retained = previous.filter(s => ['song_evidence','relationship_graph'].includes(s.signalType) && !fresh.has(s.externalKey));
    const albumRefs = job.background ? (await pool.query(
      "SELECT metadata FROM moose.resolved_listings WHERE subject_id = $1 AND metadata ? 'albumTitle' AND expires_at > NOW()",
      [subject.id])).rows : allListings;
    const evidence = [...allSignals, ...retained];
    const stories = initial ? extractConnections(subject.name, evidence,
      Array.isArray(metadata.members) ? metadata.members.map(m => m.name).filter(Boolean) : [])
      : await discoverStories(subject, evidence, metadata, albumRefs);
    if (stories.length || !progressive || retrying) metadata.connections = stories;
  }
  signal.throwIfAborted();
  await pool.query(
    `UPDATE moose.subjects SET enriched_metadata = $1::jsonb, harvested_at = NOW(), updated_at = NOW() WHERE id = $2
      AND EXISTS (SELECT 1 FROM moose.crawl_jobs WHERE subject_id = $2 AND generation = $3)`,
    [JSON.stringify(metadata), subject.id, job.generation],
  );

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

  const persistedListings: Array<ResolvedListingInput & { id?: string }> = [];

  for (const { listing: item, judgment } of judged) {
    signal.throwIfAborted();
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

  const delays = Object.values(retries).map(r => Math.max(1, Math.ceil((r.at - Date.now()) / 1000)));
  const songDelay = initial ? 1 : Number(allSignals.find(s => s.signalType === 'catalog_page')?.payload?.delaySeconds ?? 0);
  let researchAt = research ? (songDelay > 0 ? new Date(Date.now() + songDelay * 1000) : null) : job.research_at;
  if (!research && (allSignals.some(s => s.signalType === 'tracklist' || s.signalType === 'article_page') ||
      (retrying && metadata.musicbrainzId !== subject.enrichedMetadata.musicbrainzId))) {
    researchAt = researchAt && researchAt.getTime() < Date.now() ? researchAt : new Date();
  }
  if (researchAt) delays.push(Math.max(1, Math.ceil((researchAt.getTime() - Date.now()) / 1000)));
  return {
    retries, researchAt, researchDelay: delays.length ? Math.min(...delays) : 0,
    signalsFound: allSignals.length - cached.length,
    leadsFound: leads.length,
    listingsFound: persistedListings.length,
    metadata,
    listings: persistedListings,
  };
}

export async function processNextMooseJob(background = false, lane: Lane = 'combined'): Promise<boolean> {
  const job = await claimNextJob(background, lane);
  if (!job) return false;

  console.log(
    `[moose:worker] Job #${job.id} (${job.subject.blueprint}): "${job.subject.name}" (attempt ${job.attempts}/${job.max_attempts})`,
  );

  try {
    const controller = new AbortController();
    const out = await withTimeout(
      withRequestScope(controller.signal, job.background, () => runDiscoveryPipeline(job, lane, controller.signal)),
      controller,
      JOB_WATCHDOG_MS,
      `Moose job ${job.subject.name}`,
    );

    const changed = JSON.stringify(out.metadata) !== JSON.stringify(job.subject.enrichedMetadata);
    if (!job.background || changed || out.listings.length || job.attempts > 1) {
      await deliver(job, job.background ? 'subject.enriched' : 'subject.discovered',
        out.metadata, out.listings);
    }

    const more = incremental(job) && out.researchDelay > 0;
    await pool.query(
      `
      UPDATE moose.crawl_jobs
      SET
        status = CASE WHEN $6 THEN 'pending' ELSE 'completed' END,
        stage = CASE WHEN $6 THEN 'research_queued' ELSE 'done' END,
        research_at = $10,
        research_pass = CASE WHEN background THEN research_pass + $11::integer ELSE 0 END,
        catalog_retries = $9::jsonb, background = $6, attempts = CASE WHEN $6 THEN 0 ELSE attempts END,
        next_run_at = NOW() + $8::int * INTERVAL '1 second',
        signals_found = $1 + CASE WHEN background THEN signals_found ELSE 0 END,
        leads_found = $2 + CASE WHEN background THEN leads_found ELSE 0 END,
        listings_found = $3 + CASE WHEN background THEN listings_found ELSE 0 END,
        locked_at = NULL,
        finished_at = CASE WHEN $6 THEN NULL ELSE NOW() END,
        updated_at = NOW()
      WHERE id = $4 AND webhook_url IS NOT DISTINCT FROM $5 AND generation = $7
      `,
      [out.signalsFound, out.leadsFound, out.listingsFound, job.id, job.webhook_url, more, job.generation, out.researchDelay, JSON.stringify(out.retries), out.researchAt,
        Number(lane === 'research' || lane === 'combined')],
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
      status: more ? 'pending' : 'completed',
      stage: more ? 'research_queued' : 'done',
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
      WHERE id = $6 AND webhook_url IS NOT DISTINCT FROM $7 AND generation = $8
      `,
      [
        retry ? 'pending' : 'failed',
        retry ? 'retry_scheduled' : 'failed',
        message.slice(0, 500),
        retry,
        String(backoffMins),
        job.id, job.webhook_url, job.generation,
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

  for (const lane of ['combined', 'combined', 'catalog', 'research', 'artwork', 'discogs', 'relationships'] as const) void (async () => {
    const background = lane !== 'combined';
    while (!stopping) {
      try {
        const worked = await processNextMooseJob(background, lane);
        if (!worked && background) await new Promise(resolve => setTimeout(resolve, IDLE_POLL_MS));
        else if (!worked) await sleepOrWake(IDLE_POLL_MS);
      } catch (err) {
        console.error('[moose:worker] Loop error:', err);
        await sleepOrWake(IDLE_POLL_MS);
      }
    }
  })();
}
