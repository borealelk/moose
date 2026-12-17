import type { RawSignalInput, ResolvedListingInput, SubjectRecord } from '../core/types.js';
import { songKey } from '../extractors/songClaims.js';
import { culturalStories } from '../blueprints/culturalRelationships.js';
import { musicRelationships, recordStories } from '../blueprints/musicRelationships.js';
import { walk, type Graph } from '../core/relationships.js';
import { extractConnections } from '../extractors/connections.js';
import { politeFetch } from '../core/rateLimiter.js';
import type { Connection } from '../extractors/connections.js';

import { resolveBook, normalize, type Context } from './bookEditions.js';
export { retailerOffer, validIsbn } from './bookEditions.js';
export async function resolveStoryBooks(stories: Connection[], ctx: Context, request = politeFetch): Promise<Connection[]> {
  return Promise.all(stories.map(async story => {
    if (!story.work || story.edition) return story;
    try {
      const edition = await resolveBook(story.work, ctx, request);
      if (edition) return { ...story, edition };
    } catch { /* Catalog failures leave the sourced story intact. */ }
    return story;
  }));
}

export function selectStories(subject: Pick<SubjectRecord, 'name'>, signals: RawSignalInput[],
  metadata: Record<string, unknown>) {
  const members = Array.isArray(metadata.members)
    ? metadata.members.map(m => m?.name).filter((n): n is string => typeof n === 'string') : [];
  const artistStories = extractConnections(subject.name, signals, members);
  const graph = signals.find(s => s.signalType === 'relationship_graph')?.payload?.graph as Graph | undefined;
  const paths = walk(musicRelationships, musicRelationships.seeds(signals, subject.name), graph ?? {}).paths;
  const records = recordStories(paths);
  const culture = culturalStories(paths);
  const ranked = signals.filter(s => s.signalType === 'song_evidence')
    .flatMap(s => (s.payload?.connections as Connection[] | undefined) ?? [])
    .sort((a, b) => Number(!!b.corroborated) - Number(!!a.corroborated));
  const songs: Connection[] = [];
  const seen = new Set<string>();
  const editions = new Set<string>();
  const linked = new Set(records.map(r => songKey(r.song!)));
  for (const story of [...records, ...ranked]) {
    if (story.record && editions.has(story.record.releaseId)) continue;
    if (!story.record && story.song && linked.has(songKey(story.song))) continue;
    const key = songKey(story.song ?? story.title);
    if (seen.has(key)) continue;
    seen.add(key);
    if (story.record) editions.add(story.record.releaseId);
    songs.push(story);
  }
  // Give each resolved category a turn before repeats. Prefer a resolved
  // film or edition over the original mention of the same work.
  const unique = new Map<string, Connection>();
  const kinds = new Set<string>();
  const featured = [...culture, ...records].filter(s => {
    if (kinds.has(s.kind)) return false;
    kinds.add(s.kind);
    return true;
  });
  for (const story of [...featured, ...culture, ...songs.slice(0, 2), ...artistStories, ...songs.slice(2)]) {
    const placement = story.relationship?.relation === 'featured_in' ? story.relationship.from.name : undefined;
    const song = story.song ?? placement;
    const key = story.work ? 'book:' + normalize(story.work.title) : song ? 'song:' + songKey(song)
      : 'story:' + normalize(story.story);
    if (!unique.has(key)) unique.set(key, story);
  }
  const allUnique = [...unique.values()];
  return { selected: allUnique, allUnique, paths, members };
}

export async function discoverStories(subject: SubjectRecord, signals: RawSignalInput[],
  metadata: Record<string, unknown>, listings: ResolvedListingInput[]) {
  const albums = listings.map(l => l.metadata?.albumTitle).filter((a): a is string => typeof a === 'string');
  const { selected, paths, members } = selectStories(subject, signals, metadata);
  // A scheduled catalog lookup owns retries for its work. Do not issue
  // a second request while rendering the source story. Bound live book lookups per pass.
  const scheduled = new Set(paths.filter(p => p.links[0].target.kind === 'book')
    .map(p => normalize(p.links[0].target.label)));
  const pending = selected.filter(s => s.work && !s.edition && !scheduled.has(normalize(s.work.title))).slice(0, 5);
  const resolved = await resolveStoryBooks(pending, {
    id: subject.id, name: subject.name, members, albums,
  });
  return selected.map(s => resolved[pending.indexOf(s)] ?? s);
}
