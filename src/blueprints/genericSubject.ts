import type { DiscoveryBlueprint } from '../core/types.js';

export const genericSubjectBlueprint: DiscoveryBlueprint = {
  name: 'generic',
  description:
    'Domain-agnostic blueprint for any cultural subject (film director, game, athlete, skate video, designer): harvests Wikipedia, Reddit, Shopify, and YouTube to extract iconic gear, apparel, books, cameras, watches, and collectibles.',
  harvesters: ['wikipedia', 'shopify', 'reddit', 'youtube'],
  includeLiveShows: false,
  includeVinyl: false,
  redditSearchQueries: (subject) => [
    `"${subject.name}" (jacket OR watch OR camera OR shoes OR sunglasses OR book OR gear)`,
    `"${subject.name}" ("what is" OR "where to buy" OR "ID on" OR poster OR collectible)`,
  ],
  youtubeSearchQueries: (subject) => [
    `${subject.name} essentials gear breakdown`,
    `${subject.name} items props style`,
  ],
  extractionHint:
    'Find specific, non-obvious physical items people obsess over in relation to this subject: signature tools, cameras, watches, jackets, sneakers, books, art prints, or iconic props. Never suggest generic branded mugs or logo tees.',
};
