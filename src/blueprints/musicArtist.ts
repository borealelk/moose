import { musicRelationships } from './musicRelationships.js';
import { expandArtist } from '../harvesters/artistGraph.js';
import type { DiscoveryBlueprint } from '../core/types.js';

export const musicArtistBlueprint: DiscoveryBlueprint = {
  name: 'music-artist',
  description:
    'Discovers band-member instruments/rigs, music-video outfits & props, referenced books, collector vinyl, official Shopify merch drops, and live tour dates.',
  harvesters: ['musicbrainz', 'wikipedia', 'shopify', 'youtube'],
  expand: expandArtist,
  relationships: musicRelationships,
  includeLiveShows: true,
  includeVinyl: true,
  redditSearchQueries: (subject) => [
    `"${subject.name}" (guitar OR pedal OR amp OR rig OR tone)`,
    `"${subject.name}" (jacket OR sunglasses OR poster OR vinyl OR pressing OR "music video")`,
  ],
  youtubeSearchQueries: (subject) => [
    `${subject.name} rig rundown guitar gear`,
    `${subject.name} what's in my bag amoeba`,
  ],
  extractionHint:
    'Prioritize exact band-member guitars/amps/pedals/synths (preferredResolver="reverb"), iconic outfits/props seen in famous music videos or album eras (preferredResolver="marketplace"), and books/films referenced in lyrics or interviews (preferredResolver="books"). Avoid generic logo t-shirts.',
};
