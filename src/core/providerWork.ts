import { pool } from './db.js';
import type { CatalogRetries } from './catalog.js';
import { rateSnapshot, RateDeferred } from './rateLimiter.js';
import { resolveCoverArtUrl } from '../resolvers/vinyl.js';
import { discogsStep } from '../harvesters/discogs.js';
import type { SubjectRecord, ResolvedListingInput, RawSignalInput } from './types.js';

export type Lane = 'combined' | 'relationships' | 'research' | 'catalog' | 'artwork' | 'discogs';

// Each turn advances one provider checkpoint. The worker commits the cursor
// after persisting the result and delivering any incremental update.
export async function providerStep(lane: 'artwork' | 'discogs', subject: SubjectRecord, retries: CatalogRetries) {
  const state = retries[lane];
  const listings: ResolvedListingInput[] = [];
  const signals: RawSignalInput[] = [];
  delete retries[lane];
  try {
    if (lane === 'discogs') {
      const { signal, cursor } = await discogsStep(subject, String(subject.enrichedMetadata.discogsId ?? ''), state.cursor);
      if (signal) signals.push(signal);
      if (cursor) retries.discogs = { at: Date.now() + rateSnapshot('discogs').waitMs, attempts: 0, cursor };
    } else {
      const { rows } = await pool.query<ResolvedListingInput>(
        `SELECT category, resolver, external_key AS "externalKey", title, subtitle, image_url AS "imageUrl",
          why_it_matters AS "whyItMatters", buy_url AS "buyUrl", cta_label AS "ctaLabel", metadata
         FROM moose.resolved_listings WHERE subject_id=$1 AND resolver='coverart-vinyl'
           AND relevance_label <> 'rejected' AND expires_at > now()
           AND external_key > $2 AND ($3::text[] IS NULL OR external_key=ANY($3))
           ORDER BY external_key LIMIT 2`, [subject.id, state.after ?? '', state.retryCovers ?? null]);
      const item = rows[0];
      const missed = [...(state.missed ?? [])];
      if (item) {
        try {
          const imageUrl = item.imageUrl ?? await resolveCoverArtUrl(String(item.metadata?.releaseGroupId), Date.now() + 6000, true);
          if (imageUrl) listings.push({ ...item, qualityScore: 84, ttlHours: 168, imageUrl });
        } catch (err) {
          if (err instanceof RateDeferred) throw err;
          // An unavailable image must not strand later albums by the same artist.
          missed.push(item.externalKey);
        }
      }
      if (rows.length > 1) {
        retries.artwork = { ...state, at: Date.now(), after: item.externalKey, missed };
      } else if (missed.length) {
        retries.artwork = { attempts: state.attempts + 1, retryCovers: missed,
          at: Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(state.attempts, 7)) };
      }
    }
  } catch (error) {
    const attempts = state.attempts + 1;
    const at = Date.now() + Math.min(3600000, 5000 * 2 ** Math.min(attempts, 10));
    retries[lane] = { ...state, attempts, at: Math.max(at, error instanceof RateDeferred ? error.until : 0) };
    console.warn('[moose:provider]', subject.name, lane, error instanceof Error ? error.message : 'unavailable');
  }
  return { listings, signals };
}
