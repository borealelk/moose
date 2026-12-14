import { politeFetch } from '../core/rateLimiter.js';
import type {
  HarvestContext,
  HarvesterResult,
  RawSignalInput,
  ResolvedListingInput,
} from '../core/types.js';

interface ShopifyProduct {
  id: number;
  title: string;
  handle: string;
  product_type?: string;
  vendor?: string;
  tags?: string[] | string;
  published_at?: string;
  created_at?: string;
  images?: Array<{ src?: string }>;
  variants?: Array<{ price?: string; available?: boolean }>;
}

const SKIP_DOMAINS = [
  'bandcamp.com',
  'spotify.com',
  'facebook.com',
  'instagram.com',
  'youtube.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'wikipedia.org',
  'discogs.com',
  'musicbrainz.org',
];

function getCandidateStoreOrigins(ctx: HarvestContext): string[] {
  const links =
    (ctx.accumulatedMetadata.officialLinks as Record<string, string | undefined> | undefined) ??
    {};
  const rawUrls = [links.merchStore, links.homepage].filter(
    (u): u is string => typeof u === 'string' && u.startsWith('http'),
  );

  const origins = new Set<string>();
  for (const raw of rawUrls) {
    try {
      const u = new URL(raw);
      if (SKIP_DOMAINS.some((d) => u.hostname.endsWith(d))) continue;
      origins.add(u.origin);

      // Also probe common Shopify merch subdomains (shop.<root> / store.<root>)
      const parts = u.hostname.replace(/^www\./, '').split('.');
      if (parts.length === 2) {
        const root = parts.join('.');
        origins.add(`https://shop.${root}`);
        origins.add(`https://store.${root}`);
      }
    } catch {
      // ignore invalid URLs
    }
  }
  return [...origins].slice(0, 4);
}

type ShopifyItemKind = 'discography' | 'clothing' | 'poster' | 'memorabilia';

function classifyShopifyProduct(p: ShopifyProduct): ShopifyItemKind {
  const tags = Array.isArray(p.tags) ? p.tags.join(' ') : p.tags ?? '';
  const text = `${p.title} ${p.product_type ?? ''} ${tags}`.toLowerCase();

  if (/\b(poster|lithograph|art print|screenprint|print|magazine|zine|photobook|photo book|book)\b/.test(text)) {
    return 'poster';
  }
  if (
    /\b(t-shirt|tee|shirt|hoodie|sweatshirt|crewneck|jacket|beanie|hat|cap|shorts|pants|jogger|socks|jersey|pullover|longsleeve|long sleeve|tank|flannel|apparel|clothing)\b/.test(
      text,
    )
  ) {
    return 'clothing';
  }
  if (/\b(vinyl|lp|2lp|3lp|cd|cassette|box set|boxset|7"|12"|album|record|disc)\b/.test(text)) {
    return 'discography';
  }
  return 'memorabilia';
}

function scoreShopifyProduct(p: ShopifyProduct): number {
  const text = `${p.title} ${p.product_type ?? ''}`.toLowerCase();
  let score = 50;
  if (/(vinyl|lp|2lp|cassette|box set|deluxe|limited|signed|numbered)/.test(text)) score += 28;
  if (/(hoodie|jacket|crewneck|flannel|beanie|hat|cap|tote|rug|blanket|skate|poster|print|zine|book)/.test(text)) {
    score += 20;
  }
  if (/(digital|mp3|download|gift card|mystery)/.test(text)) score -= 45;
  const price = Number(p.variants?.[0]?.price ?? 0);
  if (price >= 15 && price <= 250) score += 8;
  return score;
}

export async function harvestShopifyStore(ctx: HarvestContext): Promise<HarvesterResult> {
  const origins = getCandidateStoreOrigins(ctx);
  if (origins.length === 0) return { signals: [] };

  const trace = { subjectId: ctx.subject.id, subjectName: ctx.subject.name };
  const signals: RawSignalInput[] = [];
  const directListings: ResolvedListingInput[] = [];

  for (const origin of origins) {
    try {
      const res = await politeFetch(`${origin}/products.json?limit=36`, {
        provider: 'shopify',
        ...trace,
        timeoutMs: 6500,
        maxAttempts: 1,
      });

      if (!res.ok) continue;
      if (!res.bodyText.trim().startsWith('{')) continue;

      const json = JSON.parse(res.bodyText) as { products?: ShopifyProduct[] };
      const products = (json.products ?? [])
        .filter((p) => {
          const hasImage = Boolean(p.images?.[0]?.src);
          const notDigital = !/(digital download|mp3|gift card)/i.test(p.title);
          return Boolean(p.title && p.handle && hasImage && notDigital);
        })
        .sort((a, b) => scoreShopifyProduct(b) - scoreShopifyProduct(a));

      if (products.length === 0) continue;

      // Pick a balanced mix across Clothing, Posters/Magazines, Discography, and Memorabilia
      const caps: Record<ShopifyItemKind, number> = {
        discography: 4,
        clothing: 6,
        poster: 4,
        memorabilia: 2,
      };
      const counts: Record<ShopifyItemKind, number> = {
        discography: 0,
        clothing: 0,
        poster: 0,
        memorabilia: 0,
      };

      const selected: Array<{ product: ShopifyProduct; kind: ShopifyItemKind; available: boolean }> = [];
      for (const product of products) {
        const kind = classifyShopifyProduct(product);
        if (counts[kind] >= caps[kind]) continue;
        const available = !product.variants || product.variants.some((v) => v.available !== false);
        // For clothing/posters, prefer in-stock items; for discography we can show sold-out too
        if (!available && kind !== 'discography') continue;
        counts[kind] += 1;
        selected.push({ product, kind, available });
      }

      for (const { product, kind, available } of selected) {
        const priceNum = Number(product.variants?.[0]?.price ?? 0);
        const priceDisplay =
          Number.isFinite(priceNum) && priceNum > 0 ? `$${priceNum.toFixed(2)}` : null;
        const buyUrl = `${origin}/products/${product.handle}`;

        signals.push({
          source: 'shopify',
          signalType: 'official_product',
          externalKey: `shopify-${product.id}`,
          title: product.title,
          content: `${product.title} (${product.product_type || 'Official Merch'}) from ${ctx.subject.name}'s official store.`,
          sourceUrl: buyUrl,
          payload: { productId: product.id, priceDisplay, productType: product.product_type, kind },
          ttlDays: 3,
        });

        directListings.push({
          category: kind === 'clothing' ? 'apparel' : 'merch',
          resolver: 'shopify',
          externalKey: `shopify-${product.id}`,
          title: product.title,
          subtitle: product.product_type || (available ? 'Official Store' : 'Sold Out · Official'),
          whyItMatters: `Direct release from ${ctx.subject.name}'s official storefront.`,
          imageUrl: product.images?.[0]?.src ?? null,
          priceDisplay: available ? priceDisplay : 'Sold Out',
          currency: priceDisplay ? 'USD' : null,
          buyUrl,
          ctaLabel: available ? 'Shop Official' : 'Check Store',
          qualityScore: available ? 89 : 76,
          evidenceUrl: origin,
          metadata: {
            itemKind: kind,
            availability: available ? 'official' : 'sold_out',
            year: (product.published_at ?? product.created_at ?? '').slice(0, 4) || null,
            vendor: product.vendor,
            storeOrigin: origin,
            imageFit: 'contain',
          },
          ttlHours: 24,
        });
      }

      // Stop after first confirmed Shopify store with real products
      break;
    } catch {
      // Not Shopify or unreachable — move on cleanly
    }
  }

  return { signals, directListings };
}
