import type { Mention, Passage } from '../harvesters/wikiEvidence.js';

export type Argument = Mention & { inferred?: 'title' | 'credit' };

// Recover a missing title or credit only between a role and a grammatical
// boundary. Capitalization by itself is insufficient to identify a work.
const bareTitle = /\b(?:song|track|single|album|EP|novel|film|video game) (?:entitled |titled |called )?(\p{Lu}[\p{L}\p{N}'’-]*(?: (?:of|and|the|in|to|for|[\p{Lu}\d][\p{L}\p{N}'’-]*)){0,7})(?= (?:was|is|has|appears?|appeared|featured|samples?|sampled|became)\b)/gu;
const credit = /\b(?:produced by|directed by|remixed by|collaborated with|recorded with|illustrated by|producer|director|illustrator|designer) (\p{Lu}[\p{L}'’-]+(?: (?:de |van |von )?\p{Lu}[\p{L}'’-]+){1,3})(?=[,.;()]|$| (?:of|on|for|to|and|from|who|in|with)\b)/gu;

export function sentenceArguments(p: Passage, start: number, end: number): Argument[] {
  const text = p.text.slice(start, end);
  const mentions: Argument[] = p.mentions.filter(m => m.start >= start && m.end <= end);
  for (const [pattern, inferred] of [[bareTitle, 'title'], [credit, 'credit']] as const) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      const right = start + match.index! + match[0].length;
      const left = right - name.length;
      if (mentions.some(m => m.start < right && m.end > left)) continue;
      if (/\b(?:The|Records|Studios|Productions|Award|Awards|Festival|Original|Music|Entertainment)\b/.test(name) && inferred === 'credit') continue;
      mentions.push({ start: left, end: right, text: name, inferred, style: 'context' });
    }
  }
  // A broad link can include a role as well as the narrower italic title.
  return mentions.filter(m => !/^(?:soundtrack (?:to|for)|film|album|song) /i.test(m.text)
    || !mentions.some(n => n.start > m.start && n.end === m.end));
}

export function qualifier(between: string) {
  return /^['’]s?\s|^\s+(?:album|song|character|video game|novel|producer|director|illustrator|designer)\s+"?$/i.test(between);
}

// Normalize the connector only. Keep the original evidence and offsets intact.
export function connector(text: string, prev: Argument, next: Argument, mentions: Argument[]) {
  let gap = text.slice(prev.end, next.start);
  for (const owner of mentions) {
    if (owner.start < prev.end || owner.end >= next.start) continue;
    const rest = text.slice(owner.end, next.start);
    const prefix = rest.match(/^['’]s?\s+|^\s+(?:producer|director|illustrator|designer)\s+$/i)?.[0];
    if (prefix) gap = gap.replace(owner.text + prefix, '');
  }
  return gap.replace(/\s+/g, ' ').replace(/(?:\s+(?:also|later|subsequently|originally|previously|then))+\s+/gi, ' ');
}

export function isPlacement(gap: string) {
  if (!/\b(?:soundtrack|film|movie|video game|TV series|television series)\b/i.test(gap)) return false;
  if (!/\b(?:included|featured|used|appeared|appears|played|part|on the soundtrack)\b/i.test(gap)) return false;
  const phrase = gap.replace(/"/g, '').trim()
    .replace(/^(?:was|is|has been|had been|on) /i, '')
    .replace(/^(?:included|featured|used|appeared|appears|played|part) (?:as |on |in |of )/i, '')
    .replace(/^(?:(?:a|the|its) )?soundtrack (?:in|to|for|of|on)(?: |$)/i, '');
  return /^(?:the )?(?:\d{4} )?(?:(?:animated |documentary )?(?:film|movie|video game|TV series|television series))?$/i.test(phrase);
}

export function sampleDirection(gap: string) {
  const phrase = gap.replace(/"/g, '').trim()
    .replace(/^(?:was |is |has been |itself |heavily |\(?which )+/i, '')
    .replace(/ (?:the |their |a )?(?:song|track|single)$/i, '');
  if (/^(?:samples?|sampled|contains? a sample of|uses? a sample (?:of|from))$/i.test(phrase)) return 'forward';
  if (/^sampled (?:in|on|for|by)$/i.test(phrase)) return 'reverse';
}

export function isCover(before: string) {
  // Do not inherit the article artist across a change of subject or a video cameo.
  if (/\b(?:who|whom|whose|whereas|while|but|stars? of|cameo|appeared in|video for)\b[^.;]*\b(?:covered|cover)\b/i.test(before)) return false;
  return /\b(?:a |the |their )?(?:cover(?: version)? of|covered) (?:[^";.!?]{1,54}(?:['’]s?| song| track| single) )?(?:\d{4}s? )?(?:(?:hit|song|track|single) )?"$/i.test(before);
}
