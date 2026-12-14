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

function matchesLeadText(title: string, make: string | undefined, lead: ObjectLeadInput): boolean {
  const hay = `${title} ${make ?? ''}`.toLowerCase();
  if (GEAR_NOISE_RE.test(hay)) return false;

  if (lead.associatedPerson) {
    const parts = lead.associatedPerson.toLowerCase().trim().split(/\s+/);
    const lastName = parts[parts.length - 1];
    if (lastName && lastName.length >= 4 && !hay.includes(lastName)) {
      return false;
    }
    return true;
  }

  const tokens = lead.searchQuery
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && t !== 'signature');
  if (tokens.length === 0) return false;
  const hits = tokens.filter((t) => hay.includes(t)).length;
  return hits >= Math.max(1, Math.ceil(tokens.length * 0.5));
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
