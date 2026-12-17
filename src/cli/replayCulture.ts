import { readFileSync, writeFileSync } from 'node:fs';
import { culturalSeeds } from '../blueprints/culturalRelationships.js';
import type { RawSignalInput } from '../core/types.js';

type Candidate = [string, string, string, string, string?];
interface Sample {
  name: string;
  signals: RawSignalInput[];
  titles?: string[];
  before: Candidate[];
}

function candidates(row: Sample): Candidate[] {
  const signals = [...row.signals];
  for (const title of row.titles ?? []) signals.push({
    source: 'song-research', signalType: 'song_evidence', title, externalKey: title, content: '',
  });
  return culturalSeeds(signals, row.name).map(({ root, links: [edge] }) =>
    [root.label, edge.target.kind, edge.target.label, edge.evidence, edge.relation]);
}

const [file, mode] = process.argv.slice(2);
if (!file || (mode && mode !== '--capture')) throw Error('Pass a snapshot path and optionally --capture.');
if (mode) {
  const { pool } = await import('../core/db.js');
  try {
    const { rows } = await pool.query<RawSignalInput & { id: string; name: string }>(
      `SELECT s.id, s.name, r.source, r.signal_type AS "signalType", r.external_key AS "externalKey",
              r.source_url AS "sourceUrl", r.title, r.content, r.payload
       FROM moose.subjects s JOIN moose.raw_signals r ON r.subject_id=s.id
       WHERE s.blueprint='music-artist' AND r.expires_at>now()
       AND r.signal_type IN ('song_evidence','member_roster','lore_text')
       ORDER BY s.id, r.external_key`);
    const samples = new Map<string, Sample>();
    for (const { id, name, ...signal } of rows) {
      const row: Sample = samples.get(id) ?? { name, signals: [], before: [] };
      row.signals.push(signal);
      samples.set(id, row);
    }
    for (const row of samples.values()) row.before = candidates(row);
    writeFileSync(file, JSON.stringify([...samples.values()]), { flag: 'wx' });
  } finally {
    await pool.end();
  }
}

// Replay uses no network or database. Diff evidence as well as the target
// so changing a citation does not silently look like a retained result.
const rows: Sample[] = JSON.parse(readFileSync(file, 'utf8'));
let before = 0, after = 0;
const changes = [];
for (const row of rows) {
  const current = candidates(row);
  const key = (c: Candidate) => JSON.stringify(c);
  const original = new Set(row.before.map(key));
  const next = new Set(current.map(key));
  const added = [...next].filter(c => !original.has(c)).map(c => JSON.parse(c));
  const removed = [...original].filter(c => !next.has(c)).map(c => JSON.parse(c));
  before += original.size;
  after += next.size;
  if (added.length || removed.length) changes.push({ artist: row.name, added, removed });
}
console.log(JSON.stringify({ artists: rows.length, before, after, changes }, null, 2));
