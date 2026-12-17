export type LeadCategory =
  | 'gear'
  | 'lore'
  | 'merch'
  | 'show'
  | 'apparel'
  | 'book'
  | 'collectible';

export interface SubjectRecord {
  id: string;
  blueprint: string;
  externalKey: string;
  name: string;
  normalizedName: string;
  context: Record<string, unknown>;
  enrichedMetadata: Record<string, unknown>;
  harvestedAt: string | null;
  resolvedAt: string | null;
}

/**
 * Unstructured or semi-structured clue harvested from a non-commerce or official source.
 * Examples: Wikipedia personnel section, Reddit "what jacket is this?" thread,
 * YouTube Rig Rundown description, Shopify official store product, MusicBrainz lineup.
 */
export interface RawSignalInput {
  source: string;
  signalType:
    | 'entity_profile'
    | 'member_roster'
    | 'relationship_graph'
    | 'tracklist'
    | 'article_page'
    | 'catalog_page'
    | 'recording_page'
    | 'song_evidence'
    | 'lore_text'
    | 'community_thread'
    | 'video_clue'
    | 'official_product'
    | 'external_link';
  externalKey: string;
  title: string;
  content: string;
  sourceUrl?: string | null;
  payload?: Record<string, unknown>;
  ttlDays?: number;
}

/**
 * A canonical "latent object" distilled from raw signals — something a fan would love
 * even though the original source wasn't a product catalog.
 */
export interface ObjectLeadInput {
  category: LeadCategory;
  leadKey: string;
  name: string;
  subtitle?: string | null;
  whyItMatters: string;
  associatedPerson?: string | null;
  searchQuery: string;
  preferredResolver: 'reverb' | 'shopify' | 'vinyl' | 'marketplace' | 'shows' | 'books';
  evidenceSource: string;
  evidenceUrl?: string | null;
  confidence: number; // 0-100
  metadata?: Record<string, unknown>;
}

/**
 * A concrete, buyable or actionable listing hydrated from an ObjectLead or direct store.
 */
export interface ResolvedListingInput {
  leadKey?: string | null;
  category: LeadCategory;
  resolver: string;
  externalKey: string;
  title: string;
  subtitle?: string | null;
  whyItMatters: string;
  associatedPerson?: string | null;
  imageUrl?: string | null;
  priceDisplay?: string | null;
  currency?: string | null;
  eventDate?: Date | null;
  venueLocation?: string | null;
  buyUrl: string;
  ctaLabel: string;
  qualityScore: number;
  evidenceUrl?: string | null;
  metadata?: Record<string, unknown>;
  ttlHours?: number;
}

export interface HarvestContext {
  /** First background pass after a new root discovery. */
  progressive?: boolean;
  refresh?: boolean;
  identityRetryAt?: number;
  subject: SubjectRecord;
  accumulatedMetadata: Record<string, unknown>;
  existingSignals: RawSignalInput[];
}

export interface HarvesterResult {
  signals: RawSignalInput[];
  directListings?: ResolvedListingInput[];
  metadataPatch?: Record<string, unknown>;
}

export interface DiscoveryBlueprint {
  name: string;
  description: string;
  /** Subreddits or search keywords tailored to this domain for Reddit Fan-Detective */
  redditSearchQueries: (subject: SubjectRecord, meta: Record<string, unknown>) => string[];
  /** YouTube queries tailored to this domain (e.g. Rig Rundown, What's In My Bag, Gear Breakdown) */
  youtubeSearchQueries: (subject: SubjectRecord, meta: Record<string, unknown>) => string[];
  /** Extraction guidance injected into the Latent Object Extractor (deterministic + LLM) */
  extractionHint: string;
  /** Ordered list of harvester names to run for this blueprint */
  harvesters: Array<'musicbrainz' | 'wikipedia' | 'shopify' | 'reddit' | 'youtube'>;
  relationships?: import('./relationships.js').RelationshipPlan;
  expand?: (ctx: HarvestContext, previous: RawSignalInput[]) => Promise<RawSignalInput[]>;
  /** Whether to also run live event/show resolution */
  includeLiveShows: boolean;
  /** Whether to also run physical vinyl/release resolution */
  includeVinyl: boolean;
}
