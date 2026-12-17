import { publicJson } from '../core/publicJson.js';
import { config } from '../config.js';
import { politeFetch } from '../core/rateLimiter.js';
import type { ResolvedListingInput, SubjectRecord } from '../core/types.js';

interface DiscogsResult {
  id: number;
  title: string;
  year?: string;
  format?: string[];
  cover_image?: string;
  uri?: string;
  country?: string;
}

interface MbReleaseGroup {
  id: string;
  title: string;
  'primary-type'?: string;
  'secondary-types'?: string[];
  'first-release-date'?: string;
}

export async function resolveCoverArtUrl(rgId: string, deadline: number, retry = false): Promise<string | null> {
  try {
    const res = await politeFetch(`https://coverartarchive.org/release-group/${rgId}/front-500`, {
      method: 'HEAD',
      provider: 'coverart', deadline, timeoutMs: 4500, maxAttempts: 1,
    });
    if (retry && (res.status === 429 || res.status >= 500)) throw Error('Artwork HTTP ' + res.status);
    return res.ok ? res.finalUrl ?? null : null;
  } catch (err) {
    if (retry) throw err;
    return null;
  }
}

function buildDiscogsUsedUrl(artistName: string, albumTitle: string): string {
  return `https://www.discogs.com/sell/list?q=${encodeURIComponent(
    `${artistName} ${albumTitle}`,
  )}`;
}

function buildEbayUsedUrl(artistName: string, albumTitle: string): string {
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(
    `${artistName} ${albumTitle} vinyl OR cd`,
  )}`;
}

export async function resolveVinylListings(
  subject: SubjectRecord,
  metadata: Record<string, unknown>,
  onCatalog?: (items: ResolvedListingInput[]) => void,
): Promise<ResolvedListingInput[]> {
  const listings: ResolvedListingInput[] = [];

  // 1. Full Studio Discography via MusicBrainz Release Groups + Cover Art Archive
  // Every studio album is included — even out-of-print / unavailable releases — with
  // Discogs Marketplace (primary reliable used-music market) + eBay fallback links.
  const mbid = typeof metadata.musicbrainzId === 'string' ? metadata.musicbrainzId : null;
  if (mbid) {
    try {
      const rgRes = await publicJson(
        `https://musicbrainz.org/ws/2/release-group?artist=${encodeURIComponent(
          mbid,
        )}&type=album&limit=50&fmt=json`,
        {
          provider: 'musicbrainz',
          subjectId: subject.id,
          subjectName: subject.name,
          timeoutMs: 8500,
        }, d => Array.isArray(d['release-groups']),
      );

      if (rgRes.ok) {
        const rgJson = JSON.parse(rgRes.bodyText) as { 'release-groups'?: MbReleaseGroup[] };
        // Keep genuine studio albums (no compilations, live albums, or remixes)
        const studioAlbums = (rgJson['release-groups'] ?? [])
          .filter(
            (rg) =>
              rg['primary-type'] === 'Album' &&
              (!rg['secondary-types'] || rg['secondary-types'].length === 0),
          )
          .sort((a, b) =>
            (b['first-release-date'] ?? '0000').localeCompare(a['first-release-date'] ?? '0000'),
          )
          .slice(0, 20);

        for (const album of studioAlbums) {
          const year = album['first-release-date']?.slice(0, 4) ?? '';
          const discogsUrl = buildDiscogsUsedUrl(subject.name, album.title);
          const ebayUrl = buildEbayUsedUrl(subject.name, album.title);

          listings.push({
            category: 'merch',
            resolver: 'coverart-vinyl',
            externalKey: `discography-rg-${album.id}`,
            title: album.title,
            subtitle: [year, 'Studio Album'].filter(Boolean).join(' · '),
            whyItMatters: `Studio album by ${subject.name}${year ? ` (${year})` : ''}. Find vinyl pressings, CDs, and out-of-print editions via Discogs or eBay.`,
            imageUrl: null,
            buyUrl: discogsUrl,
            ctaLabel: 'Find on Discogs',
            qualityScore: 74,
            metadata: {
              itemKind: 'discography',
              albumTitle: album.title,
              releaseGroupId: album.id,
              year,
              availability: 'secondary',
              discogsUrl,
              ebayUrl,
              imageFit: 'cover',
            },
            ttlHours: 168,
          });
        }
        if (listings.length) onCatalog?.(listings.map(item => ({ ...item })));
        // Incremental requests schedule artwork after initial delivery.
        if (onCatalog) return listings;
        const coverDeadline = Date.now() + 22500;
        for (let i = 0; i < studioAlbums.length && Date.now() < coverDeadline; i += 4) {
          await Promise.all(studioAlbums.slice(i, i + 4).map(async (album, index) => {
            const image = await resolveCoverArtUrl(album.id, coverDeadline);
            if (image) {
              listings[i + index].imageUrl = image;
              listings[i + index].qualityScore = 84;
            }
          }));
        }
      }
    } catch (error) {
      if (onCatalog) throw error;
    }
  }

  // 2. Fallback to Discogs API if MusicBrainz returned no albums and DISCOGS_TOKEN is set
  if (!onCatalog && listings.length === 0 && config.providers.discogsToken) {
    try {
      const params = new URLSearchParams({
        artist: subject.name,
        type: 'release',
        format: 'vinyl',
        per_page: '6',
      });
      const res = await politeFetch(
        `https://api.discogs.com/database/search?${params.toString()}`,
        {
          provider: 'discogs',
          subjectId: subject.id,
          subjectName: subject.name,
          headers: {
            Authorization: `Discogs token=${config.providers.discogsToken}`,
          },
          timeoutMs: 7000,
        },
      );

      if (res.ok) {
        const json = JSON.parse(res.bodyText) as { results?: DiscogsResult[] };
        for (const r of (json.results ?? []).slice(0, 4)) {
          if (!r.uri || !r.cover_image || r.cover_image.includes('spacer.gif')) continue;
          const discogsUrl = `https://www.discogs.com${r.uri}`;
          const ebayUrl = buildEbayUsedUrl(subject.name, r.title);
          listings.push({
            category: 'merch',
            resolver: 'discogs',
            externalKey: `discogs-${r.id}`,
            title: r.title,
            subtitle: [r.year, (r.format ?? []).slice(0, 2).join(', '), r.country]
              .filter(Boolean)
              .join(' · '),
            whyItMatters: `Collector edition of ${subject.name} available on Discogs Marketplace.`,
            imageUrl: r.cover_image,
            buyUrl: discogsUrl,
            ctaLabel: 'Find on Discogs',
            qualityScore: 86,
            metadata: {
              itemKind: 'discography',
              albumTitle: r.title,
              year: r.year ?? '',
              availability: 'secondary',
              discogsUrl,
              ebayUrl,
              imageFit: 'cover',
            },
            ttlHours: 72,
          });
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return listings;
}
