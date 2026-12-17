import { sentenceArguments, connector, isCover, isPlacement, qualifier, sampleDirection } from './arguments.js';
import { quoted, type Mention, type Passage } from '../harvesters/wikiEvidence.js';
import type { RawSignalInput } from '../core/types.js';

type EntityType = 'artist' | 'song' | 'album' | 'film' | 'game' | 'book' | 'artwork' | 'person' | 'video' | 'work';
export interface Entity { type: EntityType; name: string; page?: string }
export interface Relationship {
  from: Entity;
  relation: 'samples' | 'named_after' | 'featured_in' | 'artwork_by' | 'inspired_by'
    | 'scored' | 'covered' | 'collaborated_with' | 'remixed_by' | 'produced_by' | 'directed_by';
  to: Entity;
  release?: Entity;
  version?: string;
  format?: string;
  evidence: {
    sourceUrl: string; revision?: number; paragraph: number; start: number; end: number;
    references: string[]; excerpt: string; citationLinks?: Passage['citationLinks'];
  };
}

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const valid = (s: string) => s.length >= 2 && s.length <= 100 && /[\p{L}\d]/u.test(s)
  && !/[<>]|&#|https?:|\[edit/i.test(s) && !/^(?:film|music|album|band|rock|video games?|song|soundtrack|remix|single|producer|artist|guitar|cover version|the band|record label|music video|\d+)$/i.test(s);

function typeOf(m: Mention, before: string): EntityType {
  const hint = (m.page ?? '').replace(/_/g, ' ').toLowerCase();
  if (/\([^)]*film\)/.test(hint) || /\b(?:film|movie)\s*"?$/i.test(before)) return 'film';
  if (/\([^)]*(?:video game|franchise)\)/.test(hint) || /\b(?:video )?game\s*"?$/i.test(before)) return 'game';
  if (/\([^)]*(?:book|novel)\)/.test(hint) || /\b(?:book|novel)\s*"?$/i.test(before)) return 'book';
  if (/\([^)]*album\)/.test(hint) || /\b(?:album|EP|record)\s*"?$/i.test(before)) return 'album';
  if (/\([^)]*song\)/.test(hint) || /\b(?:song|track|single)\s*"?$/i.test(before) || m.style === 'quoted') return 'song';
  return 'work';
}

