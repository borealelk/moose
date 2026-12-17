import { resolveActiveLlmProvider } from '../config.js';
import { generateStructuredJson } from '../core/llmClient.js';
import type {
  DiscoveryBlueprint,
  LeadCategory,
  ObjectLeadInput,
  RawSignalInput,
  SubjectRecord,
} from '../core/types.js';

interface PatternRule {
  regex: RegExp;
  category: LeadCategory;
  resolver: ObjectLeadInput['preferredResolver'];
  subtitle: string;
}

// Deterministic latent object detectors scanning harvested Wikipedia, Reddit & YouTube text
const DETERMINISTIC_RULES: PatternRule[] = [
  {
    regex:
      /\b((?:Fender|Gibson|Ibanez|ESP|LTD|PRS|Schecter|Jackson|Gretsch|Rickenbacker|Music Man|Epiphone|Squier)[ \t]+[A-Z0-9][A-Za-z0-9\-']*(?:[ \t]+[A-Z0-9][A-Za-z0-9\-']*){0,3})\b/g,
    category: 'gear',
    resolver: 'reverb',
    subtitle: 'Instrument Spotted in Lore',
  },
  {
    regex:
      /\b((?:Mesa\/?Boogie|Marshall|Orange|Ampeg|Vox|Diezel|Peavey|Friedman|Soldano|Bogner|EVH|Roland|Akai|Moog|Korg|Sequential|Prophet|Shure|Neumann)[ \t]+[A-Z0-9][A-Za-z0-9\-']*(?:[ \t]+[A-Z0-9][A-Za-z0-9\-']*){0,2})\b/g,
    category: 'gear',
    resolver: 'reverb',
    subtitle: 'Amp / Synth / Studio Rig',
  },
  {
    regex:
      /\b((?:Boss|Electro-Harmonix|Big Muff|Strymon|EarthQuaker|MXR|Dunlop|ProCo Rat|Ibanez Tube Screamer|Line 6|DigiTech|Eventide|Walrus Audio|Chase Bliss)[ \t]+[A-Z0-9][A-Za-z0-9\-']*(?:[ \t]+[A-Z0-9][A-Za-z0-9\-']*){0,2})\b/g,
    category: 'gear',
    resolver: 'reverb',
    subtitle: 'Pedal / Effect Spotted',
  },
  {
    regex:
      /\b((?:Dickies|Carhartt|Dr\.?\s*Martens|Ray-Ban|Casio|Seiko|Polaroid|Leica|Vans|Converse|Adidas|Nike)[ \t]+[A-Z0-9][A-Za-z0-9\-']*(?:[ \t]+[A-Z0-9][A-Za-z0-9\-']*){0,2})\b/g,
    category: 'apparel',
    resolver: 'marketplace',
    subtitle: 'Style / Prop Reference',
  },
];

// Ambiguous brands also appear as people, places, bands and record titles.
// Require recognizable model evidence for those brands and for apparel searches.
function isProductCandidate(name: string, category: LeadCategory): boolean {
  if (category === 'apparel') {
    // Strip calendar years before looking for numeric product codes.
    const product = name.replace(/\b(?:19|20)\d{2}\b/g, '');
    return /\b(?:Air Max|Air Force|Jordan|Dunk|Cortez|Superstar|Samba|Gazelle|Chuck Taylor|All Star|Old Skool|Sk8-Hi|Slip-On|Wayfarer|Aviator|G-Shock|Detroit Jacket|boots?|shoes?|sneakers?|jacket|hoodie|pants|jeans|watch|camera)\b|\d{3}/i.test(product);
  }
  if (/^\S+ (?:Drums|Guitar|Amplifier|Bass|Keyboards)$/i.test(name)) return false;
  if (/^(?:Orange|Jackson|Marshall|Roland|Boss|Friedman|Prophet|Vox) /i.test(name)) {
    return /\b(?:[A-Z]+-?\d+[A-Z0-9-]*|\d{3,4}[A-Z]*|[A-Z]+[ -]\d{2,}|Plexi|Bluesbreaker|Jubilee|JCM|JVM|Rockerverb|Terror|Jazz Chorus|Juno|Jupiter|Katana|Dinky|Soloist|Rhoads|King V|Kelly|Warrior|Doubleneck|Signature|Roundhorn|Super Lead|Super Bass)\b/i.test(name.split(' ').slice(1).join(' '));
  }
  return true;
}

