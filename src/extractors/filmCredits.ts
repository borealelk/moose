import type { Passage } from '../harvesters/wikiEvidence.js';
import { songKey } from './songClaims.js';

export interface FilmCredit {
  song: string;
  title: string;
  link: string;
  year: string;
  cover?: boolean;
  usage: 'film' | 'soundtrack' | 'trailer' | 'created_for';
}

export interface MediaCredit {
  song: string;
  title: string;
  link: string;
  year: string;
  medium: 'game' | 'tv';
  cover?: boolean;
}

export function wikiTitle(page: string) {
  try {
    const title = decodeURIComponent(page).replaceAll('_', ' ');
    if (title.length <= 160 && !/[|:#<>\p{Cc}]/u.test(title)) return title;
  } catch { /* Ignore malformed links. */ }
}

const uncertain = /\b(?:not|never|denied|rumou?red|reportedly|might|possibly|may have|apparently|allegedly|disputed|planned|intended|rejected|unused|scrapped|dropped|cut from|removed|side project|solo project|tribute act|re-recorded)\b/i;
const credit = /\b(?:recorded|released|wrote|contributed|performed|covered|composed) (?:(?:the |a )?(?:song|track|single|cover|version) )?$/i;
const qualifier = /^(?:also|originally|exclusively|specifically|especially|later|subsequently|prominently) /i;
const placement = /^(?:(?:was|is|has been|had been) )?(?:(?:also|later|subsequently|prominently|originally) )*(?:featured|included|used|appeared|appears|played|chosen|released|written|recorded) (?:in|on|for|as) /i;

// Both arguments must be connected by a complete predicate. A link by itself
// says nothing about who made the recording or where it was used.
export function filmCredits(p: Passage, titles: Set<string>, articleSong?: string): FilmCredit[] {
  if (p.disputed || !/\b(?:soundtrack|film|movie|trailer)\b/i.test(p.text)) return [];
  const results: FilmCredit[] = [];
  for (const target of p.mentions) {
    if (!target.page || !target.text || target.text.length > 100) continue;
    const link = wikiTitle(target.page);
    if (!link || /\([^)]*(?:series|game|album|soundtrack|band|song)\)$/i.test(link)) continue;
    const prefix = p.text.slice(0, target.start);
    const start = Math.max(0, ...Array.from(prefix.matchAll(/[.!?;]\s+/g), m => m.index + m[0].length));
    const before = prefix.slice(start);
    const after = p.text.slice(target.end).split(/[.!?;](?:\s|$)/)[0];
    if (/^['’]s?\s/.test(after)) continue;
    if (before.length > 500 || uncertain.test(before + target.text + after)) continue;
    const quoted = p.mentions.filter(m => m.style === 'quoted' && m.start >= start && m.end < target.start).at(-1);
    const subject = articleSong && /\b(?:the|this) (?:song|track|single) /gi;
    const implicit = subject && [...before.matchAll(subject)].at(-1);
    const useImplicit = implicit && (!quoted || implicit.index + start > quoted.end);
    const song = useImplicit ? articleSong : quoted?.text;
    const left = quoted ? prefix.slice(start, quoted.start - 1) : '';
    const owned = !articleSong && /^(?:their|the (?:band|group)['’]s) (?:cover of (?:the )?(?:[\p{L}-]+ ){0,3})?(?:song|single|track) $/iu.test(left.trimStart());
    const cover = owned && /\bcover of /i.test(left);
    if (!song || (!titles.has(songKey(song)) && !owned) || (articleSong && songKey(articleSong) !== songKey(song))) continue;
    const rawGap = useImplicit ? before.slice(implicit.index + implicit[0].length) : prefix.slice(quoted!.end + 1);
    // Strip modifiers only at the predicate boundary. Preserve any named
    // subject, intervening clause or alternative performer as a blocker.
    const gap = rawGap.trimStart().replace(/^, [^,"]{1,48} song, /i, '')
      .replace(/^, (?:which |that )?/i, '').replace(qualifier, '');
    if (/\b(?:cover|version|remix) of $/i.test(left) || /['’]s (?:song |track |single )?$/i.test(left)) continue;
    const verb = left.replace(/\bthe (?:\p{Lu}[\p{L}’'-]* ){1,4}cover $/u, 'a cover ');
    const active = credit.test(verb) && /^(?:for|to|on) /i.test(gap);
    if (!active && !placement.test(gap)) continue;
    const rest = gap.replace(active ? /^(?:for|to|on) /i : placement, '')
      .replace(/^(?:a )?part of /i, '');
    const media = rest.match(/^(?:(?:a|the) )?(?:(soundtrack|trailers?) (?:to|of|for) (?:the )?)?(?:(\d{4}) )?(?:(?:animated|documentary|horror|comedy|action|thriller|drama|science fiction|[A-Z][\w-]*['’]s) ){0,2}(film|movie),? $/i);
    // A soundtrack can name the film directly without the word "film".
    const owner = p.mentions.find(m => m.page && m.start >= start && m.end < target.start &&
      /^['’]s? $/.test(prefix.slice(m.end)) && rest.endsWith(prefix.slice(m.start)));
    const direct = /^(?:the )?soundtrack (?:to|of|for) $/i.test(owner ? rest.slice(0, owner.start - target.start) : rest);
    if (!direct && !media) continue;
    const year = media?.[2] ?? after.match(/^ \((\d{4})\)/)?.[1] ?? '';
    const usage = direct || media?.[1]?.toLowerCase() === 'soundtrack' ? 'soundtrack'
      : media?.[1] ? 'trailer' : active || /^(?:was )?(?:written|recorded) for /i.test(gap) ? 'created_for' : 'film';
    results.push({ song, title: target.text, link, year, usage, ...(cover && { cover }) });
  }
  return results;
}

export function mediaCredits(p: Passage, titles: Set<string>, articleSong?: string): MediaCredit[] {
  if (p.disputed || !/\b(?:video game|game|television|tv series|anime|opening theme|ending theme|theme song)\b/i.test(p.text)) return [];
  const results: MediaCredit[] = [];
  for (const target of p.mentions) {
    if (!target.page || !target.text || target.text.length > 100) continue;
    const link = wikiTitle(target.page);
    if (!link || /\([^)]*(?:film|album|band|song|musician|singer)\)$/i.test(link)) continue;
    const prefix = p.text.slice(0, target.start);
    const start = Math.max(0, ...Array.from(prefix.matchAll(/[.!?;]\s+/g), m => m.index + m[0].length));
    const before = prefix.slice(start);
    const after = p.text.slice(target.end).split(/[.!?;](?:\s|$)/)[0];
    if (/^['’]s?\s/.test(after)) continue;
    if (before.length > 500 || uncertain.test(before + target.text + after)) continue;
    const quoted = p.mentions.filter(m => m.style === 'quoted' && m.start >= start && m.end < target.start).at(-1);
    const subject = articleSong && /\b(?:the|this) (?:song|track|single) /gi;
    const implicit = subject && [...before.matchAll(subject)].at(-1);
    const useImplicit = implicit && (!quoted || implicit.index + start > quoted.end);
    const song = useImplicit ? articleSong : quoted?.text;
    const left = quoted ? prefix.slice(start, quoted.start - 1) : '';
    const owned = !articleSong && /^(?:their|the (?:band|group)['’]s) (?:cover of (?:the )?(?:[\p{L}-]+ ){0,3})?(?:song|single|track) $/iu.test(left.trimStart());
    const cover = owned && /\bcover of /i.test(left);
    if (!song || (!titles.has(songKey(song)) && !owned) || (articleSong && songKey(articleSong) !== songKey(song))) continue;
    const rawGap = useImplicit ? before.slice(implicit.index + implicit[0].length) : prefix.slice(quoted!.end + 1);
    const gap = rawGap.trimStart().replace(/^, [^,"]{1,48} song, /i, '')
      .replace(/^, (?:which |that )?/i, '').replace(qualifier, '');
    if (/\b(?:cover|version|remix) of $/i.test(left) || /['’]s (?:song |track |single )?$/i.test(left)) continue;
    const active = credit.test(left) && /^(?:for|to|on) /i.test(gap);
    if (!active && !placement.test(gap)) continue;
    const rest = gap.replace(active ? /^(?:for|to|on) /i : placement, '')
      .replace(/^(?:a )?part of /i, '')
      .replace(/^(?:the )?(?:opening |ending |main )?(?:theme(?: song)?|soundtrack) (?:to|of|for) /i, '');
    const m = rest.match(/^(?:the )?(?:(\d{4}) )?(?:(?:action|adventure|racing|sports|role-playing|animated|comedy|drama|sci-fi|science fiction|crime|horror|hit|popular|original) ){0,2}(video game|game|television series|tv series|television show|tv show|anime(?: series)?),? $/i);
    if (!m) continue;
    const year = m[1] ?? after.match(/^ \((\d{4})\)/)?.[1] ?? '';
    const medium: 'game' | 'tv' = /game/i.test(m[2]) ? 'game' : 'tv';
    results.push({ song, title: target.text, link, year, medium, ...(cover && { cover }) });
  }
  return results;
}
