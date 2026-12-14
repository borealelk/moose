# Contributing to Moose

Moose is designed to be extended across *any* cultural niche—music, cinema, skateboarding, retro gaming, architecture, literature, or outdoor gear.

## 1. Add a New Blueprint (5 Minutes)

Create a file in `src/blueprints/<yourTopic>.ts` implementing `DiscoveryBlueprint`:

```ts
import type { DiscoveryBlueprint } from '../core/types.js';

export const filmDirectorBlueprint: DiscoveryBlueprint = {
  name: 'film-director',
  description: 'Finds cameras, lenses, props, books, and wardrobe referenced in films & interviews.',
  harvesters: ['wikipedia', 'reddit', 'youtube'],
  includeLiveShows: false,
  includeVinyl: false,
  redditSearchQueries: (subject) => [
    `"${subject.name}" (camera OR lens OR jacket OR watch OR prop OR book)`,
  ],
  youtubeSearchQueries: (subject) => [
    `${subject.name} criterion closet picks`,
    `${subject.name} camera lens gear`,
  ],
  extractionHint:
    'Extract specific cameras, watches, jackets, Criterion films, and reference books tied to this director.',
};
```

Register it in `src/blueprints/index.ts`, then test immediately with zero database setup:

```bash
npm run discover -- --dry-run --blueprint=film-director "Wes Anderson"
```

## 2. Add a Specialized Relevance Classifier

Implement `RelevanceClassifier` in `src/classifiers/` to score `(listing, lead)` pairs and filter out domain-specific noise (e.g., replicas, PDFs, generic commodity merch). Classifiers can be heuristic rules, local ONNX encoders, or fine-tuned LoRA models.

## 3. Respectful Crawling Rules

Every outbound HTTP request **must** go through `politeFetch` in `src/core/rateLimiter.ts` with an explicit provider bucket and meaningful `User-Agent`. Never bypass CAPTCHAs or hammer rate-limited APIs.
