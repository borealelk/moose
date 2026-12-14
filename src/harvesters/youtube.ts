import { config } from '../config.js';
import { politeFetch } from '../core/rateLimiter.js';
import type {
  DiscoveryBlueprint,
  HarvestContext,
  HarvesterResult,
  RawSignalInput,
} from '../core/types.js';

interface YoutubeSearchItem {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    description?: string;
    channelTitle?: string;
    publishedAt?: string;
  };
}

export async function harvestYouTubeSignals(
  ctx: HarvestContext,
  blueprint: DiscoveryBlueprint,
): Promise<HarvesterResult> {
  const apiKey = config.providers.youtubeApiKey;
  if (!apiKey) return { signals: [] };

  const queries = blueprint.youtubeSearchQueries(ctx.subject, ctx.accumulatedMetadata).slice(0, 2);
  const trace = { subjectId: ctx.subject.id, subjectName: ctx.subject.name };
  const signals: RawSignalInput[] = [];
  const seenIds = new Set<string>();

  for (const query of queries) {
    try {
      const params = new URLSearchParams({
        part: 'snippet',
        type: 'video',
        maxResults: '4',
        q: query,
        key: apiKey,
      });

      const res = await politeFetch(
        `https://www.googleapis.com/youtube/v3/search?${params.toString()}`,
        { provider: 'youtube', ...trace, timeoutMs: 7500 },
      );
      if (!res.ok) continue;

      const json = JSON.parse(res.bodyText) as { items?: YoutubeSearchItem[] };
      for (const item of json.items ?? []) {
        const videoId = item.id?.videoId;
        const title = item.snippet?.title;
        if (!videoId || !title || seenIds.has(videoId)) continue;
        seenIds.add(videoId);

        signals.push({
          source: 'youtube',
          signalType: 'video_clue',
          externalKey: `yt-${videoId}`,
          title,
          content: `${title} (${item.snippet?.channelTitle ?? 'YouTube'}) — ${item.snippet?.description ?? ''}`,
          sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
          payload: {
            videoId,
            channel: item.snippet?.channelTitle,
            publishedAt: item.snippet?.publishedAt,
          },
          ttlDays: 45,
        });
      }
    } catch {
      // Non-fatal YouTube search error
    }
  }

  return { signals: signals.slice(0, 6) };
}
