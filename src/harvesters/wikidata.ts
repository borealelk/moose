import { publicJson } from '../core/publicJson.js';
import type { HarvestContext, HarvesterResult } from '../core/types.js';

interface Claim {
  rank?: string;
  mainsnak?: { datavalue?: { value?: unknown } };
}
type Claims = Record<string, Claim[]>;

export function matchIdentity(claims: Claims, spotify: string) {
  function values(prop: string) {
    return [...new Set((claims[prop] ?? []).filter(c => c.rank !== 'deprecated')
      .map(c => c.mainsnak?.datavalue?.value).filter((v): v is string => typeof v === 'string'))];
  }
  if (!values('P1902').includes(spotify)) return;
  const only = (prop: string, pattern: RegExp) => {
    const ids = values(prop);
    return ids.length === 1 && pattern.test(ids[0]) ? ids[0] : undefined;
  };
  return {
    musicbrainzId: only('P434', /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i),
    discogsId: only('P1953', /^[1-9]\d*$/),
  };
}

export async function harvestWikidata(ctx: HarvestContext, request = publicJson): Promise<HarvesterResult> {
  const spotify = ctx.subject.context.spotifyArtistId;
  const empty = { signals: [] };
  if (typeof spotify !== 'string' || !/^[a-zA-Z0-9]{22}$/.test(spotify)) return empty;
  const options = { provider: 'wikidata' as const, subjectId: ctx.subject.id, subjectName: ctx.subject.name,
    deadline: Date.now() + 4500, timeoutMs: 3000 };
  const search = await request('https://www.wikidata.org/w/api.php?action=query&list=search&srnamespace=0&srprop=&format=json&srsearch=' +
    encodeURIComponent('haswbstatement:P1902=' + spotify), options, d => Array.isArray(d.query?.search));
  if (!search.ok) return empty;
  const hits = JSON.parse(search.bodyText).query.search;
  if (hits.length !== 1 || !/^Q[1-9]\d*$/.test(hits[0].title)) return empty;
  const wikidataId = hits[0].title;
  const sourceUrl = 'https://www.wikidata.org/wiki/' + wikidataId;
  const response = await request('https://www.wikidata.org/wiki/Special:EntityData/' + wikidataId + '.json',
    options, d => !!d.entities?.[wikidataId]?.claims);
  if (!response.ok) return empty;
  const entity = JSON.parse(response.bodyText).entities[wikidataId];
  const ids = matchIdentity(entity.claims, spotify);
  if (!ids) return empty;
  const identity = { wikidataId, ...ids, spotify, revision: entity.lastrevid };
  return { metadataPatch: { wikidataId, discogsId: ids.discogsId, wikidataIdentity: identity },
    signals: [{ source: 'wikidata', signalType: 'entity_profile', externalKey: wikidataId,
      title: ctx.subject.name, sourceUrl, content: '', payload: identity, ttlDays: 7 }] };
}
