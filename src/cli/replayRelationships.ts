import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { extractRelationships, type Relationship } from '../extractors/relationships.js';
import { extractConnections, type Connection, matchesArtistPage } from '../extractors/connections.js';
import type { RawSignalInput } from '../core/types.js';
import { digest, type Artist } from '../core/storyBenchmark.js';

const round = process.argv[2];
if (!/^[1-9]\d*$/.test(round)) throw Error('Pass a completed round number.');
const base = 'data/story-benchmark-v' + round;
const load = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const split = load(base + '/split.json');
const code = ['relationships', 'connections', 'arguments'].map(file =>
  readFileSync('src/extractors/' + file + '.ts', 'utf8')).join('\n');
const folder = base + '/replay-' + digest(code).slice(0, 12);
mkdirSync(folder, { recursive: true });

function score(artists: Artist[], rows: Connection[][]) {
  return { artists: artists.length, withStories: rows.filter(row => row.length).length,
    stories: rows.flat().length, structured: rows.flat().filter(s => s.relationship).length };
}

for (const group of ['baseline', 'reserve']) {
  const dir = base + '/' + group;
  const artists: Artist[] = split[group];
  if (load(dir + '/summary.json').attempted !== artists.length) throw Error('Incomplete cohort');
  const before: Connection[][] = [], after: Connection[][] = [];
  const review: Array<{ artist: string; original: Connection[]; stories: Connection[]; claims: Relationship[] }> = [];
  for (const a of artists) {
    const row: { artist: Artist; signals: RawSignalInput[]; stories: Connection[] } = load(dir + '/' + a.pageid + '.json');
    if (row.artist.pageid !== a.pageid) throw Error('Unexpected sample');
    before.push(row.stories);
    const claims: Relationship[] = [];
    for (const signal of row.signals) {
      // Never score the relationships that were cached by the original engine.
      const relationships = matchesArtistPage(a.name, a.title) ? extractRelationships(a.name, signal) : [];
      signal.payload = { ...signal.payload, relationships };
      claims.push(...relationships);
    }
    const stories = extractConnections(a.name, row.signals);
    after.push(stories);
    if (row.stories.length || stories.length) review.push({ artist: a.name, original: row.stories,
      stories, claims });
  }
  const summary = { group, before: score(artists, before), after: score(artists, after) };
  console.log(summary);
  if (round === '2' && group === 'reserve') {
    const selected: string[][] = load('benchmarks/development-relationships.json');
    const extracted = selected.filter(([artist, from, predicate, to]) =>
      review.find(r => r.artist === artist)?.claims.some(r =>
        r.from.name === from && r.relation === predicate && r.to.name === to));
    console.log('Uncapped replay', extracted.length, '/', selected.length);
    for (const [version, output] of [['original', before], ['replay', after]] as const) {
      const missing = selected.filter(([artist, from, predicate, to]) =>
        !output[artists.findIndex(a => a.name === artist)]?.some(({ relationship: r }) =>
          r?.from.name === from && r.relation === predicate && r.to.name === to));
      console.log(version, selected.length - missing.length, '/', selected.length, 'selected development facts');
      if (version === 'replay') console.log('Misses', missing);
    }
  }
  writeFileSync(folder + '/' + group + '.json', JSON.stringify({ summary, review }, null, 2));
}
console.log(folder);
