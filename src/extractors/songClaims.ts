import type { Connection, Work } from './connections.js';

export type SongClaim = {
  medium?: 'film' | 'soundtrack' | 'trailer' | 'other';
  year?: string;
  targetId?: string;
  relation: 'remix_of' | 'samples' | 'featured_in' | 'inspired_by';
  target: string;
  author?: string;
  url: string;
  tier: 'primary' | 'secondary' | 'community';
  source: 'musicbrainz' | 'wikipedia' | 'genius';
};

export function songKey(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

export function songTitles(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const unique = new Map<string, string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 120 || /[|\p{Cc}<>]/u.test(value)) continue;
    const title = value.trim();
    if (title && !unique.has(songKey(title))) unique.set(songKey(title), title);
  }
  return [...unique.values()];
}

export function claimsFromProse(song: string, text: string, source: Pick<SongClaim, 'url' | 'tier' | 'source'>) {
  const claims: SongClaim[] = [];
  const clean = text.replace(/[“”]/g, '"').replace(/\s+/g, ' ');
  const escaped = song.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const subject = new RegExp('^(?:"' + escaped + '"|(?:this|the) (?:song|track|single)(?:\\s+"' + escaped + '")?)\\s+', 'iu');
  for (const sentence of clean.split(/(?<=[.!?])\s+(?=["\p{Lu}])/u)) {
    const lead = sentence.trim().match(subject);
    if (!lead || sentence.length > 500 || /\b(?:not|never|denied|rumou?red|reportedly|might|possibly|may|apparently|allegedly|disputed)\b/i.test(sentence)) continue;
    const rest = sentence.slice(lead[0].length);
    const sampling = rest.match(/^(?:(?:also |heavily )?samples |(?:also )?(?:contains|uses|features|incorporates|includes|opens with|begins with) (?:[\w-]+ ){0,5}samples? (?:from|of) |(?:also )?(?:contains|uses|features|incorporates|includes) (?:[\w-]+ ){0,4}samples, including (?:a )?sample of |(?:is|was) (?:a |the )?(?:song|single|track) by [^,;"]{1,85}, with (?:[\w-]+ ){0,2}sampled from )/i);
    const sample = sampling && rest.slice(sampling[0].length).match(/^(?:(?:the )?(?:opening|closing) (?:lines?|riff|bars?) of )?(?:[^",;]{1,55}['’]s )?(?:the )?(?:(?:\d{4} )?(?:song|track|single) )?"([^"]{2,100})"/i);
    const placement = rest.match(/^(?:was |is |has been )?(?:also )?(?:included|featured|used|played|appeared|appears) (?:in|on) (?:the )?(?:soundtrack (?:to|for|of) (?:the )?)?(?:\d{4} )?(?:film|movie|video game|TV series|television series) "?([^".,;!?]{2,95}?)(?="|[.,;!?]| starring | directed by | and |$)/i);
    const book = rest.match(/^(?:was |is )?(?:inspired by|based on) (?:the )?(?:book|novel|novella) "?([^",;.!?]{2,80})"? by ([\p{L} .’'-]{2,65}?)(?=[,;]|\.$|$)/iu);
    if (sample) claims.push({ ...source, relation: 'samples', target: sample[1].trim() });
    if (placement) {
      const prefix = placement[0].slice(0, -placement[1].length);
      const year = prefix.match(/\b(\d{4}) (?:film|movie) /i)?.[1];
      const medium = !/\b(?:film|movie) "?$/i.test(prefix) ? 'other'
        : /^trailers? for /i.test(placement[1]) ? 'trailer' : /soundtrack/i.test(prefix) ? 'soundtrack' : 'film';
      claims.push({ ...source, relation: 'featured_in', target: placement[1].trim(), medium, ...(year && { year }) });
    }
    if (book) claims.push({ ...source, relation: 'inspired_by', target: book[1].trim(), author: book[2].trim() });
  }
  return claims.filter(c => c.target && !/[<>]|&#/.test(c.target) && songKey(c.target) !== songKey(song));
}

export function claimKey(claim: SongClaim) {
  return JSON.stringify([claim.relation, songKey(claim.target), songKey(claim.author ?? '')]);
}

export function resolveSongClaims(song: string, claims: SongClaim[]): Connection[] {
  const groups = new Map<string, SongClaim[]>();
  for (const claim of claims) {
    const key = claimKey(claim);
    const group = groups.get(key) ?? [];
    group.push(claim);
    groups.set(key, group);
  }
  const out: Connection[] = [];
  for (const group of groups.values()) {
    // An annotation can guide review. Only a separate catalog or article
    // assertion about this exact recording can anchor a public story.
    const anchor = group.find(c => c.source !== 'genius' && c.tier === 'secondary');
    if (!anchor) continue;
    const corroborated = new Set(group.filter(c => c.tier !== 'community').map(c => c.source)).size > 1;
    const name = anchor.target;
    const work: Work | undefined = anchor.relation === 'inspired_by' && anchor.author
      ? { type: 'book', author: anchor.author, title: name, song } : undefined;
    const [kind, title, story] = anchor.relation === 'remix_of'
      ? ['Remixes', 'Inside “' + song + '”', '“' + song + '” is a remix of “' + name + '”.']
      : anchor.relation === 'samples'
      ? ['Samples', 'Inside “' + song + '”', 'Listen for a sample of “' + name + '” in “' + song + '”.']
      : anchor.relation === 'featured_in'
        ? ['On screen', name, '“' + song + '” was featured in ' + name + '.']
        : ['Reading list', 'Behind “' + song + '”', 'The inspiration for “' + song + '” came from ' + name + ' by ' + anchor.author + '.'];
    out.push({ song, kind, title, story, sourceUrl: anchor.url, evidenceTier: 'secondary', corroborated,
      ...(work && { work }) });
  }
  return out.sort((a, b) => Number(b.corroborated) - Number(a.corroborated));
}
