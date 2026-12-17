import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, type Artist } from '../core/storyBenchmark.js';
import type { RawSignalInput } from '../core/types.js';
import { wikiEvidence } from '../harvesters/wikiEvidence.js';
import { articlePage } from '../harvesters/articlePages.js';
import { articleMembers, memberEvidence } from '../harvesters/memberPages.js';
import { matchesArtistPage, extractConnections } from '../extractors/connections.js';
import { culturalSeeds } from '../blueprints/culturalRelationships.js';
import { walk } from '../core/relationships.js';
import { musicRelationships } from '../blueprints/musicRelationships.js';

const round = process.argv[2];
if (!/^[1-9]\d*$/.test(round)) throw Error('Expected frozen round number.');
const dir = 'data/story-benchmark-v' + round;
const reserve = process.argv.includes('--reserve');
const pages = dir + (reserve ? '/reserve-pages/' : '/culture-pages/');
const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const artists: Artist[] = load(dir + '/split.json')[reserve ? 'reserve' : 'baseline'];
// Load a compiled, pre-change build supplied explicitly by the operator.
const prior = resolve(process.argv.slice(3).find(arg => arg !== '--reserve') ?? dir + '/prior');
const previous = (file: string) => import(pathToFileURL(resolve(prior, file + '.js')).href);
const oldWiki = (await previous('harvesters/wikiEvidence')).wikiEvidence as typeof wikiEvidence;
const oldSeeds = (await previous('blueprints/culturalRelationships')).culturalSeeds as typeof culturalSeeds;
const oldStories = (await previous('extractors/connections')).extractConnections as typeof extractConnections;
const count = (signals: RawSignalInput[]) => signals.reduce((n,s) => n +
  (Array.isArray(s.payload?.passages) ? s.payload.passages.length : 0), 0);
const samples = [];
for (const a of artists) {
  const file = pages + a.pageid + '.json';
  const page = existsSync(file) && load(file).parse;
  if (page?.pageid !== a.pageid || page.title !== a.title || !matchesArtistPage(a.name, page.title)) {
    samples.push({ artist: a, skipped: page ? 'identity' : 'missing' });
    continue;
  }
  const base = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(page.title.replaceAll(' ', '_'));
  const html = page.text['*'];
  const old = oldWiki(html, a.title, base, page.revid);
  const signals: RawSignalInput[] = [];
  let turns = 0, remaining = wikiEvidence(html, a.title, base, page.revid);
  while (remaining.length) {
    const batch = articlePage(a.name, remaining);
    signals.push(...batch.signals);
    remaining = batch.remaining;
    turns++;
  }
  const after = count(signals);
  const members = articleMembers(html);
  const roster: RawSignalInput = { signalType: 'member_roster', source: 'benchmark',
    title: a.name, externalKey: 'roster', content: '', payload: { members } };
  let accepted = 0;
  const missing = [];
  for (const member of members) {
    const path = pages + digest(member.page) + '.json';
    const bio = existsSync(path) && load(path).parse;
    if (!bio) { missing.push(member.page); continue; }
    const evidence = memberEvidence(member, a.name, bio);
    if (!evidence.length) continue;
    accepted++;
    signals.push(...evidence);
    // Give the prior extractor the same verified members and its own
    // section selection, even if it would not have visited every member.
    const url = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(bio.title.replaceAll(' ', '_'));
    for (const s of oldWiki(bio.text['*'], bio.title, url, bio.revid)) {
      if (!/ — (?:gear|equipment|instruments|guitars|amplifiers)\b/i.test(s.title)) continue;
      old.push({ ...s, source: 'member-equipment', payload: { member: member.name, memberId: member.id },
        content: (s.payload!.passages as {text:string; disputed:boolean}[]).filter(p => !p.disputed).map(p => p.text).join('\n') });
    }
  }
  const names = members.map(m => m.name);
  const baseline = oldSeeds([...old,roster], a.name);
  const current = culturalSeeds([...signals,roster], a.name);
  const paths = (roots: typeof current) => walk(musicRelationships, roots, {}).paths;
  samples.push({ artist: a, revision: page.revid, turns, roster: members.length, accepted, missing,
    before: { passages: count(old.filter(s => s.source === 'wikipedia')), routes: paths(baseline), stories: oldStories(a.name, old, names) },
    after: { passages: after, routes: paths(current), stories: extractConnections(a.name, signals, names) },
    memberPassages: count(signals) - after, signals });
}
const output = dir + (reserve ? '/reserve-results.json' : '/culture-results.json');
writeFileSync(output, JSON.stringify(samples), { flag: 'wx' });
console.log('Scored', samples.length, 'artists. Results saved to', output);