function sentences(p: Passage) {
  const result: { start: number; end: number }[] = [];
  let start = 0;
  for (const match of p.text.matchAll(/[.!?](?=\s+["\p{Lu}\d]|$)|[;\n]/gu)) {
    const end = match.index! + 1;
    if (p.mentions.some(m => m.start < end && end < m.end)) continue;
    result.push({ start, end });
    start = end;
  }
  if (start < p.text.length) result.push({ start, end: p.text.length });
  return result;
}

// Keep predicates and both arguments in one sentence. A subject page grants
// context, not ownership of everything or everyone it mentions.
export function extractRelationships(artist: string, signal: RawSignalInput): Relationship[] {
  const sourceUrl = signal.sourceUrl ?? '';
  if (!sourceUrl || signal.source !== 'wikipedia' || signal.signalType !== 'lore_text') return [];
  const payload = signal.payload as { revision?: number; passages?: Passage[] } | undefined;
  const paragraphs: Passage[] = payload?.passages ?? signal.content.split('\n').map(text => ({
    text, mentions: quoted(text), disputed: false, references: [] as string[],
  }));
  const results = new Map<string, Relationship>();
  const band: Entity = { type: 'artist', name: artist };
  for (const [paragraph, p] of paragraphs.entries()) {
    if (p.disputed) continue;
    for (const { start, end } of sentences(p)) {
      const text = p.text.slice(start, end);
      if (text.length > 550 || /\b(?:not|never|denied|allegedly|rumou?red|possibly|reportedly|might|may have|unconfirmed|without)\b/i.test(text)) continue;
      // A possessive identifies the creator or publisher of the following work.
      // Bind the predicate to the work, skipping the modifier in the gap.
      const mentions = sentenceArguments(p, start, end).filter(m => valid(m.text))
        .sort((a, b) => a.start - b.start || b.end - a.end || Number(!!b.page) - Number(!!a.page))
        .filter((m, i, all) => i === 0 || all[i - 1].end <= m.start);
      const argumentsOnly = mentions.filter((m, i) => {
        const next = mentions[i + 1];
        if (!next) return true;
        const between = p.text.slice(m.end, next.start);
        return !qualifier(between);
      });
      const entity = (m: Mention, type?: EntityType): Entity => ({
        name: m.text, type: type ?? typeOf(m, p.text.slice(start, m.start)), ...(m.page && { page: m.page }),
      });
      function add(from: Entity, relation: Relationship['relation'], to: Entity,
        details: Pick<Relationship, 'release' | 'version' | 'format'> = {}) {
        if (!valid(to.name) || norm(from.name) === norm(to.name)) return;
        const k = [norm(from.name), relation, norm(to.name)].join(':');
        results.set(k, { from, relation, to, ...details, evidence: { sourceUrl, revision: payload?.revision,
          paragraph, start, end, references: p.references, citationLinks: p.citationLinks, excerpt: text.trim() } });
      }
      for (const [i, m] of argumentsOnly.entries()) {
        const before = p.text.slice(start, m.start);
        const after = p.text.slice(m.end, end);
        const prev = argumentsOnly[i - 1];
        const next = argumentsOnly[i + 1];
        const albumTitle = [next, argumentsOnly[i + 2]].find(candidate => {
          if (!candidate) return false;
          const between = p.text.slice(m.end, candidate.start);
          return between.length < 95 && /^(?:"?\s+)(?:to create|on|for)\b[^.;!?]*\balbum[:,]?\s*"?$/i.test(between);
        });
        const release = albumTitle ? entity(albumTitle, 'album') : undefined;
        const gap = prev ? connector(p.text, prev, m, mentions) : '';
        const linked = m.style === 'linked';
        const current = entity(m);
        if (p.text[m.start - 1] === '"' && current.type === 'work') current.type = 'song';
        const own = (s: string) => /\b(?:they|the group|the band|the duo|their|its|we)\b/i.test(s)
          || (' ' + s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ')
            .includes(' ' + artist.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ');
        const named = before.match(/\b(?:named (?:themselves|the band) after|(?:takes?|took|derived|borrowed) (?:their|its|the band's) name from|(?:the band's|their|its|the|the group’s) name (?:is |was )?(?:comes? from|taken from|derived from|inspired by|a reference to))\s+([^;.!?]{0,85})$/i);
        if (named && !(/^\s+[a-z]/.test(after) && !/^\s+(?:in|from|of|on|by|and|or|which|who|for|video game|game|series)\b/i.test(after)) && !/\b(?:in|near|on|of) (?:the )?$/i.test(named[1]) && !/[,;]|\b(?:but|while|when|because|who|which|after)\b/i.test(named[1]) && !/\b(?:album|song|tour|EP|project|single)\b/i.test(before.slice(0, named.index))
            && !/^[a-z]/.test(m.text) && (linked || m.style === 'italic' || current.type === 'song')) {
          const type = /^\s*(?:video )?game\b/i.test(after) ? 'game' : current.type;
          add(band, 'named_after', entity(m, type));
        }
        const affiliation = prev && /^\s+(?:of|from|formerly of)\s+$/i.test(p.text.slice(prev.end, m.start));
        if (linked && !affiliation && !/^\s+(?:comic |manga |visual |graphic )?(?:artist|designer|illustrator|painter)\b/i.test(after) && /\b(?:artwork|cover art|album cover|sleeves?)\b[^.;]{0,45}\b(?:by|from)\s+(?:[\w-]+ ){0,4}$/i.test(before)
            && !/\b(?:song|track) by\b/i.test(before)) {
          add({ type: 'artwork', name: artist + ' artwork' }, 'artwork_by', entity(m, 'person'));
        }
        if (own(before) && /\b(?:composed|wrote|recorded|created) (?:the |an? )?(?:original )?(?:soundtrack|score|music) (?:to|for|of) (?:the )?(?:\d{4} )?(?:documentary |animated )?(?:film |movie |video game |TV series )?$/i.test(before)
            && (linked || m.style === 'italic')) add(band, 'scored', current);
        const previousSong = prev && (entity(prev).type === 'song' || p.text[prev.start - 1] === '"');
        if (previousSong && isPlacement(gap)) {
          const version = p.text.slice(start, prev.start)
            .match(/\b(demo|live|acoustic|instrumental|remastered) version of (?:the )?(?:song |track )?"?$/i)?.[1].toLowerCase() ?? (/\bcover of (?:the )?(?:[\p{L}-]+ ){0,4}"?$/iu.test(p.text.slice(start, prev.start)) ? 'cover' : undefined);
          add(entity(prev, 'song'), 'featured_in', current, { version });
        }
        if (prev && current.type === 'song' && /^\s+(?:with|on|featuring) (?:their |the )?(?:song|track|single) "?$/i.test(gap)
            && /soundtrack (?:to|for|of) (?:the )?(?:film |game )?$/i.test(p.text.slice(start, prev.start))) {
          add(current, 'featured_in', entity(prev));
        }
        if (previousSong && current.type === 'song') {
          const direction = sampleDirection(gap);
          const left = entity(prev, 'song'), right = entity(m, 'song');
          if (direction === 'forward') add(left, 'samples', right);
          const samplingVerb = /\b(?:sampled|samples|sample of) (?:[^;".!?]{1,48}['’]s? )?"?$/i.test(p.text.slice(start, prev.start));
          const placement = /^"?(?: (?:[\w-]+ ){0,2}(?:riff|drums|bassline|vocals|melody|beat|intro))? (?:for|on|in) (?:the |their )?(?:song |track |single )?"?$/i.test(gap);
          if (direction === 'reverse' || (samplingVerb && placement)) add(right, 'samples', left);
        }
        if (prev && /^"?\s+(?:(?:was|is|has been|also|directly|partly|largely) )*(?:inspired by|based on) (?:the |a )?(?:\d{4} )?(?:novel |book |film |song |video game )?"?$/i.test(gap)
            && (entity(prev).type !== 'work' || p.text[prev.start - 1] === '"')) {
          add(entity(prev, p.text[prev.start - 1] === '"' ? 'song' : undefined), 'inspired_by', current);
        }
        // Require a performer immediately before the predicate. A name in
        // the object, a possessive, or a previous clause is insufficient.
        const performer = (prefix: string) => {
          const clause = prefix.split(/[,;:]/).at(-1)!.trim()
            .replace(/\s+(?:(?:has|have|had|also|later|previously|then|recently|famously)\s*)+$/i, '');
          return norm(clause) === norm(artist) || /^(?:they|we|the band|the group|the duo)$/i.test(clause);
        };
        const solo = /#.*(?:solo|side[_ -]projects?|post[_ -]break)/i.test(sourceUrl);
        const singer = before.split(/\b(?:covered|recorded|performed|released|included|featured)\b/i)[0];
        const coverSubject = /(?:^|[,.] )\s*(?:(?:the |their |its )?(?:single|album|record|EP|compilation)|it|they|the band|the group)\s+(?:also )?(?:includes?|included|features?|featured|recorded|performed|released|covered)\b/i;
        const releaseSubject = prev?.style === 'italic' && /^ (?:included|featured|includes|features) /i.test(gap);
        if (!solo && (performer(singer) || coverSubject.test(before) || releaseSubject) && isCover(before)
            && !/\b(?:before forming|prior to forming|before joining|former members?|originally recorded by|while in|tribute band)\b/i.test(before) && p.text[m.end] === '"'
            && !/\b(?:magazine|newspaper|issue|edition|book)\b/i.test(before)) {
          const format = after.match(/^"\s+(?:as|on) (?:an? )?((?:limited[- ]edition )?(?:\d{1,2}[- ]inch )?(?:vinyl(?: (?:EP|LP|single))?|cassette|CD|picture disc))\b/i)?.[1];
          add(band, 'covered', entity(m, 'song'), { release, format });
        }
        // Accept an explicit credit span but reject names qualifying another person.
        if ((!linked && m.inferred !== 'credit') || /^['’]s?\s|^\s+(?:co-)?(?:producer|director|member|guitarist|singer|frontman|bassist|drummer|vocalist|keyboardist|founder|artist|designer|engineer|songwriter)\b/i.test(after)) continue;
        const credit = gap.replace(/^"? (?:along with|with|and) (?:an? |the )?(?:music )?video /i, ' ').match(/^"?\s*,?\s+(?:(?:which|was|is|later|also|had been|has been|co-) )*(produced|directed|remixed) by (?:[\w-]+ ){0,3}$/i);
        if (prev && credit && (entity(prev).type !== 'work' || p.text[prev.start - 1] === '"' || prev.style === 'italic')) {
          const op = credit[1].toLowerCase();
          const video = op === 'directed' && (/video/i.test(gap) || /\bvideo (?:for|to) (?:the )?(?:(?:song|track|single) )?"?$/i.test(p.text.slice(start, prev.start)));
          add(entity(prev, video ? 'video' : undefined), op === 'remixed' ? 'remixed_by' : op === 'directed' ? 'directed_by' : 'produced_by', entity(m, 'person'));
        }
        if (!solo && performer(before.split(/\b(?:recorded|collaborated) with\b/i)[0]) && /\b(?:recorded|collaborated) with (?:[\w-]+ ){0,2}$/i.test(before)) {
          add(band, 'collaborated_with', entity(m, 'artist'), { release });
        }
      }
    }
  }
  return [...results.values()];
}
