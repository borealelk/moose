import { createHash } from 'node:crypto';

export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export type Artist = { title: string; pageid: number; category: string; name: string };

function artistName(title: string) {
  return title.replace(/\s+\([^()]*\)$/, '').trim();
}

function identity(s: string) {
  return artistName(s).normalize('NFKD').toLowerCase().replace(/^the /, '')
    .replace(/[&+]/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
}

// Assign before fetching article text. Never substitute an artist after a miss.
export function splitArtists(candidates: Artist[], known: string[], perCategory = 10) {
  const used = new Set(known.map(identity));
  const pages = new Set<number>();
  const baseline: Artist[] = [], reserve: Artist[] = [];
  const ranked = candidates.map(a => ({ ...a, name: artistName(a.title), rank: digest('moose-v1:' + a.pageid) }))
    .sort((a, b) => a.rank.localeCompare(b.rank) || a.category.localeCompare(b.category));
  for (const category of [...new Set(candidates.map(a => a.category))].sort()) {
    let count = 0;
    for (const { rank, ...artist } of ranked) {
      if (artist.category !== category) continue;
      const key = identity(artist.name);
      if (!key || used.has(key) || pages.has(artist.pageid) || /^List of /i.test(artist.title)) continue;
      used.add(key);
      pages.add(artist.pageid);
      (count++ % 2 ? reserve : baseline).push(artist);
      if (count === perCategory * 2) break;
    }
    if (count !== perCategory * 2) throw Error('Too few unique artists for ' + category);
  }
  return { baseline, reserve };
}
