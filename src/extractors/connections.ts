import { extractRelationships, type Relationship } from './relationships.js';
import type { RawSignalInput } from '../core/types.js';

export interface Work {
  type: 'book' | 'comic';
  title: string;
  author: string;
  song?: string;
}

export interface Connection {
  song?: string;
  film?: { title: string; year: string; page: string; usage: 'film' | 'soundtrack' | 'trailer' | 'created_for' | 'scored' };
  instrument?: { member: string; model: string };
  project?: { member: string; name: string; relation: 'formed' | 'joined' };
  record?: { recordingId: string; releaseId: string; performer: string; album: string; format: string; year: string };
  evidenceTier?: 'secondary';
  corroborated?: boolean;
  relationship?: Omit<Relationship, 'evidence'>;
  work?: Work;
  edition?: { isbn: string; title: string; album?: string; buyUrl?: string };
  kind: string;
  title: string;
  story: string;
  sourceUrl: string;
}

function key(value: string) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\s+\((?:(?:[\p{L}-]+ ){0,2}(?:band|group|duo)|singer|musician|rapper|artist)\)$/iu, '')
    .replace(/[+&]/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
}

export function matchesArtistPage(artist: string, page: string) {
  const name = key(artist);
  return Boolean(name) && name === key(page);
}

type Rule = {
  kind: string;
  pattern: RegExp;
  work?: (match: RegExpMatchArray) => Work;
  contextualTitle?: boolean;
  describe: (match: RegExpMatchArray, artist: string) => [string, string];
};