function slugKey(prefix: string, text: string): string {
  return `${prefix}-${text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`;
}

function extractDeterministicLeads(
  subject: SubjectRecord,
  signals: RawSignalInput[],
  metadata: Record<string, unknown>,
): ObjectLeadInput[] {
  const leads: ObjectLeadInput[] = [];
  const seenKeys = new Set<string>();

  const members =
    (metadata.members as Array<{ name: string; roles: string[]; isCurrent: boolean }> | undefined) ??
    [];
  // Build a set of band & member names so e.g. "Roland Orzabal" never triggers the "Roland" synth regex!
  const personNameNorms = new Set(
    [subject.name, ...members.map((m) => m.name)].map((n) =>
      n.toLowerCase().replace(/[^a-z0-9]/g, ''),
    ),
  );

  // 1. Scan harvested Wikipedia, Reddit & YouTube signals for concrete unlisted objects
  for (const signal of signals) {
    if (!['lore_text', 'community_thread', 'video_clue'].includes(signal.signalType)) continue;
    const text = `${signal.title}\n${signal.content}`;

    for (const rule of DETERMINISTIC_RULES) {
      if (signal.source === 'member-equipment' && rule.category !== 'gear') continue;
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(text)) !== null) {
        const candidate = match[1].trim()
          .replace(/\s+(?:In|On|At|By|From|And|With|For|The)\b.*$/, '')
          .replace(/\b(Stratocaster|Jazzmaster|Telecaster|Flying V)s$/, '$1');
        if (!isProductCandidate(candidate, rule.category)) continue;
        if (candidate.length < 6 || candidate.length > 52) continue;

        const candNorm = candidate.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (personNameNorms.has(candNorm)) continue;
        // Skip false matches like "Gibson Guitars", "Fender Guitars", "Marshall Islands"
        if (/\b(islands|records|music|company|guitars|amplifiers|band|studios)\b/i.test(candidate)) {
          continue;
        }

        const key = slugKey(rule.category, candidate);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        leads.push({
          category: rule.category,
          leadKey: key,
          name: candidate,
          subtitle: rule.subtitle,
          associatedPerson: typeof signal.payload?.member === 'string' ? signal.payload.member : null,
          whyItMatters: `Mentioned in ${signal.source} signal for ${subject.name}: "${signal.title.slice(0, 110)}"`,
          searchQuery: candidate,
          preferredResolver: rule.resolver,
          evidenceSource: signal.source,
          evidenceUrl: signal.sourceUrl ?? null,
          confidence: signal.source === 'reddit' || signal.source === 'youtube' ? 82 : 76,
        });

        if (leads.length >= 6) break;
      }
      if (leads.length >= 6) break;
    }
    if (leads.length >= 6) break;
  }

  // 2. Add top instrumentalists from member_roster as signature-gear leads
  // Require full names (2+ words, >= 7 chars) so first-name-only credits like "Roman" never mismatch other bands!
  // Prioritize guitarists/bassists first since they have the richest official manufacturer catalog on Reverb.
  const rolePriority = (roles: string[]): number => {
    const joined = roles.join(' ').toLowerCase();
    if (joined.includes('guitar')) return 0;
    if (joined.includes('bass')) return 1;
    if (joined.includes('drums')) return 2;
    return 3;
  };

  const instrumentalists = members
    .filter((m) => m.isCurrent)
    .filter((m) => {
      const words = m.name.trim().split(/\s+/);
      return words.length >= 2 && m.name.trim().length >= 7;
    })
    .filter((m) =>
      m.roles.some((r) =>
        ['guitar', 'bass', 'drums', 'keyboard', 'synthesizer'].some((inst) => r.includes(inst)),
      ),
    )
    .sort((a, b) => rolePriority(a.roles) - rolePriority(b.roles))
    .slice(0, 5);

  for (const member of instrumentalists) {
    const key = slugKey('member-gear', member.name);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    leads.push({
      category: 'gear',
      leadKey: key,
      name: `${member.name} Signature & Stage Gear`,
      subtitle: member.roles.slice(0, 2).join(' · ') || 'Band Member Rig',
      whyItMatters: `Stage instruments and signature gear associated with ${member.name} of ${subject.name}.`,
      associatedPerson: member.name,
      searchQuery: `${member.name} signature`,
      preferredResolver: 'reverb',
      evidenceSource: 'musicbrainz',
      evidenceUrl: typeof metadata.musicbrainzId === 'string'
        ? 'https://musicbrainz.org/artist/' + metadata.musicbrainzId : null,
      confidence: 80,
    });
  }

  return leads;
}

