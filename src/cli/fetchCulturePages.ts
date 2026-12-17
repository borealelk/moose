import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { politeFetch, withoutHttpTraces } from '../core/rateLimiter.js';
import { digest, type Artist } from '../core/storyBenchmark.js';
import { pool } from '../core/db.js';

const round = process.argv[2];
if (!/^[1-9]\d*$/.test(round)) throw Error('Expected frozen round number.');
const base = 'data/story-benchmark-v' + round;
const reserve = process.argv.includes('--reserve');
const dir = base + (reserve ? '/reserve-pages' : '/culture-pages');
mkdirSync(dir, { recursive: true });
const artists: Artist[] = JSON.parse(readFileSync(base + '/split.json', 'utf8'))[reserve ? 'reserve' : 'baseline'];

async function fetchPage(query: string, file: string) {
  if (existsSync(file)) return;
  const url = 'https://en.wikipedia.org/w/api.php?action=parse&prop=text%7Crevid&format=json&' + query;
  const result = await politeFetch(url, { provider: 'wikipedia', timeoutMs: 15000 });
  if (!result.ok) throw Error('HTTP ' + result.status);
  const data = JSON.parse(result.bodyText);
  if (!data.parse && !['missingtitle', 'nosuchpageid'].includes(data.error?.code)) throw Error('Missing response');
  writeFileSync(file, result.bodyText, { flag: 'wx' });
}

try {
  await withoutHttpTraces(async () => {
    const pages = new Map<string, string>();
    if (process.argv[3] === 'members') {
      const { articleMembers } = await import('../harvesters/memberPages.js');
      for (const a of artists) {
        const path = dir + '/' + a.pageid + '.json';
        if (!existsSync(path)) continue;
        const page = JSON.parse(readFileSync(path, 'utf8')).parse;
        if (page?.pageid !== a.pageid || page.title !== a.title) continue;
        for (const m of articleMembers(page.text['*'])) pages.set('page=' + encodeURIComponent(m.page), digest(m.page));
      }
    } else for (const a of artists) pages.set('pageid=' + a.pageid, String(a.pageid));
    let missing = 0;
    for (const [query, key] of pages) {
      try { await fetchPage(query, dir + '/' + key + '.json'); }
      catch { missing++; }
    }
    console.log({ attempted: pages.size, missing });
  });
} finally { await pool.end(); }
