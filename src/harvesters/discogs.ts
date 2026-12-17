import { config } from '../config.js';
import { cachedProjection } from '../core/publicJson.js';
import { politeFetch, rateSnapshot, RateDeferred } from '../core/rateLimiter.js';
import type { SubjectRecord, RawSignalInput } from '../core/types.js';
import { songTitles } from '../extractors/songClaims.js';

type Credit = { id: number };
interface Release {
  id: number; main_release?: number; role: string; type: string;
  title: string; artists?: Credit[]; year?: number;
  formats?: { descriptions?: string[] }[];
  tracklist?: { title: string; type_: string; artists?: Credit[] }[];
}
export interface DiscogsCursor { artist: string; page: number; pending: number[]; last: boolean }
type Page = { releases: Release[]; pagination: { pages: number; page: number } };
const id = (n: number) => Number.isSafeInteger(n) && n > 0;

// Use a release's actual credits. A master can be a single or a compilation.
export function releaseTracks(release: Release, artist: string) {
  const owned = (credits?: Credit[]) => credits?.length === 1 && String(credits[0].id) === artist;
  if (!owned(release.artists)) return [];
  const formats = release.formats?.flatMap(f => f.descriptions ?? []) ?? [];
  if (formats.some(f => /compilation|unofficial|mixed|live|remix/i.test(f))) return [];
  return songTitles((release.tracklist ?? []).filter(t => t.type_ === 'track' &&
    (!t.artists?.length || owned(t.artists))).map(t => t.title));
}

export async function discogsStep(subject: SubjectRecord, artist: string, saved?: DiscogsCursor,
  request = politeFetch, token = config.providers.discogsToken): Promise<{ cursor?: DiscogsCursor; signal?: RawSignalInput }> {
  if (!token || !/^[1-9]\d*$/.test(artist)) return {};
  const cursor: DiscogsCursor = saved?.artist === artist ? structuredClone(saved)
    : { artist, page: 1, pending: [], last: false };
  async function read(path: string) {
    const res = await request('https://api.discogs.com/' + path, {
      provider: 'discogs', maxAttempts: 1, timeoutMs: 6000, subjectId: subject.id, subjectName: subject.name,
      headers: { Authorization: 'Discogs token=' + token },
    });
    if (res.status === 404) return null;
    if (res.status === 429 || res.status === 503) throw new RateDeferred(Date.now() + rateSnapshot('discogs').waitMs);
    if (!res.ok) throw Error('Discogs HTTP ' + res.status);
    return JSON.parse(res.bodyText);
  }
  const ttl = 6 * 3600000;
  if (!cursor.pending.length) {
    const path = 'artists/' + artist + '/releases?sort=year&sort_order=asc&per_page=100&page=' + cursor.page;
    const page = await cachedProjection('discogs', 'main-v1:' + path, ttl, async () => {
      const data: Page | null = await read(path);
      if (!data) return null;
      if (data.pagination?.page !== cursor.page || !Number.isInteger(data.pagination.pages) ||
          !Array.isArray(data.releases)) throw Error('Invalid Discogs artist page');
      const releases = data.releases.filter(r => r.role === 'Main' && ['master','release'].includes(r.type))
        .map(r => r.type === 'master' ? r.main_release ?? 0 : r.id).filter(id);
      return { releases: [...new Set(releases)], last: data.pagination.pages <= cursor.page };
    }, value => !!value);
    if (!page) return {};
    cursor.page++;
    cursor.pending = [...page.releases];
    cursor.last = page.last;
    return cursor.pending.length || !cursor.last ? { cursor } : {};
  }

  const releaseId = cursor.pending.shift()!;
  const record = await cachedProjection('discogs', 'tracks-v1:' + artist + '/' + releaseId, ttl, async () => {
    const release: Release | null = await read('releases/' + releaseId);
    if (!release) return null;
    if (release.id !== releaseId || !release.title || !Array.isArray(release.tracklist))
      throw Error('Invalid Discogs release');
    return { artist, releaseId, album: release.title, year: release.year, tracks: releaseTracks(release, artist) };
  }, value => !!value);
  const signal: RawSignalInput | undefined = record?.tracks.length ? {
    source: 'discogs', signalType: 'tracklist', externalKey: 'release-' + releaseId,
    title: record.album, content: '', payload: record, ttlDays: 0.25,
    sourceUrl: 'https://www.discogs.com/release/' + releaseId,
  } : undefined;
  return { cursor: cursor.pending.length || !cursor.last ? cursor : undefined, signal };
}
