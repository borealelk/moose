import { harvestWikidata } from '../harvesters/wikidata.js';
import type { DiscogsCursor } from '../harvesters/discogs.js';
import { RateDeferred } from './rateLimiter.js';

import type { HarvestContext, HarvesterResult, ResolvedListingInput } from './types.js';
import { harvestMusicBrainz } from '../harvesters/musicbrainz.js';
import { harvestWikipedia } from '../harvesters/wikipedia.js';
import { harvestShopifyStore } from '../harvesters/shopify.js';
import { resolveVinylListings } from '../resolvers/vinyl.js';
import { resolveLiveShows } from '../resolvers/shows.js';

export type CatalogRetries = Record<string, { at: number; attempts: number; cursor?: DiscogsCursor; after?: string; retryCovers?: string[]; missed?: string[] }>;
type Metadata = Record<string, unknown>;
const providers = { harvestWikidata, harvestMusicBrainz, harvestWikipedia, harvestShopifyStore, resolveVinylListings, resolveLiveShows };

// Resolve individual fields by authority, independent of network completion order.
export function combineProfiles(previous: Metadata, article: Metadata, catalog: Metadata): Metadata & { officialLinks: Metadata } {
  const merged = { ...previous };
  const links: Metadata = {};
  for (const source of [previous, article, catalog]) {
    for (const [key, value] of Object.entries(source)) {
      if (value == null || value === '' || (Array.isArray(value) && !value.length)) continue;
      if (key === 'officialLinks') Object.assign(links, value);
      else merged[key] = value;
    }
  }
  return { ...merged, officialLinks: links };
}

export async function collectCatalog(ctx: HarvestContext,
  preview: (patch: Metadata, listings: ResolvedListingInput[]) => Promise<void>, api = providers,
  pending?: CatalogRetries) {
  const retries = { ...pending };
  const due = (stage: string) => !pending || pending[stage]?.at <= Date.now();
  const safe = async <T>(stage: string, task: () => Promise<T>, fallback: T, activate = false) => {
    if (!due(stage) && (!activate || pending?.[stage])) return fallback;
    try {
      const result = await task();
      delete retries[stage];
      return result;
    } catch (err) {
      const attempts = (pending?.[stage]?.attempts ?? 0) + 1;
      const at = Date.now() + Math.min(3600000, 5000 * 2 ** Math.min(10, attempts - 1));
      retries[stage] = { attempts, at: Math.max(at, err instanceof RateDeferred ? err.until : 0) };
      console.warn('[moose:catalog]', ctx.subject.name, stage, err instanceof Error ? err.message : err);
      return fallback;
    }
  };
  const deliveries: Promise<void>[] = [];
  function publish(patch: Metadata, listings: ResolvedListingInput[] = []) {
    if (Object.keys(patch).length || listings.length) {
      deliveries.push(preview(patch, listings).catch(err => console.warn('[moose:preview]', err)));
    }
  }
  const empty: HarvesterResult = { signals: [] };
  const lookup = api.harvestWikidata
    ? safe('identity', () => api.harvestWikidata(ctx), empty)
    : Promise.resolve(empty);
  const catalog = lookup.then(result => safe('profile', () => api.harvestMusicBrainz({
    ...ctx, accumulatedMetadata: combineProfiles(ctx.accumulatedMetadata, result.metadataPatch ?? {}, {}),
  }), empty));
  const wiki = safe('article', () => api.harvestWikipedia(ctx), empty);
  const vinyl = catalog.then(async result => {
    const metadata = combineProfiles(ctx.accumulatedMetadata, {}, result.metadataPatch ?? {});
    publish(result.metadataPatch ?? {});
    let published = false;
    const listings = await safe('albums', () => api.resolveVinylListings(ctx.subject, metadata, albums => {
      published = true;
      publish({}, albums);
    }), [], !!result.metadataPatch?.musicbrainzId);
    if (!published) publish({}, listings);
    return listings;
  });
  const article = wiki.then(result => {
    // Publish independent article fields only. Shared identifiers are reconciled below.
    const { wikipediaSummary, wikipediaTitle, wikipediaThumbnail } = result.metadataPatch ?? {};
    if (wikipediaSummary) publish({ wikipediaSummary, wikipediaTitle, wikipediaThumbnail });
    return result;
  });
  const shows = safe('shows', () => api.resolveLiveShows(ctx.subject, ctx.accumulatedMetadata), []).then(events => {
    publish({}, events.filter(e => e.resolver !== 'tour-tracker'));
    return events;
  });
  // Start the official store as soon as the catalog identifies it.
  const fromCatalog = catalog.then(result => {
    const metadata = combineProfiles(ctx.accumulatedMetadata, {}, result.metadataPatch ?? {});
    if (!metadata.officialLinks.merchStore && !metadata.officialLinks.homepage) return null;
    return safe('store', () => api.harvestShopifyStore({ ...ctx, accumulatedMetadata: metadata }), empty, !!result.metadataPatch);
  });
  const [mb, initialPage, identity] = await Promise.all([catalog, article, lookup]);
  const crosswalk = { ...identity.metadataPatch };
  // A late Wikidata retry must not replace already verified profile links.
  if (ctx.accumulatedMetadata.musicbrainzId && !mb.metadataPatch?.musicbrainzId) {
    if (ctx.accumulatedMetadata.discogsId) delete crosswalk.discogsId;
    if (ctx.accumulatedMetadata.wikidataId) delete crosswalk.wikidataId;
  }
  const identifiers = combineProfiles(ctx.accumulatedMetadata, crosswalk, mb.metadataPatch ?? {});
  // On first contact a name search can miss the artist or find a namesake.
  const qid = mb.metadataPatch?.wikidataId ?? crosswalk.wikidataId;
  const page = qid && qid !== ctx.accumulatedMetadata.wikidataId
    ? await safe('article', () => api.harvestWikipedia({ ...ctx, accumulatedMetadata: { ...ctx.accumulatedMetadata, wikidataId: qid } }), initialPage, true)
    : initialPage;
  const metadata = combineProfiles(identifiers, page.metadataPatch ?? {}, mb.metadataPatch ?? {});
  const signals = [...identity.signals, ...mb.signals, ...page.signals];
  const store = (await fromCatalog) ?? safe('store', () => api.harvestShopifyStore({ ...ctx, accumulatedMetadata: metadata, existingSignals: signals }), empty, !!page.metadataPatch);
  const [products, records, events] = await Promise.all([store, vinyl, shows]);
  for (const event of events) {
    if (event.resolver === 'tour-tracker') event.buyUrl = String(metadata.officialLinks.bandsintown ?? metadata.officialLinks.songkick ?? event.buyUrl);
  }
  await Promise.all(deliveries);
  return { retries, metadata, signals: [...signals, ...products.signals],
    listings: [...records, ...(products.directListings ?? []), ...events] };
}
