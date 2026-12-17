import { publicJson } from '../core/publicJson.js';
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { politeFetch, rateSnapshot, RateDeferred, withoutHttpTraces, type MooseProvider } from '../core/rateLimiter.js';
import type { RawSignalInput, SubjectRecord } from '../core/types.js';
import { claimKey, claimsFromProse, resolveSongClaims, songKey, songTitles, type SongClaim } from '../extractors/songClaims.js';
import { wikiEvidence, type Passage } from './wikiEvidence.js';

type Read = (provider: MooseProvider, url: string) => Promise<unknown>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const wikipedia = 'https://en.wikipedia.org/w/api.php?';
const mb = 'https://musicbrainz.org/ws/2/recording';
const api = 'https://api.genius.com';
const params = (values: Record<string, string>) => new URLSearchParams(values).toString();

async function article(artist: string, song: string, read: Read, resume: Resume): Promise<SongClaim[]> {
  if (artist.includes('|')) return [];
  if (!resume.page) {
    const titles = [song + ' (' + artist + ' song)', song + ' (song)', song];
    const data = await read('wikipedia', wikipedia + params({
      action: 'query', prop: 'extracts', exintro: '1', explaintext: '1', exlimit: '3', titles: titles.join('|'), format: 'json',
    })) as { query?: { pages?: Record<string, { title: string; extract?: string; pageid: number }> } };
    const pages = Object.values(data.query?.pages ?? {});
    const page = titles.map(t => pages.find(p => songKey(p.title) === songKey(t))).find(p => {
      if (!p?.extract || !Number.isSafeInteger(p.pageid)) return false;
      const intro = songKey(p.extract.slice(0, 450));
      const by = intro.match(/\b(?:song|single|track|recording)\b[^.!?]{0,75}\bby\s+([^,;.!?]{1,100})/i);
      if (!intro.startsWith('"' + songKey(song) + '"') || !by) return false;
      const credit = by[1].trim();
      const name = songKey(artist);
      return credit === name || (credit.endsWith(' ' + name) &&
        /\b(?:band|group|duo|trio|artist|musician|singer|songwriter|rapper|producer|dj|act|collective)$/.test(
          credit.slice(0, -name.length).trim()));
    });
    if (!page) return [];
    resume.page = { pageid: page.pageid, title: page.title };
  }
  const page = resume.page;
  const parsed = await read('wikipedia', wikipedia + params({
    action: 'parse', pageid: String(page.pageid), prop: 'text', format: 'json',
  })) as { parse?: { pageid: number; text: { '*': string } } };
  if (parsed.parse?.pageid !== page.pageid) return [];
  const base = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(page.title.replace(/ /g, '_'));
  const claims: SongClaim[] = [];
  resume.article = [];
  for (const s of wikiEvidence(parsed.parse.text['*'], page.title, base)) {
    const passages = s.payload?.passages as Passage[];
    // Save structured evidence with the song, including passages which
    // produced no claims. Later extractors can replay it without HTTP.
    resume.article.push({ url: s.sourceUrl!, passages });
    for (const p of passages) {
      if (p.disputed) continue;
      claims.push(...claimsFromProse(song, p.text, { url: s.sourceUrl!, source: 'wikipedia', tier: 'secondary' }));
    }
  }
  return claims;
}

export interface Recording {
  video?: boolean;
  id: string;
  title: string;
  disambiguation?: string;
  'artist-credit'?: { artist: { name: string; id: string } }[];
  relations?: { direction: string; type: string; recording?: { title: string; id: string } }[];
}

