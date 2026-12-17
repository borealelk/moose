# Moose *(by Boreal Elk)*

An open-source, domain-agnostic **Latent Object Discovery Engine**.

Most crawlers scrape product catalogs. **Moose** hunts the *unlisted* things fans obsess over—a guitarist's baritone rig mentioned in a Rig Rundown, a jacket spotted in a 2001 music video, a book held up in an interview—and resolves them into real, buyable listings.

```text
Subject ("Deftones" | "Wes Anderson" | "THPS 2")
   │
   ▼  1. Signal Harvesters   (Wikipedia, Reddit, Shopify /products.json, MusicBrainz, YouTube)
   ▼  2. Latent Extractor    (Deterministic + Ollama / OpenAI-compatible / Gemini)
   ▼  3. Commerce Resolvers  (Reverb, Shopify, Discogs, Open Library, eBay/Etsy, Ticketmaster)
   ▼  4. Relevance Filters   (Pluggable noise-filtering classifiers + human feedback loop)
```

## 30-Second Zero-DB Tryout

```bash
npm install
npm run discover -- --dry-run --blueprint=music-artist "Deftones"
npm run discover -- --dry-run --blueprint=generic "Wes Anderson"
```

## Running the Full Service (Postgres Queue + Worker + HTTP API)

```bash
cp .env.example .env
npm run db:up
npm run dev
```

Moose listens on **`http://127.0.0.1:4100`** using an isolated `moose` PostgreSQL schema.

### Supported LLM Extractors
Moose uses deterministic rules by default. Missing, unrecognized and legacy
`auto` values select `none`, even with API keys in the environment. To opt in
to sending harvested evidence to a model, set `LLM_PROVIDER` explicitly:
* **`ollama`** — Local open-weights models (`OLLAMA_MODEL=qwen2.5:7b` or future `borealelk/moose-extract`)
* **`openai`** — OpenAI, OpenRouter, Groq, Together, or LM Studio (`OPENAI_BASE_URL` + `OPENAI_API_KEY`)
* **`gemini`** — Google Gemini (`GEMINI_API_KEY`)
* **`none`** — Pure deterministic extraction (zero LLM required)

### Training Your Own Extractor & Relevance Classifiers
Moose passively builds clean, non-Spotify open-signal datasets as you use it:
```bash
# Label listings via API: POST /v1/listings/:id/label { "label": "approved" | "rejected" }
# Export Unsloth/ChatML + Classifier JSONL datasets:
npm run dataset:export
```

## License
MIT — see [LICENSE](./LICENSE). Contributions welcome—see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Container image

GitHub Actions verifies pull requests and publishes images to GHCR on pushes
to main and manual runs. The upstream image is ghcr.io/borealelk/moose, tagged
with latest and the commit SHA. Forks publish under their own repository name.
Deployment and host credentials belong to the operator. Set DATABASE_URL to a
PostgreSQL instance reachable from the container. The API listens on port 4100.

## Optional webhook integration

Set MOOSE_WEBHOOK_SECRET to the same random 32-byte secret used by the receiver.
Moose signs the timestamp plus a period plus the raw JSON body using HMAC-SHA256.
The X-Moose-Timestamp header contains Unix milliseconds and X-Moose-Signature
contains the hex digest. The dispatchId query parameter is echoed in the signed body.
Failed callback delivery uses the crawl job retry schedule. Standalone installations
can omit the key for unsigned callbacks. Run `npm test` for signing tests.

### Music stories and editions

For music artists, the worker and dry run extract up to three sourced connections from matching English Wikipedia pages. The worker includes these in `metadata.connections`. Rules in `src/extractors/connections.ts` can attach a structured work and an optional song to a relationship. Test new patterns on unrelated names and ambiguous passages.

