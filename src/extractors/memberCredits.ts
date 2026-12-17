import type { Route } from '../core/relationships.js';
import { wikiTitle } from './filmCredits.js';
import { songKey } from './songClaims.js';
import type { Passage } from '../harvesters/wikiEvidence.js';

const uncertain = /\b(?:never|not|denied|rumou?red|reportedly|allegedly|possibly|apparently|disputed|planned|intended|proposed|might|would|could|may have)\b/i;
const score = /\b(?:scored|(?:composed|wrote|recorded|provided|created) (?:the |an? )?(?:original )?(?:music|score|soundtrack)(?: (?:for|of|to))?) (?:the )?(?:(\d{4}) )?(?:(?!(?:and|or|by|in|for|from|with|on|to|of|the) )[\p{L}-]+ ){0,3}?(?:(film|movie) )?$/iu;
const project = /\b(?:co[- ]?founded|formed|founded|started|launched|created|joined) (?:(?:a|the|his|her|their|another|new|own|solo|second|first|rock|metal|indie|punk|electronic|alternative|hip hop|musical|experimental|supergroup|band|group|duo|trio|side[- ]project|project) )*(?:(?:called|named) )?$/i;
const composition = /\b(?:composed|co[- ]?composed) (?:the |a )?(?:song|single|track|piece|theme|composition) "?$/i;
const book = /\b(?:wrote|published|authored|released) (?:(?:a|the|his|her|their|first|second|third|only|debut|new|own|graphic|poetry|children's) )*(?:novel|book|autobiography|memoir)(?:,| titled| called)? $/i;

// A surname is usable only when unique within the roster. Pronouns on
// biographies and names connected through a different clause are ambiguous.
function actor(prefix: string, names: string[]) {
  const text = songKey(prefix).replace(/(?: (?:has|had|later|also|then|subsequently|recently|originally|previously|went on to|helped|began to))+$/, '');
  const ends = (name: string) => text === name || text.endsWith(' ' + name);
  const full = names.filter(n => ends(songKey(n)));
  if (full.length) return full.length === 1 ? full[0] : undefined;
  const short = names.filter(n => ends(songKey(n).split(' ').at(-1)!));
  if (short.length !== 1) return;
  const surname = songKey(short[0]).split(' ').at(-1)!;
  const context = text.slice(0, -surname.length).trim();
  if (!context || /(?:[,;:]|\d{4}|\b(?:guitarist|bassist|drummer|singer|vocalist|frontman|keyboardist|songwriter|producer|member|and|while|when))$/i.test(context)) return short[0];
}

export function memberCredits(artist: string, names: string[], p: Passage, evidence: string): Route[] {
  if (p.disputed || !names.length) return [];
  const results: Route[] = [];
  // Some biographies name a project without linking its first mention.
  // Require both a formation verb and a delimited, capitalized title.
  const mentions = [...p.mentions];
  for (const hit of p.text.matchAll(/\b(?:formed|co-founded|founded|started|launched) (?:an? |the )?(?:[\p{L}-]+ ){0,3}(?:group|band|side project)(?:,| called| named) ((?:\p{Lu}[\p{L}’-]*)(?: (?:of|the|and|\p{Lu}[\p{L}’-]*)){0,6})(?=,|[.;]| along with | with | in \d{4})/gu)) {
    const end = hit.index + hit[0].length;
    const start = end - hit[1].length;
    if (!mentions.some(m => m.start < end && m.end > start)) mentions.push({ style: 'context', text: hit[1], start, end });
  }
  for (const m of mentions) {
    const page = m.page && wikiTitle(m.page);
    if ((!page && m.style !== 'italic' && m.style !== 'quoted' && m.style !== 'context') || !m.text || m.text.length > 100 ||
        /[<>]/.test(m.text) || songKey(m.text) === songKey(artist)) continue;
    const before = p.text.slice(0, m.start).split(/[.!?;]\s+/).at(-1)!.trimStart();
    const after = p.text.slice(m.end).split(/[.!?;]\s+/)[0];
    if (uncertain.test(before + m.text + after) || /^['’]s\b/.test(after)) continue;
    const film = before.match(score);
    const band = before.match(project) ?? before.match(/\b(?:co[- ]?founded|formed|founded|started|launched|created|joined) (?:an? |the )?(?:(?!(?:and|or|with|by|from|for|of|in|on|as|to) )[\p{L}-]+ ){0,4}(?:band|duo|trio|group|side[- ]project),? (?:called |named )?$/iu);
    const work = before.match(book);
    const match = film ?? band ?? work ?? before.match(composition);
    if (!match) continue;
    const prefix = before.slice(0, match.index).trim();
    // A coordinated credit can include a named collaborator and their role.
    const partner = prefix.match(/^(.+?) and (?:his|her|their) \p{L}+, (?:\p{L}+ )?\p{Lu}[\p{L}’-]+(?: \p{Lu}[\p{L}’-]+){1,3},$/u);
    const name = actor(partner?.[1] ?? prefix, names);
    if (!name || name.length > 100) continue;
    let kind: string, relation: string;
    const facts: Record<string, string> = {};
    if (film) {
      if (!page || (!film[2] && !/\([^)]*film\)$/i.test(page))) continue;
      if (!/\b(?:scored|music|soundtrack|score)\b/i.test(film[0])) continue;
      kind = 'film';
      relation = 'scored';
      facts.link = page;
      facts.year = film[1] ?? '';
    } else if (band) {
      if ((!page && m.style !== 'context') || (!/\b(?:band|duo|trio|supergroup|side[- ]project|group)\b/i.test(band[0]) &&
          !/\([^)]*(?:band|group|duo)\)$/i.test(page ?? ''))) continue;
      kind = 'project';
      relation = /^joined/i.test(band[0]) ? 'joined' : 'formed';
    } else if (work) {
      if (m.style !== 'italic' && !/\((?:book|novel)\)$/i.test(page ?? '')) continue;
      kind = 'book';
      relation = 'authored';
      facts.author = name;
      facts.story = name + ' ' + work[0].trim() + ' ' + m.text + '.';
    } else {
      if (!page && m.style !== 'quoted') continue;
      kind = 'composition';
      relation = 'composed';
    }
    if (page) facts.page = page;
    const id = kind === 'book' ? [songKey(m.text), songKey(name)]
      : kind === 'film' ? [songKey(page!), facts.year, songKey(m.text)] : [songKey(page || m.text)];
    results.push({ root: { kind: 'member', id: songKey(name), label: name },
      links: [{ relation, evidence, target: { kind, label: m.text, id: JSON.stringify(id), facts } }] });
  }
  return results;
}
