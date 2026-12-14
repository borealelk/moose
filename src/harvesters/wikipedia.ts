import { politeFetch } from '../core/rateLimiter.js';
import type { HarvestContext, HarvesterResult, RawSignalInput } from '../core/types.js';

const HIGH_SIGNAL_SECTION_RE =
  /(equipment|gear|instruments|musical style|style and influences|influences|artistry|music videos|legacy|fashion|imagery|aesthetics)/i;

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[\d+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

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
    const wdRes = await politeFetch(
      `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(wikidataId)}.json`,
      { provider: 'wikidata', ...trace, timeoutMs: 7000 },
    );
    if (wdRes.ok) {
      const wdJson = JSON.parse(wdRes.bodyText) as {
        entities?: Record<
          string,
          {
            sitelinks?: { enwiki?: { title?: string } };
            claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>>;
          }
        >;
      };
      const entity = wdJson.entities?.[wikidataId];
      enwikiTitle = entity?.sitelinks?.enwiki?.title ?? null;
      const wdHome = entity?.claims?.P856?.[0]?.mainsnak?.datavalue?.value;
      if (typeof wdHome === 'string') homepageFromWd = wdHome;
      const wdDiscogs = entity?.claims?.P1953?.[0]?.mainsnak?.datavalue?.value;
      if (typeof wdDiscogs === 'string') discogsIdFromWd = wdDiscogs;
    }
  }

  // 2. Fallback to Wikipedia search for generic/non-MusicBrainz subjects
  if (!enwikiTitle) {
    const searchRes = await politeFetch(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        subject.name,
      )}&srlimit=3&format=json`,
      { provider: 'wikipedia', ...trace, timeoutMs: 7000 },
    );
    if (searchRes.ok) {
      const searchJson = JSON.parse(searchRes.bodyText) as {
        query?: { search?: Array<{ title: string }> };
      };
      enwikiTitle = searchJson.query?.search?.[0]?.title ?? null;
    }
  }

  if (!enwikiTitle) return { signals: [] };

  // 3. Fetch intro summary + thumbnail
  const extractRes = await politeFetch(
    `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|pageimages&exintro=1&explaintext=1&pithumbsize=600&titles=${encodeURIComponent(
      enwikiTitle,
    )}&format=json`,
    { provider: 'wikipedia', ...trace, timeoutMs: 7500 },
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

  // 4. Deep Section Mining: specifically pull Equipment / Musical Style / Influences / Music Videos!
  try {
    const secRes = await politeFetch(
      `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(
        canonicalTitle,
      )}&prop=sections&format=json`,
      { provider: 'wikipedia', ...trace, timeoutMs: 6500 },
    );
    if (secRes.ok) {
      const secJson = JSON.parse(secRes.bodyText) as {
        parse?: { sections?: Array<{ index: string; line: string }> };
      };
      const interesting = (secJson.parse?.sections ?? [])
        .filter((s) => HIGH_SIGNAL_SECTION_RE.test(s.line))
        .slice(0, 2);

      for (const sec of interesting) {
        const bodyRes = await politeFetch(
          `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(
            canonicalTitle,
          )}&section=${encodeURIComponent(sec.index)}&prop=text&format=json`,
          { provider: 'wikipedia', ...trace, timeoutMs: 6500 },
        );
        if (!bodyRes.ok) continue;
        const bodyJson = JSON.parse(bodyRes.bodyText) as {
          parse?: { text?: { '*'?: string } };
        };
        const cleanText = stripHtml(bodyJson.parse?.text?.['*'] ?? '').slice(0, 3200);
        if (cleanText.length < 80) continue;

        signals.push({
          source: 'wikipedia',
          signalType: 'lore_text',
          externalKey: `wiki-sec-${sec.index}-${canonicalTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
          title: `${canonicalTitle} — ${stripHtml(sec.line)}`,
          content: cleanText,
          sourceUrl: `${wikiUrl}#${encodeURIComponent(stripHtml(sec.line).replace(/ /g, '_'))}`,
          ttlDays: 45,
        });
      }
    }
  } catch {
    // Non-fatal deep section lookup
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