For books and comics, `src/resolvers/storyBooks.ts` checks up to eight Open Library results and the first 50 editions of the matched work. A surname alone must resolve to one band member. Comic subtitles must match an album from the crawl. Only ISBN-13 editions with valid checksums qualify. The resolver checks up to three retailer pages for a matching in-stock product. An edition without a verified offer carries its ISBN without a buy URL. Availability reflects the last crawl. A failed catalog lookup leaves the story readable.

### Blind story benchmark

Run these commands from the Moose checkout with the existing database configured.

1. `npm run benchmark:stories -- prepare` reads artist names and Wikipedia titles from Moose and excludes those identities locally. It samples five English Wikipedia categories by a fixed hash of page IDs. Ten artists per category enter each of two disjoint groups. The frozen manifest lives under ignored `data/story-benchmark-v4/`.
2. `npm run benchmark:stories -- baseline` runs the current Wikipedia page harvester and story resolver on the first 50. A retry resumes interrupted work with the same code and sample. Misses and errors stay in the denominator. The benchmark skips database trace writes and does not update catalogs.
3. Inspect `baseline/summary.json` and `baseline/review.json`. For each result, check whether the source supports the connection, whether it adds something beyond basic artist facts, and whether any linked product is the intended edition. Leave unknown judgments null. A search is never a verified offer. Manually inspect misses to understand coverage.
4. Keep the reserve unread while developing on the baseline. Run `npm run benchmark:stories -- reserve` only after freezing the next version. Once inspected, that cohort is development data too.

Rounds 1 through 3 are complete. Round 4 uses Japanese alternative rock groups because 60 of the original 67 Japanese heavy metal pages have already been sampled. For another round append the same new positive integer to each command, e.g. `npm run benchmark:stories -- prepare 5`. Published page IDs in `benchmarks/stories-*.json` and all locally frozen cohorts are excluded before sampling. Completed runs return their saved summary.

This tests extraction from known article titles. It bypasses artist search and does not supply member or album metadata, so comic resolution requiring discography evidence is outside its scope. Category selection favors groups with English Wikipedia coverage. Results do not measure all music discovery or predict listener surprise.

### Evidence and relationship review

The Wikipedia harvester reads the article prose in one parse request in addition to the summary request. It keeps up to ten sections and twelve selected paragraphs per section. Article links, italic titles and quoted names retain character offsets. Reference lists, tables and markup are excluded. The source is English Wikipedia. A paragraph with a reference marker has not necessarily been independently verified.

Music artist signals store candidate relationships under `raw_signals.payload.relationships`. Each has typed `from` and `to` entities, a directional predicate and an evidence record with the revision, article section, paragraph index, UTF-16 offsets, excerpt and paragraph reference markers and, when available, their bibliography URLs. Offsets refer to the saved decoded paragraph. The source page supplies context and does not by itself establish ownership. The story feed combines these candidates with existing deterministic templates and caps results at three per artist. Raw excerpts stay in Moose.

Use `npm run relationships:review` for a local JSONL export of current catalog candidates. Run `npm run relationships:review -- 2 baseline` or `npm run relationships:review -- 2 reserve` to audit a completed benchmark separately. Exports go to new files in `data/reviews/`. Review the precise entity, direction, attribution and source support before assessing relevance or novelty. Labels start as null. These files are independent of the training dataset exports.

For a paired comparison, use `npm run relationships:replay -- 3` with a completed local round. This recomputes relationships from the saved text and mentions, bypassing cached predictions and skipping product requests. It writes a comparison under a separate replay directory. Review both extractors on the same passages and keep results obtained after inspecting the sample separate. [Round 3](benchmarks/round-3.md) documents the first paired evaluation.

### Related subjects

Send a single `music-artist` job with the artist name and any available artist identifiers. The blueprint owns expansion. The host supplies no track list. The worker and dry run both use the blueprint's optional `expand` hook. The reusable breadth-first traversal deduplicates by identity and bounds depth and node count.

