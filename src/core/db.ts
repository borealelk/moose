import pg from 'pg';
import { config } from '../config.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
});

pool.on('error', (err) => {
  console.error('[moose:db] Unexpected pool error:', err);
});

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS moose;

CREATE TABLE IF NOT EXISTS moose.provider_budgets (
  provider TEXT PRIMARY KEY,
  state JSONB NOT NULL DEFAULT '{}',
  lease UUID,
  lease_until TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS moose.subjects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  blueprint TEXT NOT NULL DEFAULT 'generic',
  external_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  enriched_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  harvested_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_moose_subjects_blueprint_norm
  ON moose.subjects(blueprint, normalized_name);

CREATE TABLE IF NOT EXISTS moose.raw_signals (
  id BIGSERIAL PRIMARY KEY,
  subject_id UUID NOT NULL REFERENCES moose.subjects(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  signal_type TEXT NOT NULL,
  external_key TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_url TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  UNIQUE (subject_id, source, external_key)
);

CREATE INDEX IF NOT EXISTS idx_moose_raw_signals_subject ON moose.raw_signals(subject_id);

CREATE TABLE IF NOT EXISTS moose.object_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id UUID NOT NULL REFERENCES moose.subjects(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  lead_key TEXT NOT NULL,
  name TEXT NOT NULL,
  subtitle TEXT,
  why_it_matters TEXT NOT NULL,
  associated_person TEXT,
  search_query TEXT NOT NULL,
  preferred_resolver TEXT NOT NULL,
  evidence_source TEXT NOT NULL,
  evidence_url TEXT,
  confidence INTEGER NOT NULL DEFAULT 70,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (subject_id, lead_key)
);

CREATE INDEX IF NOT EXISTS idx_moose_object_leads_subject ON moose.object_leads(subject_id);

CREATE TABLE IF NOT EXISTS moose.resolved_listings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id UUID NOT NULL REFERENCES moose.subjects(id) ON DELETE CASCADE,
  lead_key TEXT,
  category TEXT NOT NULL,
  resolver TEXT NOT NULL,
  external_key TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT,
  why_it_matters TEXT NOT NULL,
  associated_person TEXT,
  image_url TEXT,
  price_display TEXT,
  currency TEXT,
  event_date TIMESTAMPTZ,
  venue_location TEXT,
  buy_url TEXT NOT NULL,
  cta_label TEXT NOT NULL DEFAULT 'View Item',
  quality_score NUMERIC(5, 2) NOT NULL DEFAULT 60,
  relevance_label TEXT NOT NULL DEFAULT 'unreviewed' CHECK (relevance_label IN ('unreviewed', 'approved', 'rejected')),
  evidence_url TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  UNIQUE (subject_id, resolver, external_key)
);

ALTER TABLE moose.resolved_listings
  ADD COLUMN IF NOT EXISTS relevance_label TEXT NOT NULL DEFAULT 'unreviewed';

CREATE INDEX IF NOT EXISTS idx_moose_listings_subject ON moose.resolved_listings(subject_id);

CREATE TABLE IF NOT EXISTS moose.crawl_jobs (
  id BIGSERIAL PRIMARY KEY,
  subject_id UUID NOT NULL UNIQUE REFERENCES moose.subjects(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  priority INTEGER NOT NULL DEFAULT 50,
  stage TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  signals_found INTEGER NOT NULL DEFAULT 0,
  leads_found INTEGER NOT NULL DEFAULT 0,
  listings_found INTEGER NOT NULL DEFAULT 0,
  webhook_url TEXT,
  last_error TEXT,
  locked_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE moose.crawl_jobs ADD COLUMN IF NOT EXISTS background BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS moose.provider_cache (
  provider TEXT NOT NULL, resource TEXT NOT NULL, value JSONB NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(provider, resource)
);
CREATE INDEX IF NOT EXISTS provider_cache_expiry ON moose.provider_cache(expires_at);
DELETE FROM moose.provider_cache WHERE expires_at <= now();
ALTER TABLE moose.crawl_jobs ADD COLUMN IF NOT EXISTS research_at TIMESTAMPTZ DEFAULT now();
ALTER TABLE moose.crawl_jobs ADD COLUMN IF NOT EXISTS catalog_retries JSONB NOT NULL DEFAULT '{}';
ALTER TABLE moose.crawl_jobs ADD COLUMN IF NOT EXISTS research_pass INTEGER NOT NULL DEFAULT 0;
ALTER TABLE moose.crawl_jobs ADD COLUMN IF NOT EXISTS generation UUID NOT NULL DEFAULT gen_random_uuid();
CREATE SEQUENCE IF NOT EXISTS moose.delivery_revision;

CREATE INDEX IF NOT EXISTS idx_moose_crawl_jobs_claim
  ON moose.crawl_jobs(status, next_run_at, priority DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS moose.http_traces (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  subject_id UUID REFERENCES moose.subjects(id) ON DELETE SET NULL,
  subject_name TEXT,
  method TEXT NOT NULL DEFAULT 'GET',
  url TEXT NOT NULL,
  in_flight BOOLEAN NOT NULL DEFAULT FALSE,
  status_code INTEGER,
  ok BOOLEAN NOT NULL DEFAULT FALSE,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  request_headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_preview TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_moose_http_traces_created ON moose.http_traces(created_at DESC);
`;

export async function runMigrations(): Promise<void> {
  await pool.query(SCHEMA_SQL);
  await pool.query(`
    UPDATE moose.http_traces
    SET in_flight = FALSE, error_message = COALESCE(error_message, 'Interrupted by restart')
    WHERE in_flight = TRUE
  `);
}
