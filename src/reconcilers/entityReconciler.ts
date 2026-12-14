import type { RawSignalInput, ResolvedListingInput, SubjectRecord } from '../core/types.js';

export interface ReconciliationContext {
  subject: SubjectRecord;
  metadata: Record<string, unknown>;
  signals: RawSignalInput[];
}

export interface ReconciliationResult {
  listings: ResolvedListingInput[];
  stats: {
    inputCount: number;
    outputCount: number;
    fusedCount: number;
    dedupedCount: number;
  };
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function inferAlbumTitleFromRaw(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/\s*[—–-]\s*(vinyl lp|vinyl|cd|lp|2lp|cassette).*$/i, '')
    .replace(
      /\b(initial pressing|store exclusive|spotify fans first|webstore exclusive|indie exclusive|limited edition|deluxe edition|deluxe|ultra clear|metallic gold|clear smoke|colored|translucent|opaque|standard|vinyl|2lp|lp|cd|photobook|photo book|cassette|box set)\b.*$/i,
      '',
    )
    .replace(/[\s\-–—:]+$/, '')
    .trim();
  return cleaned.length >= 2 ? cleaned : rawTitle.trim();
}

function isDiscographyListing(item: ResolvedListingInput): boolean {
  if (item.metadata?.itemKind === 'discography') return true;
  if (item.resolver === 'coverart-vinyl' || item.resolver === 'discogs') return true;
  const hay = `${item.title} ${item.subtitle ?? ''}`.toLowerCase();
  return (
    item.resolver === 'shopify' &&
    /\b(vinyl|lp|2lp|cd|cassette|box set|album|pressing)\b/.test(hay)
  );
}

function buildDiscogsUrl(artistName: string, albumTitle: string): string {
  return `https://www.discogs.com/sell/list?q=${encodeURIComponent(`${artistName} ${albumTitle}`)}`;
}

