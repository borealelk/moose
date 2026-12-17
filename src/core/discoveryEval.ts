import type { RawSignalInput } from './types.js';
import type { Connection } from '../extractors/connections.js';
import { songKey } from '../extractors/songClaims.js';
import { selectStories } from '../resolvers/storyBooks.js';

export interface EvalSample {
  name: string;
  signals: RawSignalInput[];
  titles?: string[];
  metadata?: Record<string, unknown>;
}

export interface DiscoveryScorecard {
  artistsTotal: number;
  artistsWithStories: number;
  coveragePct: number;
  totalUniqueCandidates: number;
  totalSelectedStories: number;
  truncatedStories: number;
  artistsTruncated: number;
  duplicateTitles: number;
  byKind: Record<string, number>;
  structured: {
    withSong: number;
    withFilm: number;
    withInstrument: number;
    withRecord: number;
    withWork: number;
    otherProjects: number;
  };
  topTruncatedArtists: Array<{ name: string; unique: number; selected: number }>;
}

export interface ScorecardDiff {
  artistsWithStories: number;
  coveragePct: number;
  totalUniqueCandidates: number;
  totalSelectedStories: number;
  truncatedStories: number;
  artistsTruncated: number;
  duplicateTitles: number;
  byKind: Record<string, number>;
}

function membersFromSignals(signals: RawSignalInput[]): Array<{ name: string }> {
  const names = new Set<string>();
  for (const s of signals) {
    const list = s.signalType === 'member_roster' ? s.payload?.members :
      s.source === 'wikipedia' ? s.payload?.memberPages : undefined;
    if (!Array.isArray(list)) continue;
    for (const m of list) if (typeof m?.name === 'string') names.add(m.name);
  }
  return [...names].map(name => ({ name }));
}

function countDuplicates(stories: Connection[]): number {
  const seen = new Set<string>();
  let dupes = 0;
  for (const s of stories) {
    const k = songKey(s.title);
    if (seen.has(k)) dupes++;
    else seen.add(k);
  }
  return dupes;
}

export function evaluateSnapshot(samples: EvalSample[]): DiscoveryScorecard {
  const byKind: Record<string, number> = {};
  const structured = {
    withSong: 0,
    withFilm: 0,
    withInstrument: 0,
    withRecord: 0,
    withWork: 0,
    otherProjects: 0,
  };
  let artistsWithStories = 0;
  let totalUniqueCandidates = 0;
  let totalSelectedStories = 0;
  let truncatedStories = 0;
  let artistsTruncated = 0;
  let duplicateTitles = 0;
  const truncatedList: Array<{ name: string; unique: number; selected: number }> = [];

  for (const sample of samples) {
    const signals = [...sample.signals];
    const existingSongs = new Set(signals.filter(s => s.signalType === 'song_evidence').map(s => songKey(s.title)));
    for (const title of sample.titles ?? []) {
      if (existingSongs.has(songKey(title))) continue;
      signals.push({
        source: 'song-research', signalType: 'song_evidence', title, externalKey: title, content: '',
      });
    }
    const metadata = sample.metadata ?? { members: membersFromSignals(signals) };
    const { selected, allUnique } = selectStories({ name: sample.name }, signals, metadata);

    if (selected.length > 0) artistsWithStories++;
    totalUniqueCandidates += allUnique.length;
    totalSelectedStories += selected.length;
    if (allUnique.length > selected.length) {
      truncatedStories += allUnique.length - selected.length;
      artistsTruncated++;
      truncatedList.push({ name: sample.name, unique: allUnique.length, selected: selected.length });
    }
    duplicateTitles += countDuplicates(selected);

    for (const story of selected) {
      byKind[story.kind] = (byKind[story.kind] ?? 0) + 1;
      if (story.song) structured.withSong++;
      if (story.film) structured.withFilm++;
      if (story.instrument) structured.withInstrument++;
      if (story.record) structured.withRecord++;
      if (story.work) structured.withWork++;
      if (story.kind === 'Other projects') structured.otherProjects++;
    }
  }

  truncatedList.sort((a, b) => (b.unique - b.selected) - (a.unique - a.selected) || a.name.localeCompare(b.name));
  const coveragePct = samples.length ? Number(((artistsWithStories / samples.length) * 100).toFixed(1)) : 0;

  return {
    artistsTotal: samples.length,
    artistsWithStories,
    coveragePct,
    totalUniqueCandidates,
    totalSelectedStories,
    truncatedStories,
    artistsTruncated,
    duplicateTitles,
    byKind,
    structured,
    topTruncatedArtists: truncatedList.slice(0, 10),
  };
}