// Capture the relationship as well as the object. A title or a brand alone
// never establishes a connection. Keep each match within a single passage.
const rules: Rule[] = [
  {
    kind: 'Reading list',
    pattern: /\b(?:[Tt]he band (?:is|are|was|were)|[Tt]hey (?:are|were)) named after (?:the (?:main|lead) character|a character|the protagonist) (?:in|from|of) (\p{Lu}[\p{L}’-]+(?: \p{Lu}[\p{L}’.-]+){1,3})['’]s (?:book|novel) ([^,;.!?]{2,85})[.,;!]/u,
    work: ([, author, title]) => ({ type: 'book', title, author }),
    describe: ([, author, title], artist) => [title, artist + ' took their name from a character in ' + author + '’s ' + title + '.'],
  },
  {
    kind: 'Reading list',
    contextualTitle: true,
    pattern: /\b(?:[Tt]he (?:name|title) of the album|[Tt]he album['’]s title) (?:is|was) a reference to ([\p{Lu}][\p{L}.-]+(?: [\p{Lu}][\p{L}.-]+){1,3})['’]s (?:[\w-]+ ){0,2}(?:book|novel),? ([^,.;]{2,75})[,.;]/u,
    work: ([, author, title]) => ({ type: 'book', title, author }),
    describe: ([, author, title], artist) => [title, artist + ' referenced ' + author + '’s book ' + title + ' in an album title.'],
  },
  {
    kind: 'Soundtrack',
    pattern: /\b(?:contributed|recorded|wrote|performed) (?:the (?:song|track|single) )?"([^"]{1,65})" (?:to|for|on) (?:the )?(?:soundtrack (?:to|for|of) (?:the )?)?(?:\d{4} )?(?:film|movie|video game) ([^,;.!?]{2,70}?)(?= starring | directed by |[,;.!?])/i,
    describe: ([, song, film]) => ['“' + song + '” on screen',
      '“' + song + '” appears on a soundtrack for ' + film + '.'],
  },
  {
    kind: 'Soundtrack',
    pattern: /\bmusic for the (?:film|movie|video game) ([^,;.!?]{2,70})[;,] (?:their|his|her) (?:song|track) "([^"]{1,65})" won (?:the )?([^,;.!?]{2,60} Award for Best Original Song)\b/i,
    describe: ([, film, song]) => [film, 'Their work on the soundtrack included “' + song + '”, which won Best Original Song.'],
  },
  {
    kind: 'Reading list',
    pattern: /\b(?:named (?:themselves|the band) after|took their name from|their name comes from) (?:the )?(?:novel|book) "?([^",;.!?]{2,60}?)"? by ([^,;.!?]{3,60})[,;.!?]/i,
    work: ([, title, author]) => ({ type: 'book', title, author }),
    describe: ([, title, author], artist) => [title, artist + ' took their name from ' + title + ' by ' + author + '.'],
  },
  {
    kind: 'Band names',
    pattern: /\b(?:named (?:themselves|the band) after|(?:took|take|takes|borrowed) (?:its|their|the band's) name from|(?:the band's|their) name (?:came|comes|was taken|is taken) from) (?:the )?(?:(\d{4}) )?(film|movie|novel|book|song|video game) "?([^",;.!?]{2,60}?)"?(?= by | directed by |[,;.!?])/i,
    describe: ([, year, format, title], artist) => [title, artist + ' took their name from the ' +
      (year ? year + ' ' : '') + format + ' ' + title + '.'],
  },
  {
    kind: 'Song origins',
    pattern: /(?:the )?(?:song|track|single) "([^"]{1,65})" (?:was|is) (?:based on|inspired by) (?:the )?(?:book|novel|novella) "?([^",.!?;]{2,65})"? by ([^,!?;]{2,60}?)(?:[;,]|\.(?: |$)|$)/i,
    work: ([, song, title, author]) => ({ type: 'book', title, author, song }),
    describe: ([, song, title, author]) => ['Behind “' + song + '”',
      'The inspiration for “' + song + '” came from ' + title + ' by ' + author + '.'],
  },
  {
    kind: 'Reading list',
    work: ([, author, title]) => ({ type: 'book', title, author }),
    pattern: /(?:the album's|the album’s|an album's) hidden track is based on (?:the )?([^,;!?]{3,60}?) novel ([^,.!?;]{2,64})[,.;]/i,
    describe: ([, author, book]) => [book, 'The inspiration for a hidden track came from ' + author + '’s novel ' + book + '.'],
  },
  {
    kind: 'Band names',
    pattern: /(?:^|[.!?] )They took their name from ([^.!?]{2,50}?)['’]s (\d{4}) film ([^.!?;,]{2,60})[.,;]/,
    describe: ([, director, year, film], artist) => [film + ' (' + year + ')',
      artist + ' borrowed their name from ' + director + '’s film ' + film + '.'],
  },
  {
    kind: 'On screen',
    pattern: /the soundtrack to ([^.,;!?]{3,58}) as a partial inspiration for (?:his|her|their) album ([^.,;!?()]{2,58}) \(\d{4}\)/i,
    describe: ([, film, album]) => [film + ' → ' + album,
      'One influence on ' + album + ' came from the cinema. Listen to the soundtrack of ' + film + ' alongside the record.'],
  },
  {
    kind: 'Listen closely',
    pattern: /The song "([^"]{1,65})" uses (?:a|an) ([^,.!?]{3,36}) in the first bar, and ([^,.!?]{3,50}) in the second bar/i,
    describe: ([, song, effect, contrast]) => ['The first two bars of “' + song + '”',
      'Start at 0:00. Listen for the ' + effect + ' in the opening bar, then the switch to ' + contrast + ' in the next.'],
  },
  {
    kind: 'Page to record',
    work: ([, title, author]) => ({ type: 'comic', title, author }),
    pattern: /concept albums based on (?:a |an )?(?:[\w-]+ ){0,4}(?:storyline|series) (?:called|titled) ([^,.!?]{2,60}), (?:a )?series written by ([^,.!?]{2,60}),[^.!?]{1,105}comic books/i,
    describe: ([, title]) => [title, 'You can read the world behind these concept albums. The story also appears in comic form as ' + title + '.'],
  },
  {
    kind: 'Liner notes',
    work: ([, song, author, title]) => ({ type: 'book', title, author, song }),
    pattern: /(?:lyrics? (?:for|of) |lyrically, (?:much of )?)"\s*([^"]{1,65}?)\s*" (?:was|were) inspired by ([^,.!?]{2,50})['’]s ([^,.!?]{2,50})[.,]/i,
    describe: ([, song, author, work]) => ['Behind “' + song + '”',
      'A clue to the lyrics lies in ' + work + ' by ' + author + '. Try reading it before your next listen.'],
  },
  {
    kind: 'Studio experiments',
    pattern: /([A-Z][a-zA-Z0-9-]+) were adopting recording methods from hip-hop, inspired by the sampling work of ([^,.!?]{3,55})[,\.]/,
    describe: ([, group, influence]) => ['A sampling lesson from ' + influence,
      'Listen to the way ' + influence + ' uses samples. That approach helped inspire ' + group + ' to experiment with hip-hop recording techniques.'],
  },
  {
    kind: 'Soundtrack',
    pattern: /([A-Z][\w-]+) composed the majority of the soundtrack for ([^()!?]{3,55}) \((\d{4})\)/,
    describe: ([, composer, film, year]) => [film + ' (' + year + ')',
      composer + ' wrote most of the music for this soundtrack.'],
  },
  {
    kind: 'Stage design',
    pattern: /plain white mask inspired by the (\d{4}) (?:slasher |horror )?film ([^.!?]{3,75})\./i,
    describe: ([, year, film]) => ['The film behind the mask',
      'The white stage mask owes its look to ' + film + ' (' + year + ').'],
  },
  {
    kind: 'Game audio',
    pattern: /influenced by (\d{4}s) music, and credits the video game ([^()!?]{3,65}) \((\d{4})\) for "opening my eyes" to the music of that era/i,
    describe: ([, decade, game, year], artist) => [game,
      'For ' + artist + ', the gateway to ' + decade + ' music was a video game from ' + year + '.'],
  },
  {
    kind: 'Playing technique',
    pattern: /Inspired by ([\p{Lu}][\p{L}'-]+), ([\p{Lu}][\p{L}'-]+) created two thimbles made of ([^.,;!?]{3,42}) to cap off (?:his|her|their) missing fingertips/u,
    describe: ([, influence, musician, materials]) => ['Two handmade fingertips',
      'Inspired by ' + influence + ', ' + musician + ' turned ' + materials + ' into two thimbles to fit over injured fingers.'],
  },
  {
    kind: 'Song origins',
    pattern: /on the track "([^"]{2,50})", ([\p{L}-]+ [\p{L} '-]{3,42}) said it was inspired by an encounter (?:he|she|they) had with ([^.,;!?]{2,40})['’]s actor ([\p{L} '-]{3,42}?) in (a [^.,;!?]{3,60}?)(?: when |[.,])/iu,
    describe: ([, track, musician, show, actor, place]) => ['A chance encounter behind “' + track + '”',
      musician[0].toUpperCase() + musician.slice(1) + ' traced the song back to meeting ' + actor + ' from ' + show + ' in ' + place + '.'],
  },
  {
    kind: 'Band names',
    pattern: /([A-Z][a-zA-Z0-9-]+) took their name from the (\d{4}) ([^.!?"]{2,40}) song "([^"]{2,55})"/,
    describe: ([, band, year, artist, song]) => ['Before there was ' + band + ', there was “' + song + '”',
      band + ' took their name from this ' + year + ' track by ' + artist + '.'],
  },
  {
    kind: 'Family influences',
    pattern: /singing style incorporating yodelling was inspired by her father, who used to sing "([^"]{2,65})"/i,
    describe: ([, song]) => ['“' + song + '”',
      'The singer learned the yodelling in her vocal style by copying her father as he sang this song.'],
  },
];

function describeRelation(r: Relationship): Connection {
  const { relation, evidence, version, format } = r;
  // Linked or italic spans can include the comma before a trailing credit.
  const clean = (entity: Relationship['from']) => ({ ...entity, name: entity.name.replace(/,+$/, '') });
  const from = clean(r.from), to = clean(r.to);
  const release = r.release && clean(r.release);
  const onAlbum = release ? ' on the album ' + release.name : '';
  const a = from.name, b = to.name;
  const copy: Record<Relationship['relation'], [string, string, string]> = {
    scored: ['Soundtrack', b, a + ' created music for ' + b + '.'],
    samples: ['Samples', 'Inside “' + a + '”', 'Listen for a sample of “' + b + '” in “' + a + '”.'],
    named_after: ['Band names', b, 'The name ' + a + ' traces back to ' + b + '.'],
    featured_in: ['On screen', b, (version === 'cover' ? 'The cover of ' : version ? 'The ' + version + ' version of ' : '') + '“' + a + '” was featured in ' + b + '.'],
    artwork_by: ['Cover art', b, b + ' worked on ' + a + '.'],
    inspired_by: ['Inspiration', 'Behind “' + a + '”', 'One source of inspiration for “' + a + '” was ' + b + '.'],
    covered: ['Cover versions', '“' + b + '”', format ? a + ' released a cover of “' + b + '” on ' + (/^(?:vinyl|cassette)$/i.test(format) ? '' : 'a ') + format + '.' : 'Look for the version of “' + b + '” by ' + a + onAlbum + '.'],
    collaborated_with: ['Collaborations', b, a + ' collaborated with ' + b + onAlbum + '.'],
    remixed_by: ['Remixes', '“' + a + '”', 'Look for the remix by ' + b + '.'],
    produced_by: ['Production', a, b + ' produced ' + a + '.'],
    directed_by: ['Directors', a, b + ' directed ' + (from.type === 'video' ? 'the video for “' + a + '”' : a) + '.'],
  };
  const [kind, title, story] = copy[relation];
  return { kind, title, story, sourceUrl: evidence.sourceUrl, relationship: { from, relation, to, release, version, format } };
}

export function extractConnections(artist: string, signals: RawSignalInput[], members: string[] = []): Connection[] {
  const found = new Map<string, Connection>();
  const inferred = new Map<string, Connection>();
  for (const signal of signals) {
    if (signal.source !== 'wikipedia' || signal.signalType !== 'lore_text' || !signal.sourceUrl) continue;
    let page: string;
    try {
      const url = new URL(signal.sourceUrl);
      if (url.origin !== 'https://en.wikipedia.org' || !url.pathname.startsWith('/wiki/')) continue;
      page = decodeURIComponent(url.pathname.slice(6)).replace(/_/g, ' ');
    } catch { continue; }
    if (!matchesArtistPage(artist, page)) continue;
    const relationships = (signal.payload?.relationships as Relationship[] | undefined)
      ?? extractRelationships(artist, signal);
    for (const relation of relationships) {
      if (relation.relation === 'collaborated_with' && members.some(m => key(m) === key(relation.to.name))) continue;
      const connection = describeRelation(relation);
      if (!inferred.has(key(connection.title))) inferred.set(key(connection.title), connection);
    }
    const passages = signal.payload?.passages as {text: string; disputed: boolean}[] | undefined;
    const paragraphs = passages?.filter(p => !p.disputed).map(p => p.text) ?? [signal.content];
    for (const paragraph of paragraphs) {
      const text = paragraph.replace(/&#91;.*?&#93;|\[\d+\]|&#160;/g, ' ')
        .replace(/&amp;/g, '&').replace(/[“”]/g, '"').replace(/\s+/g, ' ')
        .replace(/ +([,.’'!?])/g, '$1');
      for (const rule of rules) {
        const match = text.match(rule.pattern);
        if (!match) continue;
        let [title, story] = rule.describe(match, artist).map(value => value.replace(/,+(?=\.|$)/g, ''));
        if (rule.contextualTitle) {
          const album = text.slice(0, match.index).match(/\b(?:their|his|her) (?:\w+ ){0,2}album, ([^,]{1,70}),/g)?.at(-1)?.split(', ')[1]?.slice(0, -1);
          if (album) story = story.replace('in an album title.', 'in the title of ' + album + (/[!?]$/.test(album) ? '' : '.'));
        }
        if (title.length > 180 || story.length > 600 || /[<>]|&#|\[edit/i.test(title + story)) continue;
        const work = rule.work?.(match);
        if (!found.has(key(title))) found.set(key(title), {
          kind: rule.kind, title, story, sourceUrl: signal.sourceUrl, ...(work && { work }),
        });
      }
    }
  }
  for (const [id, entry] of inferred) {
    if (!found.has(id)) found.set(id, entry);
  }
  return [...found.values()];
}
