import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pool } from '../core/db.js';
import { digest } from '../core/storyBenchmark.js';
import type { Relationship } from '../extractors/relationships.js';

// Keep inferred claims separate from labeled examples. A completed benchmark
// may be audited offline, but it never enters the catalog or training exports.
const [round, group] = process.argv.slice(2);
const rows = new Map<string, object>();
function collect(artist: string, relationships: Relationship[]) {
  for (const r of relationships) {
    const id = digest(JSON.stringify([artist, r.from.name, r.relation, r.to.name,
      r.evidence.sourceUrl, r.evidence.revision, r.evidence.excerpt]));
    rows.set(id, { id, artist, ...r, supported: null, relevant: null, surprising: null, notes: '' });
  }
}

try {
  if (round || group) {
    if (!/^[1-9]\d*$/.test(round) || !['baseline', 'reserve'].includes(group)) {
      throw Error('Use a round number and baseline or reserve.');
    }
    const dir = 'data/story-benchmark-v' + round;
    const read = (path: string) => JSON.parse(readFileSync(dir + '/' + path + '.json', 'utf8'));
    const summary = read(group + '/summary');
    const artists = read('split')[group];
    if (summary.attempted !== artists.length) throw Error('Incomplete benchmark');
    for (const { pageid } of artists) {
      const result = read(group + '/' + pageid);
      for (const s of result.signals) collect(result.artist.name, s.payload?.relationships ?? []);
    }
  } else {
    const result = await pool.query(
      `SELECT s.name, r.payload->'relationships' AS relationships
       FROM moose.raw_signals r JOIN moose.subjects s ON s.id = r.subject_id
       WHERE r.source = 'wikipedia' AND r.payload ? 'relationships'
         AND (r.expires_at IS NULL OR r.expires_at > NOW())
       ORDER BY s.id, r.id`);
    for (const row of result.rows) collect(row.name, row.relationships);
  }
  const name = round ? 'round-' + round + '-' + group : 'catalog';
  const out = 'data/reviews/' + name + '-' + Date.now() + '.jsonl';
  mkdirSync('data/reviews', { recursive: true });
  writeFileSync(out, [...rows.values()].map(row => JSON.stringify(row) + '\n').join(''), { flag: 'wx' });
  console.log(rows.size, 'unlabeled relationships in', out);
} finally {
  await pool.end();
}
