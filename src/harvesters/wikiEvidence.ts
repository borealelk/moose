import type { RawSignalInput } from '../core/types.js';

export interface Mention {
  text: string;
  start: number;
  end: number;
  page?: string;
  style: 'linked' | 'italic' | 'quoted' | 'context';
}

export interface Passage {
  text: string;
  mentions: Mention[];
  references: string[];
  disputed: boolean;
  citationLinks?: { id: string; url: string }[];
}

const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '"', rdquo: '"',
};

function decode(s: string) {
  return s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (!code.startsWith('#')) return entities[code] ?? all;
    const n = Number(code.slice(1).replace(/^x/i, '0x'));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  }).replace(/[“”]/g, '"').replace(/\s+/g, ' ');
}

export function quoted(text: string): Mention[] {
  return [...text.matchAll(/"([^"\n]{1,100})"/g)].map(m => ({
    text: m[1].trim(), start: m.index! + 1, end: m.index! + m[0].length - 1, style: 'quoted',
  }));
}

// Tokenize a single prose paragraph. Keep offsets in the decoded text, including
// nested italic links. Reference markers may follow a name without a space.
export function paragraph(html: string): Passage {
  const references = [...new Set([...html.matchAll(/href="#(cite_note-[^"]+)"/g)].map(m => m[1]))];
  const disputed = /citation[_ ]needed|Template-Fact|failed verification|dubious/i.test(html);
  const clean = html.replace(/<(sup|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ');
  let text = '';
  const mentions: Mention[] = [];
  const open = new Map<string, { start: number; page?: string }>();
  for (const [token] of clean.matchAll(/<[^>]+>|[^<]+/g)) {
    if (token[0] !== '<') {
      text += decode(token);
      continue;
    }
    const tag = token.match(/^<(\/?)(a|i)\b/i);
    if (!tag) continue;
    const name = tag[2];
    if (!tag[1]) {
      const page = token.match(/href="\/wiki\/([^"#:<]+)(?:#[^"]*)?"/)?.[1];
      if (name === 'i' || page) open.set(name, { start: text.length, page });
    } else {
      const start = open.get(name);
      open.delete(name);
      if (!start) continue;
      const label = text.slice(start.start).trim();
      if (!label || label.length > 100) continue;
      mentions.push({ ...start, end: text.length, text: label, style: name === 'i' ? 'italic' : 'linked' });
    }
  }
  return { text, references, disputed, mentions: [...mentions, ...quoted(text)] };
}

const cue = /\b(?:sampl\w+|inspir\w+|influenc\w+|name[ds]?|cover(?:ed|s)?|soundtracks?|films?|movies?|video games?|remix\w*|illustrat\w+|artwork|sleeves?|novels?|books?|collaborat\w+|produced by|directed by|recorded (?:with|at)|featured (?:in|on)|appeared in|based on|guitars?|synthesizers?|scor(?:e|es|ed)|compos\w*|side projects?|formed|memoirs?|autobiograph\w*|publish\w*)\b/i;

export function wikiEvidence(html: string, title: string, base: string, revision?: number): RawSignalInput[] {
  // Associate bibliography links with their paragraph markers. Never fetch
  // external targets or treat the presence of a link as corroboration.
  const bibliography = new Map<string, string>();
  for (const [, id, body] of html.matchAll(/<li\b[^>]*\bid="(cite(?:_|&#95;)note-[^"]+)"[^>]*>([\s\S]*?)<\/li>/gi)) {
    const href = body.match(/\bhref="(https?:\/\/[^"]{1,1800})"/i)?.[1];
    if (!href) continue;
    try {
      const url = new URL(decode(href));
      if (!url.username && !url.password) bibliography.set(decode(id), url.href);
    } catch { /* Ignore malformed reference URLs. */ }
  }
  const blocks = new Map<string, { heading: string; passages: Passage[]; score: number }>();
  let anchor = '', heading = 'Overview', skip = false;
  const prose = html.replace(/<(table|style|script|figure)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  for (const match of prose.matchAll(/<(h[2-6]|p)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const [, tag, attrs, body] = match;
    if (tag !== 'p') {
      heading = decode(body.replace(/<[^>]+>/g, '')).replace(/\[edit\]/g, '').trim();
      anchor = decode((attrs + body).match(/\bid="([^"]+)"/)?.[1] ?? heading.replace(/ /g, '_'));
      if (tag === 'h2') skip = /^(?:references|notes|external links|sources|bibliography|see also|further reading)\b/i.test(heading);
      continue;
    }
    if (skip) continue;
    const p = paragraph(body);
    if (p.text.length < 20) continue;
    const relevant = cue.test(p.text);
    // Rank relevant sections first. Preserve the rest for later extraction.
    const block = blocks.get(anchor) ?? { heading, passages: [], score: 0 };
    p.citationLinks = p.references.flatMap(id => {
      const url = bibliography.get(id);
      return url ? [{ id, url }] : [];
    });
    block.passages.push(p);
    block.score += (relevant ? 2 : 0) + Number(p.references.length > 0);
    blocks.set(anchor, block);
  }
  return [...blocks].sort((a, b) => b[1].score - a[1].score).map(([id, block]) => ({
    source: 'wikipedia', signalType: 'lore_text',
    externalKey: 'wiki-prose-' + (id || 'intro'),
    title: title + ' — ' + block.heading,
    content: block.passages.map(p => p.text).join('\n'),
    sourceUrl: id ? base + '#' + encodeURIComponent(id) : base,
    payload: { revision, passages: block.passages }, ttlDays: 45,
  }));
}
