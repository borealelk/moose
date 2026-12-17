import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pool } from '../core/db.js';
import { politeFetch, withoutHttpTraces } from '../core/rateLimiter.js';
import { digest, splitArtists, type Artist } from '../core/storyBenchmark.js';
import type { RawSignalInput, SubjectRecord } from '../core/types.js';
import { matchesArtistPage, type Connection } from '../extractors/connections.js';
import { harvestWikipediaPage } from '../harvesters/wikipedia.js';
import { discoverStories } from '../resolvers/storyBooks.js';

const categories = [
  "American indie rock groups",
  "English electronic music groups",
  "American hip-hop groups",
  "Canadian rock music groups",
  "Japanese alternative rock groups"
];
const round = process.argv[3] ?? '4';
if (!/^[1-9]\d*$/.test(round)) throw Error('Expected a positive round number.');
const dir = 'data/story-benchmark-v' + round;
const manifest = dir + '/split.json';
const save = (path: string, data: unknown) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const load = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

async function prepare() {
  if (existsSync(manifest)) throw Error('Sample already frozen. Use baseline.');
  const { rows } = await pool.query(`SELECT name, enriched_metadata->>'wikipediaTitle' AS title
    FROM moose.subjects WHERE blueprint = 'music-artist'`);
  // Published results count as seen even on a fresh checkout. Local frozen
  // cohorts also stay excluded, including interrupted or abandoned runs.
  const seen = new Set<number>();
  for (const file of readdirSync('benchmarks').filter(f => /^stories-\d+\.json$/.test(f))) {
    const past = load('benchmarks/' + file);
    for (const id of [...past.baseline.pageIds, ...past.reserve.pageIds]) seen.add(id);
  }
  const known: string[] = rows.flatMap(r => [r.name, r.title].filter(Boolean));
  if (existsSync(dir + '/exclusions.json')) known.push(...load(dir + '/exclusions.json'));
  for (const file of readdirSync('data').filter(f => /^story-benchmark-v\d+$/.test(f))) {
    const path = 'data/' + file + '/split.json';
    if (!existsSync(path)) continue;
    const past = load(path);
    for (const a of [...past.baseline, ...past.reserve]) {
      seen.add(a.pageid);
      known.push(a.name);
    }
  }
  const candidates: Artist[] = [];
  const sampleCategories: string[] = existsSync(dir + '/categories.json') ? load(dir + '/categories.json') : categories;
  for (const category of sampleCategories) {
    const url = 'https://en.wikipedia.org/w/api.php?action=query&list=categorymembers&cmtitle=Category:'
      + encodeURIComponent(category.replaceAll(' ', '_')) + '&cmnamespace=0&cmlimit=500&format=json';
    let next = '';
    do {
      const res = await politeFetch(url + next, { provider: 'wikipedia' });
      if (!res.ok) throw Error('Category lookup failed: ' + category);
      const page = JSON.parse(res.bodyText);
      for (const { title, pageid } of page.query.categorymembers) {
        if (!seen.has(pageid)) candidates.push({ title, pageid, category, name: title });
      }
      next = page.continue ? '&' + new URLSearchParams(page.continue) : '';
    } while (next);
  }
  const split = splitArtists(candidates, known);
  if (split.baseline.length !== sampleCategories.length * 10) throw Error('Missing category in sample');
  save(manifest, { excludedSubjects: rows.length, ...split });
  console.log('Excluded catalog:', rows.length, 'Baseline:', split.baseline.length,
    'Reserve:', split.reserve.length, 'Split SHA256:', digest(JSON.stringify(split)));
}

async function run(group: 'baseline' | 'reserve') {
  const split = load(manifest);
  const artists: Artist[] = split[group];
  const folder = dir + '/' + group;
  mkdirSync(folder, { recursive: true });
  if (existsSync(folder + '/summary.json')) {
    console.log(load(folder + '/summary.json'));
    return;
  }
  const code = ['extractors/arguments', 'extractors/connections', 'extractors/relationships', 'harvesters/wikiEvidence', 'resolvers/storyBooks', 'harvesters/wikipedia', 'core/storyBenchmark', 'cli/benchmarkStories']
    .map(path => readFileSync('src/' + path + '.ts', 'utf8')).join('\n');
  const fingerprint = digest(JSON.stringify(split) + code);
  const lock = folder + '/run.json';
  if (!existsSync(lock)) save(lock, { fingerprint, started: new Date().toISOString() });
  if (load(lock).fingerprint !== fingerprint) throw Error('Frozen sample or engine changed during run.');
  for (const [i, artist] of artists.entries()) {
    const path = folder + '/' + artist.pageid + '.json';
    if (existsSync(path)) continue;
    const subject: SubjectRecord = {
      id: 'wiki-' + artist.pageid, blueprint: 'music-artist', name: artist.name, normalizedName: artist.name,
      externalKey: 'wiki:' + artist.pageid, context: {}, enrichedMetadata: {}, harvestedAt: null, resolvedAt: null,
    };
    let signals: RawSignalInput[] = [];
    let failed = false;
    try {
      signals = (await harvestWikipediaPage({ subject, accumulatedMetadata: {}, existingSignals: [] }, artist.title)).signals;
    } catch { failed = true; }
    const stories = await discoverStories(subject, signals, {}, []);
    save(path, { artist, failed, signals, stories });
    if ((i + 1) % 10 === 0) console.log('Processed', i + 1, '/', artists.length);
  }
  const rows: {artist: Artist; failed: boolean; signals: RawSignalInput[]; stories: Connection[]}[] =
    artists.map(a => load(folder + '/' + a.pageid + '.json'));
  const stories = rows.flatMap(r => r.stories);
  const summary = {
    group, fingerprint, attempted: rows.length, fetchErrors: rows.filter(r => r.failed).length,
    empty: rows.filter(r => !r.signals.length).length,
    withSections: rows.filter(r => r.signals.some(s => s.sourceUrl?.includes('#'))).length,
    withPassages: rows.filter(r => r.signals.some(s => s.payload?.passages)).length,
    structured: stories.filter(s => s.relationship).length,
    titleRejected: rows.filter(r => !matchesArtistPage(r.artist.name, r.artist.title)).length,
    artistsWithStories: rows.filter(r => r.stories.length).length, stories: stories.length,
    works: stories.filter(s => s.work).length, editions: stories.filter(s => s.edition).length,
    direct: stories.filter(s => s.edition?.buyUrl).length,
    searches: stories.filter(s => s.edition && !s.edition.buyUrl).length,
  };
  console.log(summary);
  if (!existsSync(folder + '/review.json')) save(folder + '/review.json', rows.flatMap(r =>
    r.stories.map(story => ({ artist: r.artist.name, story, relevant: null, surprising: null, correctProduct: null }))));
  save(folder + '/summary.json', summary);
}

mkdirSync(dir, { recursive: true });
try {
  await withoutHttpTraces(async () => {
    const action = process.argv[2];
    if (action === 'prepare') await prepare();
    else if (action === 'baseline' || action === 'reserve') await run(action);
    else throw Error('Use prepare, baseline, or reserve.');
  });
} finally { await pool.end(); }
