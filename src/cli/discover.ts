import { getBlueprint } from '../blueprints/index.js';
import { runRelevancePipeline } from '../classifiers/relevanceFilter.js';
import { pool, runMigrations } from '../core/db.js';
import { enqueueSubjectDiscovery, normalizeName } from '../core/queue.js';
import type {
  HarvesterResult,
  RawSignalInput,
  ResolvedListingInput,
  SubjectRecord,
} from '../core/types.js';
import { processNextMooseJob } from '../core/worker.js';
import { extractLatentObjectLeads } from '../extractors/latentExtractor.js';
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

async function runDryRun(name: string, blueprintName: string): Promise<void> {
  const blueprint = getBlueprint(blueprintName);
  const subject: SubjectRecord = {
    id: `dry-${normalizeName(name)}`,
    blueprint: blueprint.name,
    externalKey: `${blueprint.name}:${normalizeName(name)}`,
    name,
    normalizedName: normalizeName(name),
    context: {},
    enrichedMetadata: {},
    harvestedAt: null,
    resolvedAt: null,
  };

  console.log(`\n[moose --dry-run] Subject: "${name}" · Blueprint: ${blueprint.name}`);

  let metadata: Record<string, unknown> = {};
  const signals: RawSignalInput[] = [];
  const listings: ResolvedListingInput[] = [];

  for (const h of blueprint.harvesters) {
    let res: HarvesterResult | null = null;
    try {
      const ctx = { subject, accumulatedMetadata: metadata, existingSignals: signals };
      if (h === 'musicbrainz') res = await harvestMusicBrainz(ctx);
      else if (h === 'wikipedia') res = await harvestWikipedia(ctx);
      else if (h === 'shopify') res = await harvestShopifyStore(ctx);
      else if (h === 'reddit') res = await harvestRedditSignals(ctx, blueprint);
      else if (h === 'youtube') res = await harvestYouTubeSignals(ctx, blueprint);
    } catch {
      // Non-fatal in dry-run
    }
    if (res) {
      if (res.metadataPatch) metadata = { ...metadata, ...res.metadataPatch };
      signals.push(...res.signals);
      if (res.directListings) listings.push(...res.directListings);
    }
  }

  if (blueprint.expand) {
    signals.push(...await blueprint.expand({ subject, accumulatedMetadata: metadata, existingSignals: signals }, []));
  }

  console.log(`  Harvested ${signals.length} raw signal(s).`);

  const leads = await extractLatentObjectLeads(subject, signals, metadata, blueprint);
  console.log(`  Extracted ${leads.length} latent object lead(s).`);

  const fallbackImg =
    typeof metadata.wikipediaThumbnail === 'string' ? metadata.wikipediaThumbnail : null;

  const resolvedLeads = await Promise.allSettled(
    leads.map((lead) =>
      lead.preferredResolver === 'reverb' || lead.category === 'gear'
        ? resolveReverbGearLead(subject, lead)
        : resolveMarketplaceLead(subject, lead, fallbackImg),
    ),
  );
  for (const r of resolvedLeads) {
    if (r.status === 'fulfilled' && r.value) listings.push(r.value);
  }
  if (blueprint.includeVinyl) listings.push(...(await resolveVinylListings(subject, metadata)));
  if (blueprint.includeLiveShows) listings.push(...(await resolveLiveShows(subject, metadata)));

  if (subject.blueprint === 'music-artist') {
    for (const story of await discoverStories(subject, signals, metadata, listings)) {
      console.log('  Deep cut:', story.title, story.story, story.sourceUrl, story.edition ?? '');
    }
  }
  const { listings: reconciled, stats } = reconcileListings(listings, {
    subject,
    metadata,
    signals,
  });
  console.log(
    `  Reconciled ${stats.inputCount} -> ${stats.outputCount} listing(s) (${stats.fusedCount} fused, ${stats.dedupedCount} deduped).`,
  );

  const judged = runRelevancePipeline(reconciled, leads);
  const kept = judged.filter((j) => j.judgment.keep);

  console.log(`  Resolved ${kept.length} relevant listing(s) (${judged.length - kept.length} filtered out):\n`);
  console.table(
    kept.map(({ listing, judgment }) => ({
      category: listing.category,
      score: judgment.score,
      title: listing.title.slice(0, 48),
      price: listing.priceDisplay ?? '—',
      resolver: listing.resolver,
      url: listing.buyUrl.slice(0, 56),
    })),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let blueprint = 'music-artist';
  let force = false;
  let queueOnly = false;
  let dryRun = false;
  const names: string[] = [];

  for (const arg of args) {
    if (arg.startsWith('--blueprint=')) blueprint = arg.slice('--blueprint='.length);
    else if (arg === '--force') force = true;
    else if (arg === '--queue-only') queueOnly = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (!arg.startsWith('--')) names.push(arg);
  }

  if (names.length === 0) {
    console.log(
      'Usage: npm run discover -- [--dry-run] [--blueprint=music-artist|generic] [--force] [--queue-only] "Deftones" "Wes Anderson"',
    );
    process.exit(0);
  }

  if (dryRun) {
    for (const name of names) {
      await runDryRun(name, blueprint);
    }
    return;
  }

  await runMigrations();

  for (const name of names) {
    const res = await enqueueSubjectDiscovery({ blueprint, name, priority: 60, force });
    console.log(
      `  ${res.enqueued ? '+' : '='} [${blueprint}] ${res.subject.name} (${res.subject.externalKey})`,
    );
  }

  if (queueOnly) {
    await pool.end();
    return;
  }

  let processed = 0;
  while (await processNextMooseJob()) {
    processed += 1;
  }
  console.log(`[moose] Finished ${processed} crawl job(s).`);
  await pool.end();
}

main().catch((err) => {
  console.error('[moose] discover CLI failed:', err);
  process.exit(1);
});
