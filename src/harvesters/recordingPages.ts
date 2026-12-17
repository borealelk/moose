import { publicJson } from '../core/publicJson.js';
import { politeFetch } from '../core/rateLimiter.js';
import type { RawSignalInput } from '../core/types.js';
import { songKey, songTitles, type SongClaim } from '../extractors/songClaims.js';
import { sampleClaims, type Recording } from './songs.js';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
interface Entry { title: string; id: string; claims: SongClaim[] }
interface Page {
  artist: string;
  offset: number;
  next: number | null;
  entries: Entry[];
}

// Stored apart from the mutable song queue so later Discogs arrivals can
// reuse earlier pages. Never infer absence across a missing or expired page.
export function recordingIndex(artist: string, signals: RawSignalInput[]) {
  const pages = new Map<number, Page>();
  for (const s of signals) {
    if (s.signalType !== 'recording_page' || s.payload?.artist !== artist) continue;
    const page = s.payload as unknown as Page;
    pages.set(page.offset, page);
  }
  const entries = new Map<string, Entry>();
  let offset: number | null = 0;
  while (offset !== null) {
    const page: Page | undefined = pages.get(offset);
    if (!page || (page.next !== null && page.next <= offset)) break;
    for (const entry of page.entries) {
      const key = songKey(entry.title);
      const prior = entries.get(key);
      if (!prior || entry.claims.length > prior.claims.length) entries.set(key, entry);
    }
    offset = page.next;
  }
  return { entries, offset };
}

interface ResponsePage {
  'recording-count': number;
  'recording-offset': number;
  recordings: Recording[];
}

export async function browseRecordings(artist: string, offset: number, deadline: number,
  request = politeFetch): Promise<RawSignalInput> {
  const url = 'https://musicbrainz.org/ws/2/recording?artist=' + artist +
    '&inc=artist-credits+recording-rels&limit=100&offset=' + offset + '&fmt=json';
  const options = { provider: 'musicbrainz' as const, background: true, deadline, timeoutMs: 6500, maxAttempts: 1 };
  function valid(page: ResponsePage) {
    const count = page?.['recording-count'];
    return Number.isSafeInteger(count) && count >= 0 && page['recording-offset'] === offset &&
      Array.isArray(page.recordings) && (page.recordings.length > 0 || count <= offset) &&
      page.recordings.every(r => r && uuid.test(r.id) && typeof r.title === 'string' &&
        Array.isArray(r.relations) && Array.isArray(r['artist-credit']));
  }
  const res = request === politeFetch ? await publicJson(url, options, valid) : await request(url, options);
  if (!res.ok) throw Error('Recording page unavailable');
  const data: ResponsePage = JSON.parse(res.bodyText);
  if (!valid(data)) throw Error('Incomplete recording page');
  const entries = data.recordings.filter(r => r['artist-credit']?.[0]?.artist?.id === artist &&
      !r.video && songTitles([r.title]).length &&
      !/\b(live|remix|demo|instrumental|karaoke|cover|edit|acoustic)\b/i.test(r.disambiguation ?? ''))
    .map(r => ({ title: r.title, id: r.id, claims: sampleClaims(r) }));
  const end = offset + data.recordings.length;
  return { source: 'musicbrainz', signalType: 'recording_page', externalKey: 'recordings-' + artist + '-' + offset,
    title: 'Recording credits', content: '', sourceUrl: url, ttlDays: 14,
    payload: { artist, offset, next: end < data['recording-count'] ? end : null, entries } };
}
