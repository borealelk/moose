import { politeFetch } from '../core/rateLimiter.js';
import type {
  DiscoveryBlueprint,
  HarvestContext,
  HarvesterResult,
  RawSignalInput,
} from '../core/types.js';

interface RedditChild {
  data?: {
    id?: string;
    title?: string;
    selftext?: string;
    subreddit?: string;
    score?: number;
    num_comments?: number;
    permalink?: string;
  };
}

export async function harvestRedditSignals(
  ctx: HarvestContext,
  blueprint: DiscoveryBlueprint,
): Promise<HarvesterResult> {
  const queries = blueprint.redditSearchQueries(ctx.subject, ctx.accumulatedMetadata).slice(0, 2);
  if (queries.length === 0) return { signals: [] };

  const trace = { subjectId: ctx.subject.id, subjectName: ctx.subject.name };
  const signals: RawSignalInput[] = [];
  const seenIds = new Set<string>();

  for (const query of queries) {
    try {
      const url = `https://www.reddit.com/search.json?q=${encodeURIComponent(
        query,
      )}&sort=relevance&limit=6&t=all`;
      const res = await politeFetch(url, {
        provider: 'reddit',
        ...trace,
        timeoutMs: 7500,
        maxAttempts: 1,
      });

      if (!res.ok) continue;
      const json = JSON.parse(res.bodyText) as {
        data?: { children?: RedditChild[] };
      };

      for (const child of json.data?.children ?? []) {
        const post = child.data;
        if (!post?.id || !post.title || seenIds.has(post.id)) continue;
        if ((post.score ?? 0) < 3 && (post.num_comments ?? 0) < 2) continue;

        seenIds.add(post.id);
        const bodySnippet = (post.selftext ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
        signals.push({
          source: 'reddit',
          signalType: 'community_thread',
          externalKey: `reddit-${post.id}`,
          title: `[r/${post.subreddit ?? 'music'}] ${post.title}`,
          content: bodySnippet ? `${post.title} — ${bodySnippet}` : post.title,
          sourceUrl: post.permalink ? `https://www.reddit.com${post.permalink}` : null,
          payload: {
            subreddit: post.subreddit,
            score: post.score,
            comments: post.num_comments,
          },
          ttlDays: 30,
        });
      }
    } catch {
      // Reddit rate limit or transient failure — non-fatal
    }
  }

  return { signals: signals.slice(0, 8) };
}
