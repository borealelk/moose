import { culturalSeeds, followCulture } from './culturalRelationships.js';
import { publicJson } from '../core/publicJson.js';
import type { EntityRef, Link, RelationshipPlan, Route } from '../core/relationships.js';
import type { RawSignalInput } from '../core/types.js';
import type { Connection } from '../extractors/connections.js';
import { songKey, type SongClaim } from '../extractors/songClaims.js';
import { sampleClaims, type Recording } from '../harvesters/songs.js';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const base = 'https://musicbrainz.org/recording/';
type Credit = { name?: string; artist: { id: string; name: string } };
type Release = {
  id: string; title: string; date?: string; status: string;
  'artist-credit'?: Credit[];
  'release-group'?: { 'primary-type': string; 'secondary-types'?: string[] };
  media?: { format?: string; tracks?: { title: string; 'artist-credit'?: Credit[] }[] }[];
};

function link(c: SongClaim): Link[] {
  if (c.source !== 'musicbrainz' || c.tier !== 'secondary' || !c.targetId || !uuid.test(c.targetId) ||
      !['samples', 'remix_of'].includes(c.relation) || !c.target || c.target.length > 100) return [];
  return [{ relation: c.relation, evidence: c.url, target: { kind: 'recording', id: c.targetId, label: c.target } }];
}

export function musicSeeds(signals: RawSignalInput[]): Route[] {
  const roots: Route[] = [];
  for (const s of signals) {
    if (s.signalType !== 'song_evidence' || !Array.isArray(s.payload?.sources)) continue;
    for (const claim of s.payload.sources as SongClaim[]) {
      if (!claim.url?.startsWith(base)) continue;
      const id = claim.url.slice(base.length);
      if (!uuid.test(id)) continue;
      for (const edge of link(claim)) roots.push({ root: { kind: 'recording', id, label: s.title }, links: [edge] });
    }
  }
  return roots;
}

// The recording lookup nests the track(s) carrying that recording under
// each linked medium. Never infer a pressing from an album name alone.
export async function followRecording(node: EntityRef, request = publicJson): Promise<Link[]> {
  if (node.kind !== 'recording' || !uuid.test(node.id)) return [];
  const url = 'https://musicbrainz.org/ws/2/recording/' + node.id +
    '?inc=artist-credits+releases+release-groups+media+recording-rels&fmt=json';
  const response = await request(url, { provider: 'musicbrainz', background: true, timeoutMs: 7000 },
    d => d.id === node.id && Array.isArray(d['artist-credit']) && Array.isArray(d.releases) && Array.isArray(d.relations));
  if (!response.ok) return [];
  const data: Recording & { releases: Release[] } = JSON.parse(response.bodyText);
  if (data.id !== node.id || songKey(data.title) !== songKey(node.label) || data.video) return [];
  const evidence = base + node.id;
  const edges: Link[] = [];
  const credits = data['artist-credit'] ?? [];
  for (const { artist } of credits) {
    if (artist?.name && uuid.test(artist.id)) edges.push({ relation: 'performed_by', evidence,
      target: { kind: 'artist', id: artist.id, label: artist.name } });
  }
  const performer = credits[0]?.artist;
  if (credits.length === 1 && performer?.name && uuid.test(performer.id) && performer.name.length <= 120) {
    const owned = (c?: Credit[]) => c?.length === 1 && c[0].artist?.id === performer.id;
    const editions: Link[] = [];
    for (const release of data.releases) {
      const group = release['release-group'];
      if (!uuid.test(release.id) || release.status !== 'Official' || !owned(release['artist-credit']) ||
          group?.['primary-type'] !== 'Album' || group['secondary-types']?.length ||
          !release.title || release.title.length > 150 || !/^\d{4}(?:-|$)/.test(release.date ?? '')) continue;
      for (const medium of release.media ?? []) {
        const format = medium.format;
        if (!format || !/^(?:\d{1,2}" )?(?:Vinyl|CD|Cassette)$/i.test(format)) continue;
        if (!medium.tracks?.some(t => songKey(t.title) === songKey(node.label) && owned(t['artist-credit']))) continue;
        editions.push({ relation: 'appears_on', evidence: 'https://musicbrainz.org/release/' + release.id,
          target: { kind: 'release', id: release.id, label: release.title,
            facts: { performer: performer.name, format, year: release.date!.slice(0, 4) } } });
      }
    }
    editions.sort((a, b) => a.target.facts!.year.localeCompare(b.target.facts!.year)
      || Number(/vinyl/i.test(b.target.facts!.format)) - Number(/vinyl/i.test(a.target.facts!.format))
      || a.target.id.localeCompare(b.target.id));
    if (editions.length) edges.push(editions[0]);
  }
  // Continue through supported outgoing links only. Incoming references
  // identify other users of this recording, not its own source material.
  return [...edges, ...sampleClaims(data).flatMap(link)];
}

export const musicRelationships: RelationshipPlan = {
  depth: 3,
  seeds: (signals, artist) => [...musicSeeds(signals), ...culturalSeeds(signals, artist)],
  canExpand: node => ['recording', 'placement', 'film', 'book'].includes(node.kind),
  expand: node => node.kind === 'recording' ? followRecording(node) : followCulture(node),
};

export function recordStories(paths: Route[]): Connection[] {
  const stories: Connection[] = [];
  const seenTargets = new Set<string>();
  for (const { root, links } of paths) {
    const last = links.at(-1);
    if (last?.relation !== 'appears_on' || links.length < 2 || !last.target.facts) continue;
    const { performer, format, year } = last.target.facts;
    const album = last.target.label;
    const recording = links[links.length - 2].target;
    const targetKey = recording.id + ':' + last.target.id;
    if (seenTargets.has(targetKey)) continue;
    const parts = links.slice(0, -1).map((edge, i) => {
      const song = i ? links[i - 1].target.label : root.label;
      return '“' + song + '” ' + (edge.relation === 'samples' ? 'samples' : 'is a remix of') +
        ' “' + edge.target.label + '”.';
    });
    const story = parts.join(' ') + ' Find the recording by ' + performer + ' on ' + album + ' (' + year + ', ' + format + ').';
    if (story.length > 600) continue;
    seenTargets.add(targetKey);
    stories.push({ kind: links[0].relation === 'samples' ? 'Samples' : 'Remixes',
      title: 'Inside “' + root.label + '”', song: root.label, story, sourceUrl: links[0].evidence,
      record: { recordingId: recording.id, releaseId: last.target.id, performer, album, format, year } });
  }
  return stories;
}
