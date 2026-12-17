import { readFileSync, writeFileSync } from 'node:fs';
import {
  diffScorecards,
  evaluateSnapshot,
  formatScorecardMarkdown,
  type DiscoveryScorecard,
  type EvalSample,
} from '../core/discoveryEval.js';

const args = process.argv.slice(2);
const file = args[0];
if (!file || file.startsWith('-')) {
  console.error('Usage: npm run eval:discovery -- <snapshot.json> [--baseline <prev.json>] [--save <out.json>] [--json]');
  process.exit(1);
}

let baselinePath: string | undefined;
let savePath: string | undefined;
let jsonOnly = false;
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--baseline') baselinePath = args[++i];
  else if (args[i] === '--save') savePath = args[++i];
  else if (args[i] === '--json') jsonOnly = true;
}

const samples: EvalSample[] = JSON.parse(readFileSync(file, 'utf8'));
const scorecard = evaluateSnapshot(samples);
if (savePath) writeFileSync(savePath, JSON.stringify(scorecard, null, 2) + '\n', 'utf8');

const baseline: DiscoveryScorecard | undefined = baselinePath
  ? JSON.parse(readFileSync(baselinePath, 'utf8'))
  : undefined;
const diff = baseline ? diffScorecards(baseline, scorecard) : undefined;

if (jsonOnly) {
  console.log(JSON.stringify(diff ? { scorecard, diff } : scorecard, null, 2));
} else {
  console.log(formatScorecardMarkdown(scorecard, diff));
}
