import { politeFetch } from '../core/rateLimiter.js';
import type {
  ObjectLeadInput,
  ResolvedListingInput,
  SubjectRecord,
} from '../core/types.js';

const REVERB_CSPS_API = 'https://api.reverb.com/api/csps';

interface ReverbPhoto {
  _links?: {
    full?: { href?: string };
    large_crop?: { href?: string };
  };
}

interface ReverbCspItem {
  id: number;
  slug?: string;
  title: string;
  brand?: { name?: string };
  photos?: ReverbPhoto[];
  _links?: {
    web?: { href?: string };
  };
  price_guide_summary?: {
    estimated_value?: {
      price_low?: { display?: string };
      price_high?: { display?: string };
    };
  };
}

const GEAR_NOISE_RE =
  /\b(magazine|issue|tab book|sheet music|songbook|guitar tab|sticker|decal|pick pack|guitar pick|plectrum|strings|manual|patch cable|poster|flyer|dvd|vhs|cd|cassette|t-shirt|shirt|hoodie|keychain|pin|patch)\b/i;

function getPhoto(photos?: ReverbPhoto[]): string | null {
  const first = photos?.[0]?._links;
  return first?.full?.href ?? first?.large_crop?.href ?? null;
}

function words(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function matchesLeadText(title: string, make: string | undefined, lead: ObjectLeadInput): boolean {
  const hay = title + ' ' + (make ?? '');
  if (GEAR_NOISE_RE.test(hay)) return false;
  const tokens = words(hay);
  if (lead.associatedPerson) {
    // A surname alone can match unrelated product lines, e.g. Fender Champion.
    const name = words(lead.associatedPerson);
    return name.length >= 2 && (' ' + tokens.join(' ') + ' ').includes(' ' + name.join(' ') + ' ');
  }

  const query = words(lead.searchQuery).filter(t => t !== 'signature');
  const [brand, ...model] = query;
  if (!brand || !tokens.includes(brand) || model.length === 0) return false;
  // Ignore punctuation in model codes (WH-10 vs WH10V3) but require the model,
  // rather than accepting any product from the same manufacturer.
  const code = model.join('');
  if (/\d/.test(code)) {
    for (let i = 0; i < tokens.length; i++) {
      let candidate = '';
      for (let j = i; j < tokens.length && candidate.length < code.length; j++) {
        candidate += tokens[j];
        if (candidate === code || (candidate.startsWith(code) && /^v\d+$/.test(candidate.slice(code.length)))) {
          return true;
        }
      }
    }
  }
  return model.every(t => tokens.includes(t));
}

function buildReverbSearchUrl(query: string): string {
  return `https://reverb.com/marketplace?query=${encodeURIComponent(query)}`;
}

export async function resolveReverbGearLead(
  subject: SubjectRecord,
  lead: ObjectLeadInput,
): Promise<ResolvedListingInput | null> {
  const trace = { subjectId: subject.id, subjectName: subject.name };
  const headers = {
    Accept: 'application/hal+json',
    'Accept-Version': '3.0',
  };

  // Strip trailing "signature" for cleaner official catalog matching
  const cleanQuery = lead.searchQuery.replace(/\bsignature\b/gi, '').trim() || lead.searchQuery;

  // Official Manufacturer Catalog (/api/csps) ONLY — guaranteed clean studio press photos!
  // Never fall back to /api/listings/all, because private sellers upload home photos even on "brand-new" listings.
  try {
    const cspUrl = `${REVERB_CSPS_API}?query=${encodeURIComponent(cleanQuery)}&per_page=8&page=1`;
    const cspRes = await politeFetch(cspUrl, {
      provider: 'reverb',
      ...trace,
      headers,
      timeoutMs: 7500,
    });

    if (!cspRes.ok) return null;

    const json = JSON.parse(cspRes.bodyText) as {
      comparison_shopping_pages?: ReverbCspItem[];
    };

    const bestCsp = (json.comparison_shopping_pages ?? []).find(
      (item) =>
        Boolean(getPhoto(item.photos)) &&
        matchesLeadText(item.title, item.brand?.name, lead),
    );

    if (!bestCsp) return null;

    const low = bestCsp.price_guide_summary?.estimated_value?.price_low?.display;
    const high = bestCsp.price_guide_summary?.estimated_value?.price_high?.display;
    const priceDisplay = low && high ? `${low}–${high}` : low ? `From ${low}` : null;

    return {
      leadKey: lead.leadKey,
      category: 'gear',
      resolver: 'reverb',
      externalKey: `reverb-csp-${bestCsp.id}`,
      title: bestCsp.title,
      subtitle: bestCsp.brand?.name
        ? `${bestCsp.brand.name} · Official Model`
        : lead.subtitle ?? 'Official Model',
      whyItMatters: lead.whyItMatters,
      associatedPerson: lead.associatedPerson ?? null,
      imageUrl: getPhoto(bestCsp.photos),
      priceDisplay,
      currency: priceDisplay ? 'USD' : null,
      buyUrl: bestCsp._links?.web?.href ?? buildReverbSearchUrl(bestCsp.title),
      ctaLabel: 'Find on Reverb',
      qualityScore: 95,
      evidenceUrl: lead.evidenceUrl ?? null,
      metadata: {
        cspId: bestCsp.id,
        brand: bestCsp.brand?.name,
        imageFit: 'contain',
      },
      ttlHours: 72,
    };
  } catch {
    return null;
  }
}