For a known MusicBrainz artist, song verification runs in bulk. Each research turn reads at most one MusicBrainz catalog page. Official releases supply recording credits first. Discogs and article titles that are still unmatched wait for later release pages while other sources continue. If titles remain after the final release page, Moose browses up to 100 artist recordings at a time with recording relationships. It advances by the actual returned row count. Separate PostgreSQL `recording_page` signals keep the index available to late tracklists for 14 days. A missing page must be recovered before the worker can conclude that a title was absent.

Song evidence records MusicBrainz matches as `release` or `recording` with the recording ID. A completed search with no eligible match is labeled `no-match` and supplies no claims. Individual searches remain available to standalone queries and for artists with no resolved identity once profile retries are exhausted.

Moose browses up to 20 official MusicBrainz releases at a time, including studio albums, EPs and singles. It checks primary artist credits, scans sample relationships and rotates through roster members for equipment evidence. It also collects song titles from the artist article. Repeated editions share a lookup by normalized song title within the artist. The worker reuses completed checks for 14 days. Paths and unfinished work stay in Moose. Up to three curated stories travel in an artist callback.

For an isolated diagnostic, run `npm run discover:song -- "Artist" "Song title"`. The preview contacts external sources without queuing a job.

Moose checks English Wikipedia song pages and MusicBrainz recording credits. Set `GENIUS_ACCESS_TOKEN` on Moose to include Genius annotations. Annotations produce review leads only. Moose keeps the extracted relationship and link, skips HTTP traces for this pass and discards the annotation body and lyric fragments.

A public song story requires a matching article or recording relationship. A single source can qualify. Corroboration requires a second non-community source matching the relation, target and applicable author. Community interpretations never count toward corroboration. See `song_evidence` for matches, leads and unavailable providers. The 16-second request budget applies to each pass. Unfinished work carries over to a later pass.

### Incremental artist delivery

Add `updates=incremental` to the callback URL to opt into signed updates. Other callback URLs continue to receive one `subject.discovered` snapshot. The API worker also schedules background research for artists with no webhook. The standalone CLI runs a single pass.

- `subject.preview` carries early profile fields, releases or shows. Apply it as a patch.
- `subject.discovered` carries the reconciled initial catalog. A missing provider may be unavailable.
- `subject.enriched` carries later findings. Upsert listings by resolver and external key. A supplied connections array replaces the curated selection.

Check the dispatch ID and monotonic revision before applying an incremental update. The foreground worker can pick up another subject while a separate worker processes background passes. The same database job holds the phase, generation and retry state. Each source draws song lookups independently while its request budget and the pass deadline permit. The next pass is scheduled from provider availability and pending retry times. Pending titles, catalog position and retry times live in the PostgreSQL `catalog_page` signal. The worker saves the checkpoint after song evidence. Eligible background turns are ordered by due time adjusted for priority. It continues through the final batch even after catalog pagination ends. An empty successful lookup counts as checked. Bulk sample credits alone leave the deeper lookup pending.

Failed providers retry separately with exponential backoff from one minute to six hours. Other songs and pages can proceed during that wait. Server workers using the same PostgreSQL database share provider limits. A permanently unavailable provider can leave retries outstanding. Coverage depends on the artist identity and the titles available from the sources.

Run `npm run test:progressive` with `TEST_DATABASE_URL` pointing to an isolated, empty `moose_test` database. The test mocks external services and exercises both job phases.

### Following relationships

A blueprint can register a `relationships` plan for incremental discovery. Its `seeds` function maps evidence to directed links with a source, relation and stable target. The blueprint specifies its depth, which nodes can expand and how to fetch their outgoing links. Optional `project` maps paths to metadata. For example, a museum blueprint can follow an artifact to a maker, then to a workshop. The core walker identifies nodes by kind and ID, preserves distinct paths to shared nodes, skips cycles and advances one destination per background turn. Each failed node has its own retry time. PostgreSQL saves the graph in a `relationship_graph` signal and the next due time in the existing crawl job.

