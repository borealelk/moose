import { publicJson } from '../core/publicJson.js';
import { extractRelationships } from '../extractors/relationships.js';
import { articleMembers } from './memberPages.js';
import { articlePage, articleCursor } from './articlePages.js';
import { wikiEvidence } from './wikiEvidence.js';
import { politeFetch } from '../core/rateLimiter.js';
import { matchesArtistPage } from '../extractors/connections.js';
import type { HarvestContext, HarvesterResult, RawSignalInput } from '../core/types.js';

export async function harvestWikipedia(ctx: HarvestContext): Promise<HarvesterResult> {
  const { subject, accumulatedMetadata } = ctx;
  const trace = { subjectId: subject.id, subjectName: subject.name };

  let enwikiTitle: string | null = null;
  const wikidataId =
    typeof accumulatedMetadata.wikidataId === 'string' ? accumulatedMetadata.wikidataId : null;
  let homepageFromWd: string | null = null;
  let discogsIdFromWd: string | null = null;

  // 1. Resolve exact Wikipedia title from Wikidata if we have QID
  if (wikidataId) {
    const wdRes = await publicJson(
      `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(wikidataId)}.json`,
      { provider: 'wikidata', ...trace, timeoutMs: 7000 }, d => !!d.entities,
    );
    if (wdRes.ok) {
      const wdJson = JSON.parse(wdRes.bodyText) as {
        entities?: Record<
          string,
          {
            sitelinks?: { enwiki?: { title?: string } };
            claims?: Record<string, Array<{ rank?: string; mainsnak?: { datavalue?: { value?: unknown } } }>>;
          }
        >;
      };
      const entity = wdJson.entities?.[wikidataId];
      enwikiTitle = entity?.sitelinks?.enwiki?.title ?? null;
      const wdHome = entity?.claims?.P856?.[0]?.mainsnak?.datavalue?.value;
      if (typeof wdHome === 'string') homepageFromWd = wdHome;
      const ids = new Set((entity?.claims?.P1953 ?? []).filter(c => c.rank !== 'deprecated')
        .map(c => c.mainsnak?.datavalue?.value).filter((v): v is string => typeof v === 'string' && /^[1-9]\d*$/.test(v)));
      if (ids.size === 1) discogsIdFromWd = [...ids][0];
    }
  }

  // 2. Fallback to Wikipedia search for generic/non-MusicBrainz subjects
  if (!enwikiTitle) {
    const searchRes = await publicJson(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        subject.name,
      )}&srlimit=3&format=json`,
      { provider: 'wikipedia', ...trace, timeoutMs: 7000 }, d => Array.isArray(d.query?.search),
    );
    if (searchRes.ok) {
      const searchJson = JSON.parse(searchRes.bodyText) as {
        query?: { search?: Array<{ title: string }> };
      };
      const results = searchJson.query?.search ?? [];
      enwikiTitle = subject.blueprint === 'music-artist'
        ? results.find(page => matchesArtistPage(subject.name, page.title))?.title ?? null
        : results[0]?.title ?? null;
    }
  }

  if (!enwikiTitle) return { signals: [] };

  return harvestWikipediaPage(ctx, enwikiTitle, homepageFromWd, discogsIdFromWd);
}

// A benchmark can supply the canonical title directly from the public category index.
export async function harvestWikipediaPage(ctx: HarvestContext, enwikiTitle: string,
  homepageFromWd: string | null = null, discogsIdFromWd: string | null = null): Promise<HarvesterResult> {
  const { subject, accumulatedMetadata } = ctx;
  const trace = { subjectId: subject.id, subjectName: subject.name };

  // 3. Fetch intro summary + thumbnail
  const extractRes = await publicJson(
    `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|pageimages&exintro=1&explaintext=1&pithumbsize=600&titles=${encodeURIComponent(
      enwikiTitle,
    )}&format=json`,
    { provider: 'wikipedia', ...trace, timeoutMs: 7500 }, d => !!d.query?.pages,
  );

  if (!extractRes.ok) return { signals: [] };

  const extractJson = JSON.parse(extractRes.bodyText) as {
    query?: {
      pages?: Record<
        string,
        { title?: string; extract?: string; thumbnail?: { source?: string } }
      >;
    };
  };
  const page = Object.values(extractJson.query?.pages ?? {})[0];
  if (!page?.extract) return { signals: [] };

  const canonicalTitle = page.title ?? enwikiTitle;
  const wikiUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(
    canonicalTitle.replace(/ /g, '_'),
  )}`;

  const sentences = page.extract.match(/[^.!?]+[.!?]+/g);
  const shortSummary = sentences
    ? sentences.slice(0, 2).join(' ').trim()
    : page.extract.slice(0, 320);

  const signals: RawSignalInput[] = [
    {
      source: 'wikipedia',
      signalType: 'lore_text',
      externalKey: `wiki-intro-${canonicalTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      title: `${canonicalTitle} — Overview`,
      content: page.extract.slice(0, 2200),
      sourceUrl: wikiUrl,
      payload: { summary: shortSummary, thumbnail: page.thumbnail?.source ?? null },
      ttlDays: 45,
    },
  ];

  // Parse once so a relevant paragraph can come from any section.
  try {
    const response = await politeFetch(
      'https://en.wikipedia.org/w/api.php?action=parse&prop=text%7Crevid&format=json&page=' + encodeURIComponent(canonicalTitle),
      { provider: 'wikipedia', ...trace, timeoutMs: 10000 },
    );
    if (response.ok) {
      const parsed = JSON.parse(response.bodyText).parse;
      const prose = wikiEvidence(parsed.text['*'], canonicalTitle, wikiUrl, parsed.revid);
      if (subject.blueprint === 'music-artist' && matchesArtistPage(subject.name, canonicalTitle)) {
        signals[0].payload!.memberPages = articleMembers(parsed.text['*']);
        if (ctx.progressive) {
          const { signals: batch, remaining } = articlePage(subject.name, prose);
          signals.push(...batch, articleCursor(subject.name, remaining));
        } else {
          for (const signal of prose) signal.payload!.relationships = extractRelationships(subject.name, signal);
          signals.push(...prose);
        }
      } else signals.push(...prose);
    }
  } catch {
    // Keep the plain summary on an unavailable or malformed article.
  }

  const existingLinks =
    (accumulatedMetadata.officialLinks as Record<string, string> | undefined) ?? {};
  const nextLinks: Record<string, string> = {
    ...existingLinks,
    wikipedia: wikiUrl,
  };
  if (homepageFromWd && !nextLinks.homepage) nextLinks.homepage = homepageFromWd;

  return {
    signals,
    metadataPatch: {
      wikipediaTitle: canonicalTitle,
      wikipediaSummary: shortSummary,
      wikipediaThumbnail: page.thumbnail?.source ?? null,
      discogsId: accumulatedMetadata.discogsId ?? discogsIdFromWd,
      officialLinks: nextLinks,
    },
  };
}
