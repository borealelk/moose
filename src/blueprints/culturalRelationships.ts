import { publicJson } from '../core/publicJson.js';
import type { EntityRef, Link, Route } from '../core/relationships.js';
import type { RawSignalInput } from '../core/types.js';
import { extractConnections, matchesArtistPage, type Connection } from '../extractors/connections.js';
import { claimsFromProse, songKey, type SongClaim } from '../extractors/songClaims.js';
import { wikiEvidence, type Passage } from '../harvesters/wikiEvidence.js';
import { memberCredits } from '../extractors/memberCredits.js';
import { filmCredits, mediaCredits, wikiTitle } from '../extractors/filmCredits.js';
import { resolveBook } from '../resolvers/bookEditions.js';

const wiki = 'https://en.wikipedia.org/wiki/';
const api = 'https://en.wikipedia.org/w/api.php?';
const key = (...parts: string[]) => JSON.stringify(parts.map(songKey));
const uncertain = /\b(?:not|never|denied|reportedly|rumou?red|allegedly|might|possibly|may|apparently|disputed)\b/i;
// Recognize equipment families independently of any musician or song.
const model = /\b(?:Fender (?:Jazz Bass|Precision Bass|Stratocaster|Telecaster|Jaguar|Jazzmaster|Mustang)|Gibson (?:Les Paul(?: (?:Custom|Standard|Special|Junior|Studio))?|SG|Explorer|Thunderbird|Flying V|ES-\d{3})|G&L Rampage|PRS Custom (?:22|24)|Yamaha BB\d{3,4}|Rickenbacker \d{3,4}|Pearl Masterworks|Mapex Saturn|(?:Roland|Korg|Yamaha|Moog|Ibanez|Martin|Taylor|ESP) [A-Z]{1,5}-?\d{1,4}[A-Z]*)(?=s?\b)/g;

