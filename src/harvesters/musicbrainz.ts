import { publicJson } from '../core/publicJson.js';
import type { HarvestContext, HarvesterResult, RawSignalInput } from '../core/types.js';

const MB_BASE = 'https://musicbrainz.org/ws/2';

interface MbArtistDetail {
  id: string;
  name: string;
  type?: string;
  area?: { name?: string };
  'begin-area'?: { name?: string };
  'life-span'?: { begin?: string };
  genres?: Array<{ name: string; count: number }>;
  tags?: Array<{ name: string; count: number }>;
  relations?: Array<{
    type: string;
    direction?: string;
    'target-type'?: string;
    ended?: boolean;
    begin?: string | null;
    end?: string | null;
    attributes?: string[];
    artist?: { id: string; name: string };
    url?: { resource: string };
  }>;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export async function harvestMusicBrainz(ctx: HarvestContext): Promise<HarvesterResult> {
  const { subject } = ctx;
  const trace = { subjectId: subject.id, subjectName: subject.name };
  const spotifyArtistId =
    typeof subject.context.spotifyArtistId === 'string'
      ? subject.context.spotifyArtistId
      : null;

  const hint = ctx.accumulatedMetadata.wikidataIdentity as { spotify?: string; musicbrainzId?: string } | undefined;
  const candidate = spotifyArtistId && hint?.spotify === spotifyArtistId ? hint.musicbrainzId : undefined;
  let mbid: string | null = candidate ?? null;

  // 1. Exact URL relation lookup when Spotify Artist ID is known
  if (spotifyArtistId && !mbid) {
    const resource = `https://open.spotify.com/artist/${spotifyArtistId}`;
    const urlRes = await publicJson(
      `${MB_BASE}/url?resource=${encodeURIComponent(resource)}&inc=artist-rels&fmt=json`,
      { provider: 'musicbrainz', ...trace }, d => Array.isArray(d.relations),
      // A missing URL relation still permits name search. Only a confirmed
      // JSON response from this endpoint counts as an empty relation list.
      { days: 1, missing: data => (data as { error?: string } | null)?.error === 'Not Found'
        ? { relations: [] } : null },
    );
    if (urlRes.ok) {
      const json = JSON.parse(urlRes.bodyText) as {
        relations?: Array<{ 'target-type'?: string; artist?: { id: string } }>;
      };
      mbid =
        json.relations?.find((r) => r['target-type'] === 'artist' && r.artist?.id)?.artist?.id ??
        null;
    }
  }

  // 2. Fallback to artist search
  if (!mbid) {
    const escaped = subject.name.replace(/"/g, '\\"');
    const searchRes = await publicJson(
      `${MB_BASE}/artist?query=${encodeURIComponent(`artist:"${escaped}"`)}&fmt=json&limit=5`,
      { provider: 'musicbrainz', ...trace }, d => Array.isArray(d.artists),
    );
    if (searchRes.ok) {
      const json = JSON.parse(searchRes.bodyText) as {
        artists?: Array<{ id: string; name: string; score?: number; type?: string; disambiguation?: string }>;
      };
      const best = (json.artists ?? [])
        .map((c) => {
          let score = c.score ?? 0;
          if (norm(c.name) === norm(subject.name)) score += 30;
          if (c.type === 'Group' || c.type === 'Person') score += 8;
          if (c.disambiguation?.toLowerCase().includes('tribute')) score -= 50;
          return { c, score };
        })
        .sort((a, b) => b.score - a.score)[0];

      if (best && (best.c.score ?? 0) >= 80) {
        mbid = best.c.id;
      }
    }
  }

  if (!mbid) return { signals: [] };

  const detailRes = await publicJson(
    `${MB_BASE}/artist/${encodeURIComponent(mbid)}?inc=url-rels+artist-rels+genres+tags&fmt=json`,
    { provider: 'musicbrainz', ...trace }, d => d.id === mbid && !!d.name,
  );
  const detail = detailRes.ok ? JSON.parse(detailRes.bodyText) as MbArtistDetail : null;
  // A crosswalk is only a hint. Require MusicBrainz to confirm the external
  // identity before skipping URL resolution and name search.
  if (candidate && !detail?.relations?.some(r =>
    r.url?.resource === 'https://open.spotify.com/artist/' + spotifyArtistId)) {
    return harvestMusicBrainz({ ...ctx, accumulatedMetadata: { ...ctx.accumulatedMetadata, wikidataIdentity: undefined } });
  }
  if (!detail) return { signals: [] };

  // Deduplicate members across multi-tenure / multi-instrument relations
  const memberMap = new Map<
    string,
    { mbid: string; name: string; roles: string[]; isCurrent: boolean }
  >();

  for (const rel of detail.relations ?? []) {
    if (
      rel['target-type'] === 'artist' &&
      rel.type === 'member of band' &&
      rel.direction === 'backward' &&
      rel.artist?.id
    ) {
      const attrs = (rel.attributes ?? []).map((a) => a.toLowerCase());
      const existing = memberMap.get(rel.artist.id);
      if (existing) {
        existing.roles = Array.from(new Set([...existing.roles, ...attrs]));
        if (rel.ended !== true) existing.isCurrent = true;
      } else {
        memberMap.set(rel.artist.id, {
          mbid: rel.artist.id,
          name: rel.artist.name,
          roles: attrs,
          isCurrent: rel.ended !== true,
        });
      }
    }
  }

  const members = [...memberMap.values()].sort((a, b) =>
    a.isCurrent === b.isCurrent ? a.name.localeCompare(b.name) : a.isCurrent ? -1 : 1,
  );

  const officialLinks: Record<string, string> = {
    musicbrainz: `https://musicbrainz.org/artist/${mbid}`,
  };
  let wikidataId: string | null = null;
  let discogsId: string | null = null;

  for (const rel of detail.relations ?? []) {
    if (rel['target-type'] !== 'url' || !rel.url?.resource) continue;
    const url = rel.url.resource;
    const type = rel.type.toLowerCase();
    if (type === 'official homepage' && !officialLinks.homepage) officialLinks.homepage = url;
    else if ((type === 'purchase for mail-order' || type === 'merchandise') && !officialLinks.merchStore) {
      officialLinks.merchStore = url;
    } else if (type === 'bandcamp' && !officialLinks.bandcamp) officialLinks.bandcamp = url;
    else if (type === 'discogs' && !officialLinks.discogs) {
      officialLinks.discogs = url;
      const m = url.match(/discogs\.com\/artist\/(\d+)/i);
      if (m) discogsId = m[1];
    } else if (type === 'bandsintown' && !officialLinks.bandsintown) officialLinks.bandsintown = url;
    else if (type === 'songkick' && !officialLinks.songkick) officialLinks.songkick = url;
    else if (type === 'wikidata') {
      officialLinks.wikidata = url;
      const m = url.match(/\/(Q\d+)$/i);
      if (m) wikidataId = m[1];
    }
  }

  const genres = (detail.genres ?? [])
    .filter((g) => g.count > 0)
    .sort((a, b) => b.count - a.count)
    .map((g) => g.name.toLowerCase())
    .slice(0, 6);

  const originArea = [detail['begin-area']?.name, detail.area?.name]
    .filter((v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx)
    .join(', ');

  const signals: RawSignalInput[] = [
    {
      source: 'musicbrainz',
      signalType: 'entity_profile',
      externalKey: `mb-profile-${mbid}`,
      title: `${detail.name} — MusicBrainz Profile`,
      content: `${detail.name} (${detail.type ?? 'Artist'}${originArea ? `, ${originArea}` : ''}). Genres: ${genres.join(', ') || 'n/a'}.`,
      sourceUrl: officialLinks.musicbrainz,
      payload: { mbid, wikidataId, discogsId, genres, officialLinks },
      ttlDays: 60,
    },
  ];

  if (members.length > 0) {
    const memberSummary = members
      .slice(0, 12)
      .map((m) => `${m.name} (${m.roles.join(', ') || 'member'}${m.isCurrent ? '' : ', past'})`)
      .join('; ');

    signals.push({
      source: 'musicbrainz',
      signalType: 'member_roster',
      externalKey: `mb-members-${mbid}`,
      title: `${detail.name} — Band Members & Instruments`,
      content: memberSummary,
      sourceUrl: officialLinks.musicbrainz,
      payload: { members },
      ttlDays: 60,
    });
  }

  return {
    signals,
    metadataPatch: {
      musicbrainzId: mbid,
      wikidataId,
      discogsId,
      genres,
      originArea: originArea || null,
      formedYear: detail['life-span']?.begin?.slice(0, 4) ?? null,
      officialLinks,
      members,
    },
  };
}
