import { politeFetch } from '../core/rateLimiter.js';
import type {
  ObjectLeadInput,
  ResolvedListingInput,
  SubjectRecord,
} from '../core/types.js';

interface OpenLibraryDoc {
  key?: string;
  title?: string;
  author_name?: string[];
  first_publish_year?: number;
  cover_i?: number;
}

export async function resolveMarketplaceLead(
  subject: SubjectRecord,
  lead: ObjectLeadInput,
  fallbackImage: string | null,
): Promise<ResolvedListingInput> {
  // Book leads → resolve crisp cover & metadata via free Open Library API!
  if (lead.category === 'book' || lead.preferredResolver === 'books') {
    try {
      const res = await politeFetch(
        `https://openlibrary.org/search.json?q=${encodeURIComponent(lead.searchQuery)}&limit=1`,
        {
          provider: 'openlibrary',
          subjectId: subject.id,
          subjectName: subject.name,
          timeoutMs: 6500,
        },
      );
      if (res.ok) {
        const json = JSON.parse(res.bodyText) as { docs?: OpenLibraryDoc[] };
        const doc = json.docs?.[0];
        if (doc?.title) {
          const coverUrl = doc.cover_i
            ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`
            : fallbackImage;
          const author = doc.author_name?.[0];
          return {
            leadKey: lead.leadKey,
            category: 'book',
            resolver: 'openlibrary',
            externalKey: `book-${lead.leadKey}`,
            title: doc.title,
            subtitle: [author, doc.first_publish_year].filter(Boolean).join(' · ') || 'Book Reference',
            whyItMatters: lead.whyItMatters,
            associatedPerson: lead.associatedPerson ?? null,
            imageUrl: coverUrl,
            buyUrl: `https://bookshop.org/beta-search?keywords=${encodeURIComponent(
              `${doc.title} ${author ?? ''}`.trim(),
            )}`,
            ctaLabel: 'Find Book',
            qualityScore: 83,
            evidenceUrl: lead.evidenceUrl ?? null,
            ttlHours: 168,
          };
        }
      }
    } catch {
      // Fall through to marketplace search
    }
  }

  // Apparel / props / vintage collectibles → eBay or Etsy curated hunt links
  const useEtsy = lead.category === 'lore' || lead.category === 'collectible';
  const buyUrl = useEtsy
    ? `https://www.etsy.com/search?q=${encodeURIComponent(lead.searchQuery)}`
    : `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(lead.searchQuery)}`;

  return {
    leadKey: lead.leadKey,
    category: lead.category,
    resolver: useEtsy ? 'etsy-search' : 'ebay-search',
    externalKey: `mkt-${lead.leadKey}`,
    title: lead.name,
    subtitle: lead.subtitle ?? (useEtsy ? 'Independent & Cult Finds' : 'Vintage & Secondary Market'),
    whyItMatters: lead.whyItMatters,
    associatedPerson: lead.associatedPerson ?? null,
    imageUrl: fallbackImage,
    buyUrl,
    ctaLabel: useEtsy ? 'Explore on Etsy' : 'Hunt on eBay',
    qualityScore: 78,
    evidenceUrl: lead.evidenceUrl ?? null,
    ttlHours: 72,
  };
}