function buildEbayUrl(artistName: string, albumTitle: string): string {
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(
    `${artistName} ${albumTitle} vinyl OR cd`,
  )}`;
}

/**
 * Moose Stage 4: Canonical Entity Reconciler
 *
 * Merges multi-source listings using a source-authority hierarchy so no single
 * noisy source (e.g. a Shopify product title or missing year) dictates the final record:
 * - Authoritative catalog metadata (canonical title, release year, MBID, cover art):
 *   MusicBrainz / Cover Art Archive > Discogs > Shopify
 * - Authoritative live commerce (price, stock availability, direct checkout URL, pressing photo):
 *   Shopify > Reverb > Discogs
 * - Secondary / out-of-print fallbacks (Discogs + eBay) are guaranteed on every album.
 */
export function reconcileListings(
  rawListings: ResolvedListingInput[],
  ctx: ReconciliationContext,
): ReconciliationResult {
  let fusedCount = 0;
  let dedupedCount = 0;

  // 1. Deduplicate exact buyUrl collisions first (keep higher qualityScore)
  const byUrl = new Map<string, ResolvedListingInput>();
  for (const item of rawListings) {
    const urlKey = item.buyUrl.toLowerCase();
    const existing = byUrl.get(urlKey);
    if (!existing) {
      byUrl.set(urlKey, { ...item, metadata: { ...(item.metadata ?? {}) } });
    } else {
      dedupedCount += 1;
      if ((item.qualityScore ?? 0) > (existing.qualityScore ?? 0)) {
        byUrl.set(urlKey, { ...item, metadata: { ...(item.metadata ?? {}) } });
      }
    }
  }

  const working = [...byUrl.values()];

  // 2. Build authoritative Discography index from MusicBrainz / Discogs canonical records
  interface CanonicalAlbumRef {
    key: string;
    albumTitle: string;
    year: string | null;
    releaseGroupId: string | null;
    coverImageUrl: string | null;
    discogsUrl: string;
    ebayUrl: string;
    sources: Set<string>;
  }

  const canonicalAlbums = new Map<string, CanonicalAlbumRef>();

  for (const item of working) {
    if (!isDiscographyListing(item)) continue;
    if (item.resolver === 'shopify') continue;

    const albumTitle =
      typeof item.metadata?.albumTitle === 'string' && item.metadata.albumTitle.trim()
        ? item.metadata.albumTitle.trim()
        : inferAlbumTitleFromRaw(item.title);
    const key = normalizeText(albumTitle);
    if (!key) continue;

    const year =
      typeof item.metadata?.year === 'string' && item.metadata.year.trim()
        ? item.metadata.year.trim()
        : null;
    const releaseGroupId =
      typeof item.metadata?.releaseGroupId === 'string' ? item.metadata.releaseGroupId : null;

    const existing = canonicalAlbums.get(key);
    if (!existing) {
      canonicalAlbums.set(key, {
        key,
        albumTitle,
        year,
        releaseGroupId,
        coverImageUrl: item.imageUrl ?? null,
        discogsUrl:
          typeof item.metadata?.discogsUrl === 'string'
            ? item.metadata.discogsUrl
            : buildDiscogsUrl(ctx.subject.name, albumTitle),
        ebayUrl:
          typeof item.metadata?.ebayUrl === 'string'
            ? item.metadata.ebayUrl
            : buildEbayUrl(ctx.subject.name, albumTitle),
        sources: new Set([item.resolver]),
      });
    } else {
      // Fill any missing canonical fields from secondary catalog source
      if (!existing.year && year) existing.year = year;
      if (!existing.releaseGroupId && releaseGroupId) existing.releaseGroupId = releaseGroupId;
      if (!existing.coverImageUrl && item.imageUrl) existing.coverImageUrl = item.imageUrl;
      existing.sources.add(item.resolver);
    }
  }

  // 3. Reconcile Shopify discography products against MusicBrainz canonical albums
  //    Shopify provides live price/stock/checkout/pressing photo; MusicBrainz provides
  //    canonical albumTitle, true release year, MBID, cover art, and Discogs/eBay fallbacks.
  const reconciled: ResolvedListingInput[] = [];
  const seenGearCsp = new Map<string, ResolvedListingInput>();

  for (const item of working) {
    // 3a. Fuse Discography items (both Shopify and canonical MusicBrainz/Discogs)
    if (isDiscographyListing(item)) {
      const meta = { ...(item.metadata ?? {}) };
      const rawNorm = normalizeText(item.title);
      const inferredTitle = inferAlbumTitleFromRaw(item.title);
      const inferredKey = normalizeText(inferredTitle);

      // Find best matching canonical album (prefer longest matching canonical key)
      let matched: CanonicalAlbumRef | null = null;
      let bestLen = 0;
      for (const ref of canonicalAlbums.values()) {
        if (ref.key.length < 3) continue;
        if (
          rawNorm === ref.key ||
          rawNorm.includes(ref.key) ||
          inferredKey === ref.key ||
          ref.key.includes(inferredKey)
        ) {
          if (ref.key.length > bestLen) {
            matched = ref;
            bestLen = ref.key.length;
          }
        }
      }

      if (matched) {
        const reconciledSources = Array.from(new Set([...matched.sources, item.resolver, 'ebay']));
        const enrichedMeta: Record<string, unknown> = {
          ...meta,
          itemKind: 'discography',
          canonicalAlbumKey: matched.key,
          albumTitle: matched.albumTitle,
          year: matched.year ?? (typeof meta.year === 'string' ? meta.year : null),
          releaseGroupId: matched.releaseGroupId ?? meta.releaseGroupId ?? null,
          canonicalCoverUrl: matched.coverImageUrl,
          discogsUrl: matched.discogsUrl,
          ebayUrl: matched.ebayUrl,
          reconciledFrom: reconciledSources,
        };

        if (item.resolver === 'shopify') {
          fusedCount += 1;
          matched.sources.add('shopify');
        }

        reconciled.push({
          ...item,
          imageUrl: item.imageUrl ?? matched.coverImageUrl ?? null,
          metadata: enrichedMeta,
        });
      } else {
        // Store-only / brand-new album not yet in MusicBrainz — normalize & attach used fallbacks
        const cleanAlbumTitle =
          typeof meta.albumTitle === 'string' && meta.albumTitle.trim()
            ? meta.albumTitle.trim()
            : inferredTitle;
        const cleanKey = normalizeText(cleanAlbumTitle);
        reconciled.push({
          ...item,
          metadata: {
            ...meta,
            itemKind: 'discography',
            canonicalAlbumKey: cleanKey,
            albumTitle: cleanAlbumTitle,
            year: typeof meta.year === 'string' && meta.year.trim() ? meta.year.trim() : null,
            discogsUrl:
              typeof meta.discogsUrl === 'string'
                ? meta.discogsUrl
                : buildDiscogsUrl(ctx.subject.name, cleanAlbumTitle),
            ebayUrl:
              typeof meta.ebayUrl === 'string'
                ? meta.ebayUrl
                : buildEbayUrl(ctx.subject.name, cleanAlbumTitle),
            reconciledFrom: [item.resolver, 'discogs', 'ebay'],
          },
        });
      }
      continue;
    }

    // 3b. Deduplicate & fuse Gear items referencing the same official model (CSP ID or title)
    if (item.category === 'gear') {
      const gearKey =
        typeof item.metadata?.cspId === 'number'
          ? `csp:${item.metadata.cspId}`
          : normalizeText(item.title);
      const prev = seenGearCsp.get(gearKey);
      if (!prev) {
        const enriched: ResolvedListingInput = {
          ...item,
          metadata: {
            ...(item.metadata ?? {}),
            reconciledFrom: [item.resolver],
          },
        };
        seenGearCsp.set(gearKey, enriched);
        reconciled.push(enriched);
      } else {
        dedupedCount += 1;
        fusedCount += 1;
        // Merge missing person/evidence context into the kept gear model
        if (!prev.associatedPerson && item.associatedPerson) {
          prev.associatedPerson = item.associatedPerson;
        }
        if (!prev.evidenceUrl && item.evidenceUrl) {
          prev.evidenceUrl = item.evidenceUrl;
        }
        if (!prev.priceDisplay && item.priceDisplay) {
          prev.priceDisplay = item.priceDisplay;
        }
      }
      continue;
    }

    // 3c. All other categories (clothing, posters, memorabilia, shows) pass through cleanly
    reconciled.push({
      ...item,
      metadata: {
        ...(item.metadata ?? {}),
        reconciledFrom: [item.resolver],
      },
    });
  }

  return {
    listings: reconciled,
    stats: {
      inputCount: rawListings.length,
      outputCount: reconciled.length,
      fusedCount,
      dedupedCount,
    },
  };
}