async function recording(artist: string, song: string, artistId: string, read: Read, resume: Resume): Promise<SongClaim[]> {
  const escape = (s: string) => s.replace(/["\\]/g, '\\$&');
  const query = 'recording:"' + escape(song) + '" AND ' +
    (uuid.test(artistId) ? 'arid:' + artistId : 'artist:"' + escape(artist) + '"');
  const matches = (item: Recording) => {
    const credit = item['artist-credit']?.[0]?.artist;
    return credit && uuid.test(item.id) && songKey(item.title) === songKey(song)
      && songKey(credit.name) === songKey(artist) && (!uuid.test(artistId) || credit.id === artistId)
      && !/\b(live|remix|demo|instrumental|karaoke|cover|edit|acoustic)\b/i.test(item.disambiguation ?? '');
  };
  if (!resume.recordingId) {
    const data = await read('musicbrainz', mb + '?' + params({ query, fmt: 'json', limit: '10' })) as { recordings?: Recording[] };
    const hits = data.recordings?.filter(matches) ?? [];
    if (!hits.length || new Set(hits.map(h => h['artist-credit']![0].artist.id)).size !== 1) return [];
    const id = hits[0].id;
    resume.recordingId = id;
  }
  const id = resume.recordingId;
  const detail = await read('musicbrainz', mb + '/' + id + '?inc=recording-rels+artist-credits&fmt=json') as Recording;
  if (detail.id !== id || !matches(detail)) return [];
  return sampleClaims(detail);
}

export function sampleClaims(detail: Recording): SongClaim[] {
  const { id, title: song } = detail;
  const claims: SongClaim[] = [];
  for (const r of detail.relations ?? []) {
    if (!['samples material', 'remix'].includes(r.type) || r.direction !== 'forward' || !r.recording || !uuid.test(r.recording.id)) continue;
    const target = r.recording.title.trim();
    if (target && target.length <= 100 && songKey(target) !== songKey(song)) {
      claims.push({ source: 'musicbrainz', tier: 'secondary', relation: r.type === 'remix' ? 'remix_of' : 'samples', target, targetId: r.recording.id,
        url: 'https://musicbrainz.org/recording/' + id });
    }
  }
  return claims;
}

interface GeniusHit { id: number; title: string; primary_artist: { id: number; name: string } }
interface Annotation {
  id: number;
  body?: { plain?: string };
  verified?: boolean;
  authors?: { user?: { artist?: { id?: number } } }[];
}

async function annotations(artist: string, song: string, read: Read, resume: Resume): Promise<SongClaim[]> {
  if (!resume.hit) {
    const data = await read('genius', api + '/search?' + params({ q: artist + ' ' + song })) as {
      response?: { hits?: { type: string; result: GeniusHit }[] };
    };
    const hits = data.response?.hits?.filter(h => h.type === 'song' && songKey(h.result.title) === songKey(song)
      && songKey(h.result.primary_artist.name) === songKey(artist)) ?? [];
    if (hits.length !== 1 || !Number.isSafeInteger(hits[0].result.id)) return [];
    const hit = hits[0].result;
    resume.hit = { id: hit.id, title: hit.title, primary_artist: { name: hit.primary_artist.name, id: hit.primary_artist.id } };
  }
  const hit = resume.hit;
  const refs = await read('genius', api + '/referents?' + params({
    song_id: String(hit.id), text_format: 'plain', per_page: '20',
  })) as { response?: { referents?: { annotatable?: { id: number }; annotations?: Annotation[] }[] } };
  const claims: SongClaim[] = [];
  for (const ref of refs.response?.referents ?? []) {
    if (ref.annotatable?.id !== hit.id) continue;
    for (const a of ref.annotations ?? []) {
      if (!a.body?.plain || !Number.isSafeInteger(a.id)) continue;
      const primary = a.verified && Number.isSafeInteger(hit.primary_artist.id)
        && a.authors?.some(author => author.user?.artist?.id === hit.primary_artist.id);
      claims.push(...claimsFromProse(song, a.body.plain.slice(0, 3000), {
        source: 'genius', tier: primary ? 'primary' : 'community', url: 'https://genius.com/' + a.id,
      }));
    }
  }
  return claims;
}

type Source = SongClaim['source'];
interface Resume {
  article?: { url: string; passages: Passage[] }[];
  page?: { pageid: number; title: string };
  recordingId?: string;
  hit?: GeniusHit;
}

export interface SongRetry {
  unavailable: string[];
  claims: SongClaim[];
  resume?: Resume;
  ready?: Partial<Record<Source, number>>;
}

export async function harvestSongs(subject: SubjectRecord, metadata: Record<string, unknown>,
  titles: string[], request = politeFetch, token = config.providers.geniusAccessToken,
  deadline = Date.now() + 16000, known = new Map<string, SongClaim[]>(),
  retries = new Map<string, SongRetry>(), bulkOnly = false): Promise<RawSignalInput[]> {
  if (subject.blueprint !== 'music-artist') return [];
  const sources: Source[] = ['wikipedia', 'musicbrainz'];
  if (token) sources.push('genius');
  const tasks = songTitles(titles).map(song => {
    const key = songKey(song);
    const retry = retries.get(key);
    const claims = new Map<Source, SongClaim[]>();
    if (retry) {
      for (const source of sources) {
        if (!retry.unavailable.includes(source)) claims.set(source, retry.claims.filter(c => c.source === source));
      }
    }
    if (known.has(key)) claims.set('musicbrainz', known.get(key)!);
    return { song, key, claims, resume: { ...retry?.resume }, ready: { ...retry?.ready },
      failed: [] as Source[], attempted: false };
  });
  const read: Read = async (provider, url) => {
    const r = provider === 'musicbrainz' && request === politeFetch
      ? await publicJson(url, { provider, background: true, deadline, timeoutMs: 5500 },
        data => url.includes('?query=') ? Array.isArray(data.recordings) : !!data.id)
      : await request(url, { provider, background: true, deadline, maxAttempts: 1, timeoutMs: 5500,
      ...(provider === 'genius' && { headers: { Authorization: 'Bearer ' + token } }) });
    if (!r.ok) throw Error('Unavailable provider: ' + provider);
    const data = JSON.parse(r.bodyText);
    if (data?.error || data?.meta?.status >= 400) throw Error('Provider error: ' + provider);
    return data;
  };
  // Each provider pulls one lookup at a time. Slow sources cannot fill the
  // HTTP queue or delay other providers' lookups for the next song.
  await withoutHttpTraces(() => Promise.all(sources.map(async source => {
    if (source === 'musicbrainz' && bulkOnly) return;
    for (const task of tasks) {
      if (task.claims.has(source) || (task.ready[source] ?? 0) > Date.now()) continue;
      const rate = rateSnapshot(source, true);
      if (Date.now() + rate.waitMs + Math.min(rate.latencyMs, 5500) >= deadline ||
          rate.remaining === 0 || rate.cooldownUntil) break;
      task.attempted = true;
      delete task.ready[source];
      try {
        const { song, resume } = task;
        const result = source === 'wikipedia' ? await article(subject.name, song, read, resume)
          : source === 'musicbrainz' ? await recording(subject.name, song, String(metadata.musicbrainzId ?? ''), read, resume)
          : await annotations(subject.name, song, read, resume);
        task.claims.set(source, result);
      } catch (err) {
        if (err instanceof RateDeferred) {
          task.ready[source] = err.until;
          break;
        }
        task.failed.push(source);
      }
    }
  })));
  const signals: RawSignalInput[] = [];
  for (const task of tasks) {
    if (!task.attempted && task.claims.size < sources.length) continue;
    const { song, key } = task;
    const unavailable = sources.filter(source => !task.claims.has(source));
    const claims = sources.flatMap(source => task.claims.get(source) ?? []);
    const connections = resolveSongClaims(song, claims);
    const anchors = new Set(claims.filter(c => c.source !== 'genius' && c.tier === 'secondary').map(claimKey));
    const leads = claims.filter(c => c.source === 'genius').map(c => ({
      ...c, supported: anchors.has(claimKey(c)),
    }));
    signals.push({
      source: 'song-research', signalType: 'song_evidence',
      externalKey: 'song-' + createHash('sha256').update(key).digest('hex').slice(0, 24),
      title: song, sourceUrl: connections[0]?.sourceUrl ?? null,
      content: connections.map(c => c.story).join('\n'),
      payload: { ...(task.resume.article?.length && { article: task.resume.article }), connections, leads, sources: claims.filter(c => c.source !== 'genius'), unavailable,
        ...(unavailable.length && { failed: task.failed, resume: task.resume, ready: task.ready }) },
      ttlDays: 14,
    });
  }
  return signals;
}