The music blueprint follows directed sample and remix credits for up to three links including the final edition. It retains performer credits and selects a dated official physical album when the recording, artist and linked track agree. It selects one candidate from the editions returned, which may be a reissue. A recording title alone cannot start the lookup. Redstart builds a marketplace search from the edition facts and links the release for inspection. These links do not establish current stock.

### Parallel music discovery

Moose accepts a single artist and builds its own catalog. When the subject supplies a Spotify artist ID, Wikidata search must return one item and its non-deprecated P1902 claim must match exactly. A unique P434 value can save a MusicBrainz lookup. Moose verifies the Spotify relationship on the MusicBrainz artist before accepting this shortcut. Conflicts fall back to normal resolution. Wikipedia can publish while the lookup runs.

Set `DISCOGS_TOKEN` on the Moose server to enable background Discogs research. A verified Wikidata P1953 claim or MusicBrainz link can start it. One step reads a page of main artist releases or one release's credits and tracklist. Master records point to a representative release. Only tracks credited to the artist, or inheriting sole release credit, enter research. Song checks are shared across providers by subject and normalized title. The artist link alone does not prove a song claim. This integration uses titles to guide independent research and does not publish Discogs artwork, marketplace data or tracklists as verified listings.

The server has two foreground workers and separate consumers for catalog retries, artwork, Discogs and song research. The consumers share provider rate limits. Each subject has one database lease at a time to preserve ordering of updates. The `research_at` timestamp schedules song research independently of provider checkpoints in `catalog_retries`. Artwork enriches the original listing by resolver and external key. Missing credentials disable the Discogs consumer's requests. The standalone command retains its single-pass behavior.