function instruments(s: RawSignalInput): Route[] {
  const { member, memberId } = s.payload ?? {};
  if (typeof member !== 'string' || typeof memberId !== 'string' || !member || member.length > 100) return [];
  const evidence = s.sourceUrl!;
  let page: string;
  try { page = decodeURIComponent(new URL(evidence).pathname.slice(6)).replaceAll('_', ' '); } catch { return []; }
  if (!matchesArtistPage(member, page)) return [];
  const surname = member.split(' ').at(-1)!.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const owner = new RegExp('^(?:' + surname + '|He|She|They|His|Her|Their)\\b', 'i');
  const roots: Route[] = [];
  for (const part of s.content.split(/(?<=[.!?])\s+|\n/)) {
    const sentence = part.trim().replace(/\s+/g, ' ').replace(/ includes:$/, '.');
    // A time or publication clause may precede the named player. Never
    // transfer a pronoun from a later clause to the page subject.
    const clause = sentence.replace(/^(?:In|During|As of|Since|Throughout|By|While|For) [^,;]{1,72}, /i, '');
    if (!owner.test(clause) || uncertain.test(sentence) || /:$/.test(sentence) || sentence.length > 440 || /[<>]/.test(sentence)) continue;
    if (/\b(?:sold|auctioned)\b/i.test(sentence)) continue;
    let previousEnd: number | undefined;
    for (const match of sentence.matchAll(model)) {
      if (match.index < sentence.length - clause.length) continue;
      const before = sentence.slice(sentence.length - clause.length, match.index);
      if (/^s? (?:copy|copies|replica|clone|imitation)\b|^-(?:style|like)/i.test(sentence.slice(match.index + match[0].length))) continue;
      const continuation = previousEnd !== undefined &&
        /^(?:, |,? and )(?:an? |the )?$/.test(sentence.slice(previousEnd, match.index));
      const kit = /^(?:His|Her|Their) $/.test(before) && /^ kit\b/.test(sentence.slice(match.index + match[0].length));
      const action = before.replace(owner, '').trimStart();
      const directlyPlayed = /^(?:(?:also|initially|has|had|often|primarily|solely|usually) )*(?:plays?|played|uses?|used|recorded [^,;]{1,60} with|(?:said|stated) that (?:he|she|they) uses?) (?:an? |the |two |customized |custom |reissue |\d{4} ){0,5}$/i.test(action);
      const owned = /^(?:['’]s? )?(?:(?:main|primary|favorite|best-known|first|electric|bass) ){0,3}(?:guitars?|bass|instrument) (?:was|is|being|has been|are) (?:an? |the |his |her |their |usually |stock |\d{4} |and ){0,6}$/i.test(action);
      const favorite = /^states that (?:his|her|their) favorite guitar is (?:an? )?(?:\d{4} )?$/i.test(action);
      if (!continuation && !kit && !directlyPlayed && !owned && !favorite) continue;
      const label = match[0];
      roots.push({ root: { kind: 'member', id: memberId, label: member },
        links: [{ relation: 'uses', evidence, target: { kind: 'instrument', id: songKey(label), label,
          facts: { sentence: kit ? member + '’s equipment includes a ' + label + ' drum kit.' : sentence } } }] });
      previousEnd = match.index + label.length;
    }
  }
  return roots;
}

export function culturalSeeds(signals: RawSignalInput[], artist?: string): Route[] {
  const roots: Route[] = [];
  const titles = new Set(signals.filter(s => s.signalType === 'song_evidence' && s.title).map(s => songKey(s.title)));
  const roster = new Set<string>();
  const authors = new Set<string>(artist ? [artist] : []);
  for (const s of signals) {
    const members = s.signalType === 'member_roster' ? s.payload?.members :
      s.source === 'wikipedia' ? s.payload?.memberPages : undefined;
    if (!Array.isArray(members)) continue;
    for (const m of members) if (typeof m?.name === 'string') {
      authors.add(m.name);
      roster.add(m.name);
    }
  }
  function addFilms(passages: Passage[], evidence: string, song?: string) {
    for (const p of passages) {
      for (const { song: label, title, link, year, usage, cover } of filmCredits(p, titles, song)) {
        roots.push({ root: { kind: 'song', id: key(artist ?? '', label), label, ...(cover && { facts: { version: 'cover' } }) },
          links: [{ relation: usage, evidence, target: { kind: 'film', label: title,
            id: key(link, year, title), facts: { link, year } } }] });
      }
      for (const { song: label, title, link, year, medium, cover } of mediaCredits(p, titles, song)) {
        roots.push({ root: { kind: 'song', id: key(artist ?? '', label), label, ...(cover && { facts: { version: 'cover' } }) },
          links: [{ relation: medium === 'game' ? 'in_game' : 'on_tv', evidence, target: { kind: medium, label: title,
            id: key(link, year, title), facts: { link, year } } }] });
      }
    }
  }
  for (const s of signals) {
    if (s.signalType === 'lore_text' && s.sourceUrl?.startsWith(wiki)) {
      if (s.source === 'member-equipment') roots.push(...instruments(s));
      if (s.source === 'member-article' && artist && typeof s.payload?.member === 'string') {
        const page = wikiTitle(s.sourceUrl.slice(wiki.length).split('#')[0]);
        if (page && matchesArtistPage(s.payload.member, page)) {
          for (const p of (s.payload.passages ?? []) as Passage[])
            roots.push(...memberCredits(artist, [s.payload.member], p, s.sourceUrl));
        }
      }
      if (s.source !== 'wikipedia' || !artist) continue;
      const passages = s.payload?.passages as Passage[] | undefined;
      const page = wikiTitle(s.sourceUrl.slice(wiki.length).split('#')[0]);
      if (!page || !matchesArtistPage(artist, page)) continue;
      addFilms(passages ?? [], s.sourceUrl);
      for (const p of passages ?? []) {
        if (p.disputed) continue;
        const memberRoutes = memberCredits(artist, [...roster], p, s.sourceUrl);
        roots.push(...memberRoutes);
        const authoredBooks = new Set(memberRoutes
          .filter(r => r.links[0]?.target.kind === 'book')
          .map(r => songKey(r.links[0].target.label)));
        for (const mention of p.mentions ?? []) {
          if (mention.style !== 'italic' || !mention.text || mention.text.length > 100) continue;
          if (authoredBooks.has(songKey(mention.text))) continue;
          const before = p.text.slice(0, mention.start).split(/[.!?]\s+/).at(-1)!;
          if (uncertain.test(before)) continue;
          const published = before.match(/(\S+) (published|released) (?:(?:the first part of )?(?:his|her|their) (?:[\p{L}-]+ ){0,2}(book|novel|memoir|autobiography),? )?$/iu);
          if (!published || (!published[3] && !/^, (?:a |an )?(?:collection of (?:\d+ )?(?:essays|poetry|poems|stories)|novel|memoir|book)\b/i.test(p.text.slice(mention.end)))) continue;
          const candidates = [...authors].filter(name => songKey(name.split(' ').at(-1)!) === songKey(published[1]));
          if (candidates.length !== 1 || !candidates[0].includes(' ')) continue;
          const author = candidates[0];
          roots.push(bookRoute(artist, mention.text, author, s.sourceUrl,
            author + ' ' + published[2] + ' the ' + (published[3] ?? 'book') + ' ' + mention.text + '.'));
        }
      }
      for (const story of extractConnections(artist, [s])) {
        if (story.work?.type === 'book' && story.work.author.includes(' ') && !uncertain.test(story.story))
          roots.push(bookRoute(artist, story.work.title, story.work.author, story.sourceUrl, story.story, story.work.song));
      }
    }
    if (s.signalType !== 'song_evidence' || !Array.isArray(s.payload?.sources)) continue;
    const sections = s.payload.article as { url: string; passages: Passage[] }[] | undefined;
    for (const section of sections ?? []) {
      if (section.url.startsWith(wiki)) addFilms(section.passages, section.url, s.title);
    }
    for (const c of s.payload.sources as SongClaim[]) {
      if (c.source !== 'wikipedia' || c.tier !== 'secondary' || !c.url.startsWith(wiki) || !c.target) continue;
      if (c.relation === 'inspired_by' && c.author) roots.push(bookRoute(artist ?? s.title, c.target, c.author, c.url,
        '“' + s.title + '” was inspired by ' + c.target + ' by ' + c.author + '.', s.title));
      if (c.relation !== 'featured_in' || c.medium === 'other' || /[|<>]/.test(c.target)) continue;
      if (sections && roots.some(r => r.root.label === s.title && r.links[0].evidence === c.url &&
          r.links[0].target.label === c.target)) continue;
      roots.push({ root: { kind: 'song', id: c.url.split('#')[0], label: s.title },
        links: [{ relation: 'featured_in', evidence: c.url, target: { kind: 'placement', id: key(c.url, c.target),
          label: c.target, facts: { url: c.url, song: s.title } } }] });
    }
  }
  return roots;
}

function bookRoute(artist: string, label: string, author: string, evidence: string, story: string, song?: string): Route {
  return { root: { kind: song ? 'song' : 'artist', id: key(artist, song ?? ''), label: song ?? artist },
    links: [{ relation: song ? 'inspired_by' : 'book_reference', evidence,
      target: { kind: 'book', label, id: key(label, author), facts: { author, story } } }] };
}

export async function followCulture(node: EntityRef, request = publicJson): Promise<Link[]> {
  const facts = node.facts;
  if (!facts) return [];
  if (node.kind === 'book') {
    const edition = await resolveBook({ type: 'book', title: node.label, author: facts.author },
      { name: facts.author, members: [], albums: [] }, undefined, false);
    return edition ? [{ relation: 'edition', evidence: 'https://openlibrary.org/isbn/' + edition.isbn,
      target: { kind: 'isbn', id: edition.isbn, label: edition.title } }] : [];
  }
  const read = async (params: Record<string, string>, valid: (d: any) => boolean) => {
    const response = await request(api + new URLSearchParams({ ...params, format: 'json' }),
      { provider: 'wikipedia', background: true, timeoutMs: 8000 }, valid);
    return response.ok ? JSON.parse(response.bodyText) : undefined;
  };
  // Re-read only placement leads, including older claims that lost the medium.
  // Bind the link to the same paragraph and exact claim before following it.
  if (node.kind === 'placement') {
    const base = facts.url.split('#')[0];
    const page = decodeURIComponent(base.slice(wiki.length));
    const data = await read({ action: 'parse', page, prop: 'text' }, d => !!d.parse?.text?.['*']);
    if (!data || songKey(data.parse.title) !== songKey(page.replaceAll('_', ' '))) return [];
    for (const s of wikiEvidence(data.parse.text['*'], data.parse.title, base)) {
      if (s.sourceUrl !== facts.url) continue;
      for (const p of s.payload!.passages as Passage[]) {
        if (p.disputed) continue;
        const c = claimsFromProse(facts.song, p.text, { source: 'wikipedia', tier: 'secondary', url: facts.url })
          .find(x => x.relation === 'featured_in' && x.target === node.label);
        if (!c?.medium || c.medium === 'other') continue;
        const label = c.target.replace(/^trailers? for /i, '');
        const link = p.mentions.find(m => m.page && songKey(m.text) === songKey(label))?.page;
        if (!link || /[:|#<>]/.test(link)) continue;
        return [{ relation: c.medium, evidence: facts.url, target: { kind: 'film', label,
          id: key(link, c.year ?? '', label), facts: { link, year: c.year ?? '' } } }];
      }
    }
  }
  if (node.kind === 'film') {
    const data = await read({ action: 'query', prop: 'extracts', exintro: '1', explaintext: '1',
      titles: facts.link, redirects: '1' }, d => !!d.query?.pages);
    const pages = Object.values(data?.query.pages ?? {}) as { title: string; extract?: string }[];
    if (pages.length !== 1) return [];
    const { title, extract } = pages[0];
    const year = extract?.replace(/\([^()]*\)/g, '').match(/^[^.!?]{1,150} is (?:a|an) (\d{4}) (?!television\b)[^.!?]{0,80}?\bfilm\b/i)?.[1];
    if (!year || (facts.year && facts.year !== year) ||
        songKey(title.replace(/ \((?:\d{4} )?film\)$/i, '')) !== songKey(node.label)) return [];
    const evidence = wiki + encodeURIComponent(title.replaceAll(' ', '_'));
    return [{ relation: 'released', evidence, target: { kind: 'movie', id: evidence, label: node.label, facts: { year } } }];
  }
  return [];
}

export function culturalStories(paths: Route[]): Connection[] {
  const stories: Connection[] = [];
  for (const { root, links } of paths) {
    const { target, evidence: sourceUrl } = links[0];
    const last = links.at(-1)!;
    if (target.kind === 'project' || target.kind === 'composition') {
      const kind = target.kind === 'project' ? 'Other projects' : 'Compositions';
      const rel = links[0].relation === 'joined' ? 'joined' : 'formed';
      stories.push({
        kind, title: target.label, sourceUrl,
        ...(target.kind === 'project' && { project: { member: root.label, name: target.label, relation: rel } }),
        story: root.label + ' ' + (links[0].relation === 'formed' ? 'helped form' : links[0].relation) + ' ' + target.label + '.',
      });
    }
    if (target.kind === 'game' || target.kind === 'tv') {
      const year = target.facts?.year ? ' (' + target.facts.year + ')' : '';
      const kind = target.kind === 'game' ? 'In games' : 'On TV';
      const cover = root.facts?.version === 'cover' ? 'cover of ' : '';
      stories.push({
        kind, title: target.label, song: root.label, sourceUrl,
        story: 'Their ' + cover + '“' + root.label + '” was featured in the ' +
          (target.kind === 'game' ? 'video game ' : 'series ') + target.label + year + '.',
      });
    }
    if (target.kind === 'instrument' && target.facts) {
      stories.push({ kind: 'Instruments', title: root.label + ' · ' + target.label, sourceUrl,
        story: target.facts.sentence, instrument: { member: root.label, model: target.label } });
    }
    if (target.kind === 'book' && target.facts && last.relation === 'edition') {
      const song = root.kind === 'song' ? root.label : undefined;
      stories.push({ kind: 'Reading list', title: target.label, story: target.facts.story, sourceUrl, song,
        work: { type: 'book', title: target.label, author: target.facts.author, song },
        edition: { isbn: last.target.id, title: target.label } });
    }
    if (last.relation === 'released' && links.length >= 2 && last.target.facts) {
      const usage = links[links.length - 2].relation;
      if (usage === 'scored') {
        const title = last.target.label, year = last.target.facts.year;
        stories.push({ kind: 'Film scores', title, sourceUrl,
          story: root.label + ' contributed music to ' + title + ' (' + year + ').',
          film: { title, year, usage, page: last.evidence } });
        continue;
      }
      if (usage !== 'film' && usage !== 'trailer' && usage !== 'soundtrack' && usage !== 'created_for') continue;
      const title = last.target.label, year = last.target.facts.year;
      const where = usage === 'trailer' ? 'in a trailer for ' : usage === 'soundtrack' ? 'on the soundtrack to ' : 'in ';
      stories.push({ kind: 'On screen', title, sourceUrl, song: root.label,
        story: (root.facts?.version === 'cover' ? 'The band’s cover of ' : '') + '“' + root.label + (usage === 'created_for' ? '” has a film credit for ' : '” was featured ' + where) + title + ' (' + year + ').',
        film: { title, year, usage, page: last.evidence } });
    }
  }
  return stories;
}