interface GeminiLead {
  category: LeadCategory;
  name: string;
  subtitle?: string;
  whyItMatters: string;
  associatedPerson?: string | null;
  searchQuery: string;
  preferredResolver: ObjectLeadInput['preferredResolver'];
  evidenceUrl?: string | null;
}

async function extractWithLlm(
  subject: SubjectRecord,
  signals: RawSignalInput[],
  blueprint: DiscoveryBlueprint,
): Promise<ObjectLeadInput[]> {
  const evidenceDigest = signals
    .slice(0, 10)
    .map(
      (s, i) =>
        `[${i + 1}] (${s.source}/${s.signalType}) ${s.title}${s.sourceUrl ? ` <${s.sourceUrl}>` : ''}\n${s.content.slice(0, 550)}`,
    )
    .join('\n\n');

  const systemPrompt =
    'You are Moose, a latent-object discovery engine that extracts specific, real, verifiable physical items from unstructured cultural evidence. Never suggest generic logo t-shirts, phone cases, or mugs. Always return valid JSON with an "items" array.';

  const userPrompt = `Subject: "${subject.name}" (blueprint: ${blueprint.name})
Guidance: ${blueprint.extractionHint}

Harvested real-world evidence signals:
${evidenceDigest || '(No raw signals harvested yet — rely only on widely verified iconic items for this subject.)'}

Return ONLY valid JSON in this exact shape:
{
  "items": [
    {
      "category": "gear" | "lore" | "apparel" | "book" | "collectible",
      "name": "Specific real object name (max 65 chars)",
      "subtitle": "2-5 word sublabel (e.g. 'As Seen in 2001 Video' or 'Baritone 7-String')",
      "whyItMatters": "1-2 crisp sentences explaining the exact real connection to ${subject.name}.",
      "associatedPerson": "Person/member name or null",
      "searchQuery": "Clean marketplace search query to find this exact object",
      "preferredResolver": "reverb" | "marketplace" | "vinyl" | "books",
      "evidenceUrl": "URL from the harvested signals above if applicable, else null"
    }
  ]
}
Include 4 to 6 high-signal items.`;

  try {
    const response = await generateStructuredJson({
      systemPrompt,
      userPrompt,
      subjectId: subject.id,
      subjectName: subject.name,
    });
    if (!response) return [];

    const parsedRaw = JSON.parse(response.rawText) as GeminiLead[] | { items?: GeminiLead[] };
    const parsed = Array.isArray(parsedRaw) ? parsedRaw : parsedRaw.items ?? [];
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((item) => item.name && item.whyItMatters && item.searchQuery)
      .slice(0, 6)
      .map((item) => ({
        category: item.category ?? 'lore',
        leadKey: slugKey(`llm-${item.category}`, item.name),
        name: item.name.slice(0, 90),
        subtitle: item.subtitle?.slice(0, 70) ?? null,
        whyItMatters: item.whyItMatters.slice(0, 300),
        associatedPerson: item.associatedPerson ?? null,
        searchQuery: item.searchQuery.slice(0, 120),
        preferredResolver: item.preferredResolver ?? 'marketplace',
        evidenceSource: `${response.provider}:${response.model}`,
        evidenceUrl: item.evidenceUrl ?? null,
        confidence: 88,
      }));
  } catch {
    return [];
  }
}

export async function extractLatentObjectLeads(
  subject: SubjectRecord,
  signals: RawSignalInput[],
  metadata: Record<string, unknown>,
  blueprint: DiscoveryBlueprint,
): Promise<ObjectLeadInput[]> {
  const deterministicLeads = extractDeterministicLeads(subject, signals, metadata);
  const llmLeads = resolveActiveLlmProvider() === 'none'
    ? []
    : await extractWithLlm(subject, signals, blueprint);

  const merged: ObjectLeadInput[] = [];
  const seen = new Set<string>();

  for (const lead of [...llmLeads, ...deterministicLeads]) {
    const normTitle = lead.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (seen.has(normTitle)) continue;
    seen.add(normTitle);
    merged.push(lead);
  }

  return merged.slice(0, 12);
}
