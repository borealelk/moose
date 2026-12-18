import { browseRecordings, recordingIndex } from './recordingPages.js';
import { publicJson } from '../core/publicJson.js';
import { createHash } from 'node:crypto';
import { traverse } from '../core/traversal.js';
import { config } from '../config.js';
import { politeFetch, rateSnapshot, RateDeferred } from '../core/rateLimiter.js';
import type { HarvestContext, RawSignalInput } from '../core/types.js';
import { matchesArtistPage } from '../extractors/connections.js';
import { resolveSongClaims, songKey, songTitles, type SongClaim } from '../extractors/songClaims.js';
import { harvestSongs, sampleClaims, type Recording, type SongRetry } from './songs.js';
import { articleCursor, articlePage } from './articlePages.js';
import { memberEvidence, type MemberPage } from './memberPages.js';
import type { Passage } from './wikiEvidence.js';

type Credit = { artist: { id: string; name: string } };
interface Release {
  'artist-credit': Credit[];
  'release-group': { id: string; title: string; 'primary-type': string; 'secondary-types'?: string[] };
  media?: { tracks?: { recording?: Recording }[] }[];
}
type Node = { kind: 'artist' | 'album' | 'member' | 'song'; id: string; name: string;
  children?: Node[]; recording?: Recording };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);

function albums(releases: Release[], id: string, name: string) {
  const groups = new Map<string, Node>();
  const owned = (credit?: Credit[]) => credit?.[0]?.artist?.id === id &&
    songKey(credit[0].artist.name) === songKey(name);
  for (const release of releases) {
    const group = release['release-group'];
    if (!owned(release['artist-credit']) || !uuid.test(group?.id) || !['Album', 'EP', 'Single'].includes(group['primary-type'] ?? '')
      || group['secondary-types']?.length) continue;
    let album = groups.get(group.id);
    if (!album) {
      album = { kind: 'album', id: group.id, name: group.title, children: [] };
      groups.set(group.id, album);
    }
    for (const medium of release.media ?? []) {
      for (const { recording: r } of medium.tracks ?? []) {
        if (!r || !uuid.test(r.id) || !owned(r['artist-credit']) || !songTitles([r.title]).length ||
          /\b(live|demo|remix|karaoke|edit|acoustic)\b/i.test(r.disambiguation ?? '')) continue;
        album.children!.push({ kind: 'song', id: r.id, name: r.title, recording: r });
      }
    }
  }
  return [...groups.values()];
}

function singles(ctx: HarvestContext) {
  const titles = new Set<string>();
  for (const s of ctx.existingSignals) {
    if (s.source !== 'wikipedia' || !matchesArtistPage(ctx.subject.name, s.title.split(' — ')[0])) continue;
    const paragraphs = s.payload?.passages as Passage[] | undefined;
    for (const p of paragraphs ?? [{ text: s.content, disputed: false }]) {
      if (p.disputed) continue;
      for (const m of p.text.matchAll(/\b(?:song|single|track)[, ]+"([^"]{1,120})"/gi)) {
        if (songTitles([m[1]]).length) titles.add(m[1]);
      }
    }
  }
  return [...titles];
}

interface Task {
  title: string;
  path?: Pick<Node, 'kind' | 'id' | 'name'>[];
  catalog?: SongClaim[];
  verification?: { via: 'release' | 'recording' | 'no-match'; recordingId?: string };
  retry?: SongRetry;
  failures?: number;
  readyAt?: number;
}

interface Cursor {
  memberVisits?: Record<string, { done?: boolean; retryAt?: number; failures?: number }>;
  pending: Task[];
  nextOffset: number | null;
  round: number;
  catalogFailures: number;
  catalogReadyAt: number;
  delaySeconds: number;
}

function backoff(failures: number) {
  return Math.min(6 * 3600, 60 * 2 ** Math.min(failures - 1, 9));
}

function taskPriority(task: Task): number {
  if (task.catalog?.length) return 0;
  if (task.catalog || task.verification?.via === 'release' || task.verification?.via === 'recording') return 1;
  if (!task.path?.[0]?.id?.startsWith('discogs:')) return 2;
  return 3;
}

function queueTracks(root: Node, queue: Map<string, Task>, completed: Set<string>) {
  // The provider bounds the page. Never drop the tail of a large track list.
  const nodes = 1 + (root.children ?? []).reduce((n, child) => n + 1 + (child.children?.length ?? 0), 0);
  const paths = traverse(root, n => n.kind + ':' + n.id, n => n.children ?? [], { depth: 2, nodes });
  for (const path of paths) {
    const track = path.at(-1)!;
    if (!track.recording) continue;
    const key = songKey(track.name);
    if (completed.has(key)) continue;
    const prior = queue.get(key);
    if (!Array.isArray(track.recording.relations)) {
      if (!prior) queue.set(key, { title: track.name });
      continue;
    }
    const catalog = sampleClaims(track.recording);
    if (prior?.catalog && prior.catalog.length >= catalog.length) continue;
    queue.set(key, { ...prior, title: track.name, catalog, readyAt: undefined,
      verification: { via: 'release', recordingId: track.id },
      path: path.map(({ kind, id, name }) => ({ kind, id, name })) });
  }
}

