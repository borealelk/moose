import type { RawSignalInput } from '../core/types.js';
import { extractRelationships } from '../extractors/relationships.js';
import type { Passage } from './wikiEvidence.js';

// A soft text budget bounds extraction per worker turn. Always consume a
// whole paragraph, even when it exceeds the budget by itself.
export function articlePage(artist: string, sections: RawSignalInput[], budget = 16000) {
  const remaining = [...sections];
  const signals: RawSignalInput[] = [];
  while (remaining.length && budget > 0) {
    const s = remaining.shift()!;
    const passages = s.payload!.passages as Passage[];
    let n = 0;
    while (n < passages.length && budget > 0) budget -= 1 + passages[n++].text.length;
    const part = (items: Passage[]) => ({ ...s, content: items.map(p => p.text).join('\n'),
      payload: { ...s.payload, passages: items } });
    const ready: RawSignalInput = part(passages.slice(0, n));
    ready.payload!.relationships = extractRelationships(artist, ready);
    signals.push(ready);
    if (n < passages.length) {
      const next = part(passages.slice(n));
      next.externalKey = s.externalKey.replace(/:part-\d+$/, '') + ':part-' + (passages.length - n);
      remaining.unshift(next);
    }
  }
  return { signals, remaining };
}

export function articleCursor(artist: string, remaining: RawSignalInput[]): RawSignalInput {
  return { source: 'wikipedia', signalType: 'article_page', externalKey: 'wiki-remaining',
    content: '', title: artist, payload: { remaining }, ttlDays: 45 };
}
