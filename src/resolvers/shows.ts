import { config } from '../config.js';
import { politeFetch } from '../core/rateLimiter.js';
import type { ResolvedListingInput, SubjectRecord } from '../core/types.js';

interface TmEvent {
  id: string;
  name: string;
  url?: string;
  images?: Array<{ url: string; width?: number }>;
  dates?: { start?: { dateTime?: string; localDate?: string } };
  priceRanges?: Array<{ min?: number; currency?: string }>;
  _embedded?: {
    venues?: Array<{
      name?: string;
      city?: { name?: string };
      country?: { countryCode?: string };
    }>;
  };
}

export async function resolveLiveShows(
  subject: SubjectRecord,
  metadata: Record<string, unknown>,
): Promise<ResolvedListingInput[]> {
  const listings: ResolvedListingInput[] = [];
  const apiKey = config.providers.ticketmasterApiKey;
  const fallbackImage =
    (typeof subject.context.imageUrl === 'string' ? subject.context.imageUrl : null) ??
    (typeof metadata.wikipediaThumbnail === 'string' ? metadata.wikipediaThumbnail : null);
  const links = (metadata.officialLinks as Record<string, string | undefined> | undefined) ?? {};

  if (apiKey) {
    try {
      const params = new URLSearchParams({
        apikey: apiKey,
        keyword: subject.name,
        classificationName: 'music',
        sort: 'date,asc',
        size: '3',
      });
      const res = await politeFetch(
        `https://app.ticketmaster.com/discovery/v2/events.json?${params.toString()}`,
        {
          provider: 'ticketmaster',
          subjectId: subject.id,
          subjectName: subject.name,
          timeoutMs: 7000,
        },
      );

      if (res.ok) {
        const json = JSON.parse(res.bodyText) as { _embedded?: { events?: TmEvent[] } };
        const normName = subject.name.toLowerCase();
        const events = (json._embedded?.events ?? [])
          .filter((e) => e.name.toLowerCase().includes(normName))
          .slice(0, 2);

        for (const ev of events) {
          if (!ev.url) continue;
          const venue = ev._embedded?.venues?.[0];
          const location = [venue?.name, venue?.city?.name, venue?.country?.countryCode]
            .filter(Boolean)
            .join(' · ');
          const dateRaw = ev.dates?.start?.dateTime ?? ev.dates?.start?.localDate ?? null;
          const eventDate = dateRaw ? new Date(dateRaw) : null;
          const range = ev.priceRanges?.[0];
          const bestImg = ev.images?.sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;

          listings.push({
            category: 'show',
            resolver: 'ticketmaster',
            externalKey: `tm-${ev.id}`,
            title: ev.name,
            subtitle: location || 'Upcoming Show',
            whyItMatters: `Live tour date for ${subject.name}.`,
            imageUrl: bestImg ?? fallbackImage,
            priceDisplay:
              range?.min && range?.currency
                ? `From ${Math.round(range.min)} ${range.currency}`
                : null,
            currency: range?.currency ?? null,
            eventDate: eventDate && !Number.isNaN(eventDate.getTime()) ? eventDate : null,
            venueLocation: location || null,
            buyUrl: ev.url,
            ctaLabel: 'Get Tickets',
            qualityScore: 88,
            ttlHours: 12,
          });
        }
      }
    } catch {
      // Fall through cleanly
    }
  }

  if (listings.length === 0) {
    const tourUrl =
      links.bandsintown ??
      links.songkick ??
      `https://www.bandsintown.com/search?query=${encodeURIComponent(subject.name)}`;
    listings.push({
      category: 'show',
      resolver: 'tour-tracker',
      externalKey: `tour-${subject.normalizedName}`,
      title: `${subject.name} — Live Tour Dates & Alerts`,
      subtitle: 'Upcoming shows & presale alerts',
      whyItMatters: `Track live tour announcements and festival dates for ${subject.name}.`,
      imageUrl: fallbackImage,
      buyUrl: tourUrl,
      ctaLabel: 'Track Tour Dates',
      qualityScore: 52,
      ttlHours: 48,
    });
  }

  return listings;
}