export async function expandArtist(ctx: HarvestContext, previous: RawSignalInput[] = [],
  request = politeFetch, token = config.providers.geniusAccessToken): Promise<RawSignalInput[]> {
  const { subject, accumulatedMetadata: meta } = ctx;
  const id = String(meta.musicbrainzId ?? '');
  const key = uuid.test(id) ? id : 'article';
  const now = Date.now();
  const deadline = now + 16000;
  const last = previous.find(s => s.signalType === 'catalog_page' && s.externalKey === key);
  const saved = last?.payload as unknown as Cursor | undefined;
  // New leads can wake a finished artist. Only a refresh restarts release enumeration.
  const cursor: Cursor = saved && (saved.delaySeconds || !ctx.refresh) ? { ...saved } : {
    pending: [], nextOffset: uuid.test(id) ? 0 : null, round: saved?.round ?? 0,
    catalogFailures: 0, catalogReadyAt: 0, delaySeconds: 0,
  };
  const cached = previous.filter(s => s.signalType === 'song_evidence');
  const completed = new Set(cached.filter(s => Array.isArray(s.payload?.unavailable) &&
    !s.payload.unavailable.length).map(s => songKey(s.title)));
  const queue = new Map<string, Task>();
  // A profile may arrive after article research started. Carry over its
  // remaining tasks and provider deadlines without inheriting page offsets.
  const article = key !== 'article' ? previous.find(s => s.signalType === 'catalog_page'
    && s.externalKey === 'article')?.payload as unknown as Cursor | undefined : undefined;
  for (const task of [...(article?.pending ?? []), ...cursor.pending]) {
    if (!completed.has(songKey(task.title))) queue.set(songKey(task.title), { ...task });
  }
  // An unavailable provider may still have retries when a new refresh arrives.
  // Keep those deadlines while allowing new releases to enter the queue.
  if (ctx.refresh && cursor.nextOffset === null && uuid.test(id) &&
      cursor.pending.every(t => t.retry)) cursor.nextOffset = 0;
  const backlog = previous.find(s => s.signalType === 'article_page')?.payload?.remaining as RawSignalInput[] | undefined;
  const batch = articlePage(subject.name, backlog ?? []);
  if (!saved?.delaySeconds || ctx.refresh || batch.signals.length) {
    for (const title of singles({ ...ctx, existingSignals: [...ctx.existingSignals, ...batch.signals] })) {
      const normalized = songKey(title);
      if (!completed.has(normalized) && !queue.has(normalized)) queue.set(normalized, { title });
    }
  }

  // Tracklists are leads only. Reuse existing evidence and pending work
  // across editions, providers and pages, even after enumeration started.
  // Bound unverified Discogs-only queue entries per artist so MusicBrainz
  // research isn't buried under hundreds of unverified album cuts.
  const MAX_DISCOGS_PENDING = 40;
  let discogsPending = [...queue.values()].filter(t => taskPriority(t) === 3).length;
  for (const signal of ctx.existingSignals) {
    if (discogsPending >= MAX_DISCOGS_PENDING) break;
    if (signal.source !== 'discogs' || signal.signalType !== 'tracklist' ||
        signal.payload?.artist !== meta.discogsId || !Array.isArray(signal.payload?.tracks)) continue;
    for (const title of songTitles(signal.payload.tracks)) {
      if (discogsPending >= MAX_DISCOGS_PENDING) break;
      const normalized = songKey(title);
      if (!completed.has(normalized) && !queue.has(normalized)) {
        queue.set(normalized, { title, path: [{ kind: 'album', id: 'discogs:' + signal.payload.releaseId, name: signal.title }] });
        discogsPending++;
      }
    }
  }

  let pageUrl = last?.sourceUrl;
  const members = new Map<string, MemberPage>();
  for (const s of ctx.existingSignals) {
    if (s.source !== 'wikipedia' || !Array.isArray(s.payload?.memberPages)) continue;
    for (const member of s.payload.memberPages as MemberPage[]) members.set(songKey(member.name), member);
  }
  for (const m of Array.isArray(meta.members) ? meta.members : []) {
    if (!uuid.test(m?.mbid) || typeof m.name !== 'string') continue;
    const k = songKey(m.name);
    members.set(k, { name: m.name, id: m.mbid, page: members.get(k)?.page ?? m.name });
  }
  const visits = cursor.memberVisits = { ...(ctx.refresh ? {} : cursor.memberVisits) };
  const roster = [...members.values()];
  const nextMember = roster.find(m => !visits[m.id]?.done && (visits[m.id]?.retryAt ?? 0) <= now);
  async function visit(member: MemberPage) {
    try {
      const res = await request('https://en.wikipedia.org/w/api.php?action=parse&prop=text&format=json&page=' +
        encodeURIComponent(member.page), { provider: 'wikipedia', background: true, deadline, maxAttempts: 1, timeoutMs: 5000 });
      if (!res.ok && res.status !== 404) throw Error('Member article unavailable');
      const data = res.ok ? JSON.parse(res.bodyText) : {};
      if (res.ok && !data.parse && data.error?.code !== 'missingtitle') throw Error('Invalid member article');
      const signals = data.parse ? memberEvidence(member, subject.name, data.parse) : [];
      visits[member.id] = { done: true };
      return signals;
    } catch (err) {
      const failures = (visits[member.id]?.failures ?? 0) + 1;
      visits[member.id] = { failures, retryAt: err instanceof RateDeferred ? err.until : Date.now() + backoff(failures) * 1000 };
      return [];
    }
  }
  const direct: RawSignalInput[] = [];
  const pages: RawSignalInput[] = [];
  // Enumerate independently of the Wikipedia/Genius backlog. Spend at most
  // one MusicBrainz page request per turn, advancing by actual page size.
  const hasIdentity = uuid.test(id);
  const bulkOnly = hasIdentity || ctx.identityRetryAt != null;
  const releaseTurn = cursor.nextOffset !== null;
  if (cursor.nextOffset !== null && cursor.catalogReadyAt <= now) {
    const offset = cursor.nextOffset;
    pageUrl = 'https://musicbrainz.org/ws/2/release?artist=' + id +
      '&type=album%7Cep%7Csingle&status=official&inc=release-groups+recordings+artist-credits+recording-level-rels+recording-rels' +
      '&limit=20&fmt=json' + (offset ? '&offset=' + offset : '');
    try {
      const options = { provider: 'musicbrainz' as const, background: true, deadline, timeoutMs: 5500, maxAttempts: 1 };
      const res = request === politeFetch
        ? await publicJson(pageUrl, options, d => Array.isArray(d.releases) && Number.isSafeInteger(d['release-count'])
          && d['release-count'] >= 0 && (d.releases.length || d['release-count'] <= offset)
          && (d['release-offset'] ?? offset) === offset)
        : await request(pageUrl, options);
      if (!res.ok) throw Error('Catalog unavailable');
      const data = JSON.parse(res.bodyText);
      const count = data['release-count'];
      if (!Array.isArray(data.releases) || !Number.isSafeInteger(count) || count < 0 ||
          (!data.releases.length && count > offset) ||
          (data['release-offset'] != null && data['release-offset'] !== offset)) throw Error('Invalid release page');
      const children = albums(data.releases, id, subject.name);
      const roster = Array.isArray(meta.members) ? meta.members : [];
      const members: Node[] = roster.filter(m => uuid.test(m?.mbid) && typeof m.name === 'string')
        .map(m => ({ kind: 'member', name: m.name, id: m.mbid }));
      queueTracks({ kind: 'artist', name: subject.name, id, children: [...members, ...children] }, queue, completed);
      const next = offset + data.releases.length;
      cursor.nextOffset = next < count ? next : null;
      cursor.round++;
      cursor.catalogFailures = cursor.catalogReadyAt = 0;
      // Surface bulk credits immediately while keeping the deeper lookup queued.
      const published = new Set(cached.filter(s => s.content).map(s => songKey(s.title)));
      for (const [k, task] of queue) {
        if (!task.catalog?.length || published.has(k)) continue;
        const sources = task.catalog;
        const connections = resolveSongClaims(task.title, sources);
        direct.push({ source: 'song-research', signalType: 'song_evidence', title: task.title,
          externalKey: 'song-' + hash(k), sourceUrl: sources[0].url, ttlDays: 14,
          content: connections.map(c => c.story).join('\n'), payload: { sources, connections, path: task.path } });
      }
    } catch (err) {
      cursor.catalogReadyAt = err instanceof RateDeferred ? err.until : Date.now() + backoff(++cursor.catalogFailures) * 1000;
    }
  }

  const gear = nextMember ? visit(nextMember) : [];
  const needsCredits = (task: Task) => !task.catalog &&
    (!task.retry || task.retry.unavailable.includes('musicbrainz'));
  let browsing = false;
  if (hasIdentity && cursor.nextOffset === null && [...queue.values()].some(needsCredits)) {
    let index = recordingIndex(id, previous);
    const applyIndex = () => {
      for (const [title, task] of queue) {
        if (!needsCredits(task)) continue;
        const entry = index.entries.get(title);
        if (!entry && index.offset !== null) continue;
        task.catalog = entry?.claims ?? [];
        task.verification = entry ? { via: 'recording', recordingId: entry.id } : { via: 'no-match' };
        task.readyAt = undefined;
      }
      return [...queue.values()].some(needsCredits);
    };
    browsing = applyIndex();
    if (browsing && !releaseTurn && index.offset !== null && cursor.catalogReadyAt <= now) {
      try {
        const page = await browseRecordings(id, index.offset, deadline, request);
        pages.push(page);
        index = recordingIndex(id, [...previous, page]);
        cursor.catalogFailures = cursor.catalogReadyAt = 0;
        browsing = applyIndex();
      } catch (err) {
        cursor.catalogReadyAt = err instanceof RateDeferred ? err.until :
          Date.now() + backoff(++cursor.catalogFailures) * 1000;
      }
    }
  }

  const due = [...queue.values()].filter(task => (task.readyAt ?? 0) <= now)
    .sort((a, b) => (a.failures ?? 0) - (b.failures ?? 0) || taskPriority(a) - taskPriority(b));
  const known = new Map<string, SongClaim[]>();
  const retries = new Map<string, SongRetry>();
  for (const task of due) {
    if (task.catalog) known.set(songKey(task.title), task.catalog);
    if (task.retry) retries.set(songKey(task.title), task.retry);
  }
  const researched = await harvestSongs(subject, meta, due.map(t => t.title), request, token, deadline, known, retries, bulkOnly);
  const evidence = new Map(direct.map(s => [songKey(s.title), s]));
  for (const signal of researched) {
    const k = songKey(signal.title);
    const task = queue.get(k)!;
    const payload = signal.payload!;
    if (task.path) payload.path = task.path;
    if (task.verification) payload.musicbrainz = task.verification;
    evidence.set(k, signal);
    queue.delete(k);
    const unavailable = payload.unavailable as string[];
    if (unavailable.length) {
      const failed = payload.failed as SongClaim['source'][];
      const failures = (task.failures ?? 0) + Number(failed.length > 0);
      const ready = payload.ready as NonNullable<SongRetry['ready']>;
      for (const source of failed) ready[source] = Date.now() + backoff(failures) * 1000;
      const claims = [...payload.sources as SongClaim[], ...payload.leads as SongClaim[]];
      const retry = { unavailable, claims, ready, resume: payload.resume as SongRetry['resume'] };
      queue.set(k, { ...task, failures, retry, readyAt: undefined });
    }
  }
  cursor.pending = [...queue.values()];
  const next = (source: SongClaim['source']) => Date.now() + rateSnapshot(source, true).waitMs;
  const available = { wikipedia: next('wikipedia'), genius: next('genius'), musicbrainz: next('musicbrainz') };
  let wake = cursor.nextOffset !== null || browsing
    ? Math.max(cursor.catalogReadyAt, available.musicbrainz) : Infinity;
  for (const task of cursor.pending) {
    let dueAt = Infinity;
    for (const source of ['wikipedia','musicbrainz','genius'] as const) {
      if ((source === 'genius' && !token) || (source === 'musicbrainz' && (task.catalog || bulkOnly))) continue;
      if (task.retry && !task.retry.unavailable.includes(source)) continue;
      dueAt = Math.min(dueAt, Math.max(available[source], task.retry?.ready?.[source] ?? 0));
    }
    if (Number.isFinite(dueAt)) {
      task.readyAt = Math.max(task.readyAt ?? 0, dueAt);
      wake = Math.min(wake, task.readyAt);
    } else if (needsCredits(task) && ctx.identityRetryAt != null && !hasIdentity) {
      wake = Math.min(wake, ctx.identityRetryAt);
    }
  }
  const memberSignals = await gear;
  if (batch.remaining.length) wake = Math.min(wake, Date.now());
  for (const m of roster) if (!visits[m.id]?.done)
    wake = Math.min(wake, Math.max(available.wikipedia, visits[m.id]?.retryAt ?? 0));
  cursor.delaySeconds = Number.isFinite(wake) ? Math.max(1, Math.ceil((wake - Date.now()) / 1000)) : 0;
  const signals = [...batch.signals, ...memberSignals, ...pages, ...evidence.values()];
  if (backlog?.length) signals.push(articleCursor(subject.name, batch.remaining));
  // Write progress last. An interruption can repeat a lookup but cannot skip one.
  if (roster.length || uuid.test(id) || cursor.delaySeconds || saved?.delaySeconds) {
    signals.push({ source: 'musicbrainz', signalType: 'catalog_page', externalKey: key,
      title: subject.name, content: '', sourceUrl: pageUrl, payload: { ...cursor }, ttlDays: 90 });
  }
  return signals;
}