This application uses Discogs’ API but is not affiliated with, sponsored or endorsed by Discogs. ‘Discogs’ is a trademark of Zink Media, LLC. See the [Discogs API terms](https://support.discogs.com/hc/en-us/articles/360009334593-API-Terms-of-Use).

### Shared provider catalog

The API server enables a PostgreSQL cache in `moose.provider_cache`. It fills on demand and survives subject refreshes and restarts. The standalone CLI leaves it disabled. Use `GET /v1/cache` for process totals of hits, misses, concurrent joins, successful writes and storage errors. A cache hit uses no network quota.

Use `ProviderCache.get(provider, resource, ttlMs, load, valid)` for a public JSON value. Include the schema version, identity, projection, locale and pagination in the resource key when applicable. Callers sharing a key must agree on the value schema. The cache hashes keys and stores the JSON value, provider and timestamps. Supply public data only. Avoid secrets, personalized content and raw authenticated responses. The Discogs adapter projects public release facts before caching them for six hours. Concurrent callers in one process share a load. Failed loads and invalid values are never saved. Expired entries are ignored, replaced on demand and cleaned up at startup.

The `publicJson` adapter applies a seven-day default to opt-in MusicBrainz lookups and pages, Wikidata entities, Wikipedia search and summaries. MusicBrainz external URL relations refresh daily. A confirmed missing relation on that endpoint is an empty match and allows cached name search to proceed. Provider-specific validation belongs at each call site. Other platforms can use the same storage with independent lifetimes and loaders.

Incremental jobs keep unfinished profile, article, album, store and event stages in `crawl_jobs.catalog_retries`. When a stage raises an error, its next attempt respects the provider cooldown and uses exponential backoff from five seconds to one hour. A recovered profile can unlock album, store and canonical article requests. Successful independent results remain visible. A forced generation clears retry state and reuses unexpired public resources.

### Provider rates

Use `GET /v1/rates` on Moose for a live view of each provider. The response contains no song text, credentials or request URLs. `requestsLastMinute` counts network attempts that started in the past 60 seconds, including retries and untraced requests. `queued` includes in-flight work. `remaining` is the smaller of the local and reported budgets after reserves. `waitMs` includes pacing, cooldowns and window resets. `latencyMs` is a moving average. `resetAt` and `cooldownUntil` are Unix milliseconds. The nested `research` view applies the background allowance.

The default local ceilings come from Moose's minimum request gaps. They are operating choices, not verified external quotas. Lower any ceiling with a positive integer `MOOSE_RPM_<PROVIDER>` environment setting, for example `MOOSE_RPM_WIKIPEDIA=60`. Restart Moose after changing it. The server adjusts background capacity to foreground demand. With zero ready or processing foreground jobs, research may use 100% of the budget. With one or two it gets 40%, and with three or more it gets 5%, rounded down with a minimum of one request per minute. All requests count toward the overall ceiling.

Moose reads numeric remaining, limit and reset headers when available and reserves 10% of a client quota where possible. Global quota headers and unscoped MusicBrainz X-RateLimit values describe shared capacity and do not reduce local slots. It slows down after HTTP 429 or 503, honors Retry-After dates and seconds, and gradually recovers after successful calls. Long waits defer work instead of sleeping inside the request queue. A song lookup can resume from its matched page, recording or annotation identifier.

Server replicas share counters, cooldowns and an expiring request lease per provider in moose.provider_budgets. Three consecutive network failures, timeouts or server errors open a circuit for 30 seconds. Continued failures extend the pause up to five minutes. One request can probe recovery after the pause. The queued count is local. Standalone CLI runs, redirect hops and other applications sharing an API key or IP are outside this budget.

### Replay music article extraction

Capture the current unexpired music evidence before changing extraction rules. Use a new path under the ignored data directory for each comparison. Capture reads the local database and refuses to overwrite an existing file.

```sh
npm run culture:replay -- data/culture-before.json --capture
npm run culture:replay -- data/culture-before.json
```

The second command runs offline. The diff tracks the source entity, target kind, target title, evidence URL and relationship. Counts describe candidate paths. Verify the supporting passages and catalog results separately before interpreting a gain as useful. Keep artists used for tuning separate from evaluation artists.

### Member discovery and blind article benchmarks

Member visits use a durable cursor independent of release enumeration. An infobox link or catalog roster supplies a candidate. The biography must match the name and link to the artist in its introduction. The music blueprint handles individual credits and side projects. Film scores require a matching film page before projection. Artist prose is ranked, then processed in whole paragraphs over successive turns. The text budget controls work per turn and never limits the total number of sections.

To compare a future change, compile the current version and keep that build in a separate local directory under data before changing the code. Choose an unused round number N. Optionally put extra exclusions or five category names in data/story-benchmark-vN/exclusions.json or categories.json as JSON arrays. The prepare command excludes previous benchmark IDs, frozen splits and catalog subjects.

```sh
npm run benchmark:stories -- prepare N
npm run benchmark:pages -- N
npm run benchmark:pages -- N members
npm run benchmark:culture -- N data/prior-build
```

After developing on the first sample, lock the rules. Repeat the last three commands with --reserve appended to each. Use the same prior build for both samples. The comparison saves candidate routes and source stories separately. Review them for duplication, attribution and source support before counting final stories. The saved pages and offline comparison stay outside the application catalog. Round 5 results are in benchmarks/stories-5.json.

### Queue priority

Hosts assign priority from 1 to 100. Foreground workers choose the highest eligible priority first. Background workers have separate capacity. They subtract one minute times priority divided by 100 from each eligible turn's due time for ordering only. Actual retry deadlines remain in force. An older turn can therefore overtake newer high-priority work.

To raise the priority of an active dispatch without starting a new generation, POST to `/v1/subjects/prioritize` with up to 50 entries in `jobs`, each specifying the original `externalKey`, exact `webhookUrl` and integer `priority`. The response reports the number promoted. Mismatched dispatches, lower priorities and terminal jobs are ignored. Only use unique callback URLs per dispatch. Relationship traversal remains part of the parent job and does not enqueue new foreground subjects.
