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
Set `LLM_PROVIDER` in `.env` (`auto` detects whichever is configured):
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