export function diffScorecards(baseline: DiscoveryScorecard, current: DiscoveryScorecard): ScorecardDiff {
  const kinds = new Set([...Object.keys(baseline.byKind), ...Object.keys(current.byKind)]);
  const byKind: Record<string, number> = {};
  for (const k of kinds) {
    const delta = (current.byKind[k] ?? 0) - (baseline.byKind[k] ?? 0);
    if (delta !== 0) byKind[k] = delta;
  }
  return {
    artistsWithStories: current.artistsWithStories - baseline.artistsWithStories,
    coveragePct: Number((current.coveragePct - baseline.coveragePct).toFixed(1)),
    totalUniqueCandidates: current.totalUniqueCandidates - baseline.totalUniqueCandidates,
    totalSelectedStories: current.totalSelectedStories - baseline.totalSelectedStories,
    truncatedStories: current.truncatedStories - baseline.truncatedStories,
    artistsTruncated: current.artistsTruncated - baseline.artistsTruncated,
    duplicateTitles: current.duplicateTitles - baseline.duplicateTitles,
    byKind,
  };
}

function fmtDelta(n: number, suffix = ''): string {
  if (n === 0) return '0' + suffix;
  return (n > 0 ? '+' : '') + n + suffix;
}

export function formatScorecardMarkdown(scorecard: DiscoveryScorecard, diff?: ScorecardDiff): string {
  const lines = [
    '# Discovery Offline Scorecard',
    '',
    '| Metric | Value |' + (diff ? ' Delta |' : ''),
    '| :--- | ---: |' + (diff ? ' ---: |' : ''),
    `| Artists evaluated | ${scorecard.artistsTotal} |` + (diff ? ' — |' : ''),
    `| Artists with stories | ${scorecard.artistsWithStories} (${scorecard.coveragePct}%) |` +
      (diff ? ` ${fmtDelta(diff.artistsWithStories)} (${fmtDelta(diff.coveragePct, '%')}) |` : ''),
    `| Unique candidates (pre-cap) | ${scorecard.totalUniqueCandidates} |` +
      (diff ? ` ${fmtDelta(diff.totalUniqueCandidates)} |` : ''),
    `| Selected stories (post-cap) | ${scorecard.totalSelectedStories} |` +
      (diff ? ` ${fmtDelta(diff.totalSelectedStories)} |` : ''),
    `| Truncated by cap | ${scorecard.truncatedStories} across ${scorecard.artistsTruncated} artists |` +
      (diff ? ` ${fmtDelta(diff.truncatedStories)} (${fmtDelta(diff.artistsTruncated)} artists) |` : ''),
    `| Duplicate titles within artist | ${scorecard.duplicateTitles} |` +
      (diff ? ` ${fmtDelta(diff.duplicateTitles)} |` : ''),
    '',
    '## Selected Stories by Kind',
  ];
  const entries = Object.entries(scorecard.byKind).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [kind, count] of entries) {
    const d = diff?.byKind[kind];
    lines.push(`- **${kind}:** ${count}` + (d ? ` (${fmtDelta(d)})` : ''));
  }
  if (scorecard.topTruncatedArtists.length) {
    lines.push('', '## Most Truncated Artists');
    for (const a of scorecard.topTruncatedArtists) {
      lines.push(`- **${a.name}:** ${a.selected} selected / ${a.unique} unique`);
    }
  }
  return lines.join('\n');
}
