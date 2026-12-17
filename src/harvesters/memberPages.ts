import { matchesArtistPage } from '../extractors/connections.js';
import { wikiTitle } from '../extractors/filmCredits.js';
import { paragraph, wikiEvidence, type Passage } from './wikiEvidence.js';
import type { RawSignalInput } from '../core/types.js';

export interface MemberPage { name: string; page: string; id: string }

// Only membership rows qualify. The target biography must link back to the
// artist in its introduction before any of its evidence is accepted.
export function articleMembers(html: string): MemberPage[] {
  const members = new Map<string, MemberPage>();
  const table = html.match(/<table\b[^>]*class="[^"]*\binfobox\b[^"]*"[^>]*>[\s\S]*?<\/table>/i)?.[0] ?? '';
  for (const [, heading, body] of table.matchAll(/<tr\b[^>]*>\s*<th\b[^>]*>((?:(?!<\/tr>)[\s\S])*?)<\/th>\s*<td\b[^>]*>([\s\S]*?)<\/td>/gi)) {
    if (/<\/tr>/i.test(heading) || !/^(?:(?:current|past|former) )?members$/i.test(paragraph(heading).text.trim())) continue;
    for (const m of paragraph(body).mentions) {
      const page = m.page && wikiTitle(m.page);
      if (!page || !matchesArtistPage(m.text, page) || !/\p{L}/u.test(m.text) || /^(?:see |list of )/i.test(page)) continue;
      members.set(page, { name: m.text, page, id: 'wiki:' + page });
    }
  }
  return [...members.values()];
}

export function memberEvidence(member: MemberPage, artist: string, page: {
  title: string; text: { '*': string }; revid?: number;
}): RawSignalInput[] {
  if (!page?.title || !matchesArtistPage(member.name, page.title)) return [];
  const html = page.text['*'];
  const intro = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi)?.slice(0, 4).join(' ') ?? '';
  if (!paragraph(intro).mentions.some(m => m.page && matchesArtistPage(artist, wikiTitle(m.page) ?? ''))) return [];
  const base = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(page.title.replaceAll(' ', '_'));
  return wikiEvidence(html, page.title, base, page.revid).flatMap(s => {
    const gear = / — (?:gear|equipment|instruments|guitars|amplifiers)\b/i.test(s.title);
    const passages = (s.payload!.passages as Passage[]).filter(p => !p.disputed);
    const content = passages.map(p => p.text).join('\n');
    if (!content) return [];
    return [{ ...s, content, source: gear ? 'member-equipment' : 'member-article',
      externalKey: member.id + '-' + s.externalKey,
      payload: { ...s.payload, passages, member: member.name, memberId: member.id } }];
  });
}
