import { ProviderCache } from './providerCache.js';
import { politeFetch, RateDeferred, rateSnapshot, type PoliteFetchOptions } from './rateLimiter.js';

let cache: ProviderCache | undefined;
export function useProviderCache(store: ProviderCache) { cache = store; }

// Provider adapters may project public fields before handing them to storage.
export function cachedProjection<T>(provider: string, key: string, ttlMs: number,
  load: () => Promise<T>, valid: (value: unknown) => boolean) {
  return cache ? cache.get(provider, key, ttlMs, load, valid) : load();
}

// Only explicitly opted-in public GETs can be shared. Never persist headers or traces.
export async function publicJson(url: string, options: PoliteFetchOptions,
  valid: (data: any) => boolean,
  { days = 7, missing }: { days?: number; missing?: (body: unknown) => unknown } = {}) {
  if (options.method || options.body || options.headers || new URL(url).username || new URL(url).password)
    throw Error('Expected a public GET');
  const load = async () => {
    const result = await politeFetch(url, { maxAttempts: 1, ...options });
    if (result.status === 429 || result.status === 503) {
      throw new RateDeferred(Date.now() + rateSnapshot(options.provider).waitMs);
    }
    if (result.status >= 500 || result.status === 408) throw Error('Provider unavailable ' + result.status);
    if (result.status === 404 && missing) {
      const empty = missing(JSON.parse(result.bodyText));
      if (empty && valid(empty)) return empty;
    }
    if (!result.ok) return null;
    const data = JSON.parse(result.bodyText);
    if (!data || data.error || !valid(data)) throw Error('Invalid provider response');
    return data;
  };
  const data = cache ? await cache.get(options.provider, 'json-v1:' + url, days * 86400000,
    load, item => !!item && valid(item)) : await load();
  return { ok: data !== null, bodyText: JSON.stringify(data) };
}
