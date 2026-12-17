import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { reserveProvider, releaseProvider } from './providerBudget.js';
import { ProviderRate } from './providerRate.js';
import { config } from '../config.js';
import { pool } from './db.js';

export type MooseProvider =
  | 'coverart'
  | 'musicbrainz'
  | 'wikipedia'
  | 'wikidata'
  | 'reddit'
  | 'shopify'
  | 'genius'
  | 'youtube'
  | 'gemini'
  | 'openai'
  | 'ollama'
  | 'reverb'
  | 'discogs'
  | 'ticketmaster'
  | 'bookseller'
  | 'openlibrary'
  | 'webhook';

interface ProviderBucket {
  rate: ProviderRate;
  queued: number;
  tail: Promise<void>;
}

const DEFAULT_GAPS_MS: Record<MooseProvider, number> = {
  coverart: 250,
  musicbrainz: 1500,
  reddit: 2000,
  discogs: config.providers.discogsToken ? 1100 : 2500,
  wikipedia: 400,
  wikidata: 500,
  shopify: 600,
  reverb: 450,
  genius: 1000,
  youtube: 300,
  ticketmaster: 350,
  gemini: 400,
  openai: 350,
  ollama: 50,
  bookseller: 1000,
  openlibrary: 1000,
  webhook: 0,
};

// Isolated replays should not write to or evict production HTTP traces.
const skipTraces = new AsyncLocalStorage<boolean>();
export function withoutHttpTraces<T>(run: () => Promise<T>) {
  return skipTraces.run(true, run);
}

const requestScope = new AsyncLocalStorage<{ signal: AbortSignal; background: boolean }>();
export function withRequestScope<T>(signal: AbortSignal, background: boolean, fn: () => T) {
  return requestScope.run({ signal, background }, fn);
}
let distributed = false;
export function useSharedBudgets() { distributed = true; }

const buckets = new Map<MooseProvider, ProviderBucket>();
let traceCount = 0;

function getBucket(provider: MooseProvider): ProviderBucket {
  let bucket = buckets.get(provider);
  if (!bucket) {
    const name = 'MOOSE_RPM_' + provider.toUpperCase();
    const configured = process.env[name]?.trim();
    const rpm = configured ? Number(configured) : undefined;
    if (rpm != null && (!Number.isSafeInteger(rpm) || rpm < 1)) throw Error('Invalid ' + name);
    bucket = {
      rate: new ProviderRate(DEFAULT_GAPS_MS[provider], rpm, provider === 'musicbrainz'),
      queued: 0,
      tail: Promise.resolve(),
    };
    buckets.set(provider, bucket);
  }
  return bucket;
}

export function rateSnapshot(provider: MooseProvider, background = false) {
  const bucket = getBucket(provider);
  return { provider, queued: bucket.queued, ...bucket.rate.snapshot(Date.now(), background) };
}

export async function providerRates() {
  if (!distributed) return (Object.keys(DEFAULT_GAPS_MS) as MooseProvider[]).map(provider => ({
    ...rateSnapshot(provider), research: getBucket(provider).rate.snapshot(Date.now(), true),
  }));
  const { rows } = await pool.query(`SELECT provider, state, lease_until > now() AS busy FROM moose.provider_budgets`);
  const { rows: [demand] } = await pool.query(`SELECT count(*)::int AS active FROM
    (SELECT 1 FROM moose.crawl_jobs WHERE NOT background AND
      (status='processing' OR (status='pending' AND next_run_at<=now())) LIMIT 3) q`);
  return (Object.keys(DEFAULT_GAPS_MS) as MooseProvider[]).map(provider => {
    const bucket = getBucket(provider);
    const stored = rows.find(r => r.provider === provider);
    const rate = new ProviderRate(bucket.rate.gap, bucket.rate.capacity, provider === 'musicbrainz');
    rate.restore(stored?.state ?? bucket.rate.state());
    rate.setDemand(demand.active);
    return { provider, queued: bucket.queued, busy: !!stored?.busy, ...rate.snapshot(Date.now()),
      research: rate.snapshot(Date.now(), true) };
  });
}

export class RateDeferred extends Error {
  constructor(readonly until: number) { super('Provider capacity deferred'); }
}

function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const k of ['key', 'apikey', 'api_key', 'token', 'access_token']) {
      if (parsed.searchParams.has(k)) parsed.searchParams.set(k, '[REDACTED]');
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function sanitizeHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers) return {};
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    clean[k] =
      lower === 'authorization' || lower === 'x-api-key' || lower === 'cookie' || lower === 'x-moose-signature'
        ? '[REDACTED]'
        : v;
  }
  return clean;
}

function pickHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['content-type', 'retry-after', 'x-ratelimit-zone', 'x-ratelimit-limit', 'x-ratelimit-reset', 'x-ratelimit-remaining', 'x-discogs-ratelimit-remaining']) {
    const v = headers.get(k);
    if (v) out[k] = v;
  }
  return out;
}

async function startTrace(entry: {
  provider: MooseProvider;
  subjectId?: string | null;
  subjectName?: string | null;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
}): Promise<number | null> {
  try {
    if (skipTraces.getStore()) return null;
    const res = await pool.query(
      `
      INSERT INTO moose.http_traces (
        provider, subject_id, subject_name, method, url, in_flight, request_headers
      )
      VALUES ($1, $2, $3, $4, $5, TRUE, $6::jsonb)
      RETURNING id::int AS id
      `,
      [
        entry.provider,
        entry.subjectId ?? null,
        entry.subjectName ?? null,
        entry.method,
        sanitizeUrl(entry.url),
        JSON.stringify(entry.requestHeaders),
      ],
    );
    return (res.rows[0]?.id as number | undefined) ?? null;
  } catch {
    return null;
  }
}

function finishTraceAsync(
  id: number | null,
  update: {
    statusCode: number | null;
    ok: boolean;
    durationMs: number;
    responseHeaders: Record<string, string>;
    responsePreview: string | null;
    errorMessage: string | null;
  },
): void {
  if (!id) return;
  traceCount += 1;
  const trim = traceCount % 50 === 0;

  void (async () => {
    try {
      await pool.query(
        `
        UPDATE moose.http_traces
        SET
          in_flight = FALSE,
          status_code = $1,
          ok = $2,
          duration_ms = $3,
          response_headers = $4::jsonb,
          response_preview = $5,
          error_message = $6
        WHERE id = $7
        `,
        [
          update.statusCode,
          update.ok,
          update.durationMs,
          JSON.stringify(update.responseHeaders),
          update.responsePreview ? update.responsePreview.slice(0, 1800) : null,
          update.errorMessage ? update.errorMessage.slice(0, 500) : null,
          id,
        ],
      );
      if (trim) {
        await pool.query(`
          DELETE FROM moose.http_traces
          WHERE id NOT IN (SELECT id FROM moose.http_traces ORDER BY id DESC LIMIT 600)
        `);
      }
    } catch {
      // Never break callers on telemetry write errors
    }
  })();
}

export interface PoliteFetchOptions {
  provider: MooseProvider;
  subjectId?: string | null;
  subjectName?: string | null;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  deadline?: number;
  background?: boolean;
}

export interface PoliteFetchResult {
  finalUrl?: string;
  status: number;
  ok: boolean;
  headers: Headers;
  bodyText: string;
}

export async function politeFetch(
  url: string,
  options: PoliteFetchOptions,
): Promise<PoliteFetchResult> {
  const scope = requestScope.getStore();
  const parent = scope?.signal;
  parent?.throwIfAborted();
  const shared = distributed && options.provider !== 'webhook';
  const background = options.background ?? (scope?.background && options.provider !== 'webhook') ?? false;
  const bucket = getBucket(options.provider);
  if (background && bucket.queued > 0) {
    // Let already queued discovery calls through before adding research work.
    const state = bucket.rate.snapshot(Date.now(), true);
    throw new RateDeferred(Date.now() + Math.max(state.waitMs, state.spacingMs));
  }
  const method = options.method ?? 'GET';
  const maxAttempts = options.maxAttempts ?? (options.provider === 'musicbrainz' ? 3 : 2);
  const headers: Record<string, string> = {
    'User-Agent': config.userAgent,
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  const execute = async (): Promise<PoliteFetchResult> => {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let lease: string | null = null;
      const stopWaiting = Math.min(options.deadline ?? Infinity, Date.now() + 15000);
      for (;;) {
        parent?.throwIfAborted();
        if (Date.now() >= stopWaiting) throw new RateDeferred(Date.now() + 500);
        const gate = shared
          ? await reserveProvider(options.provider, bucket.rate, background, options.timeoutMs ?? 9000)
          : { waitMs: bucket.rate.snapshot(Date.now(), background).waitMs, lease: null };
        if (!gate.waitMs) { lease = gate.lease; break; }
        const next = Date.now() + gate.waitMs;
        if (next >= stopWaiting) throw new RateDeferred(next + Math.floor(Math.random() * 500));
        // A foreground arrival can interrupt background pacing without
        // shortening the provider's cooldown or making extra database calls.
        const resume = next + (shared ? Math.floor(Math.random() * 80) : 0);
        while (Date.now() < resume) {
          if (background && bucket.queued > 1) throw new RateDeferred(resume);
          await pause(Math.min(resume - Date.now(), background ? 200 : Infinity), undefined, { signal: parent });
        }
      }

      const traceId = await startTrace({
        provider: options.provider,
        subjectId: options.subjectId,
        subjectName: options.subjectName,
        method,
        url,
        requestHeaders: sanitizeHeaders(headers),
      });

      const started = Date.now();
      if (!shared) bucket.rate.start(started, background);
      try {
        parent?.throwIfAborted();
        const timeout = AbortSignal.timeout(Math.max(1, Math.min(options.timeoutMs ?? 9000,
          options.deadline ? options.deadline - Date.now() : Infinity)));
        const res = await fetch(url, {
          method,
          headers,
          body: options.body,
          signal: parent ? AbortSignal.any([parent, timeout]) : timeout,
        });
        const bodyText = await res.text();
        const durationMs = Date.now() - started;
        bucket.rate.finish(Date.now(), res.status, res.headers);

        finishTraceAsync(traceId, {
          statusCode: res.status,
          ok: res.ok,
          durationMs,
          responseHeaders: pickHeaders(res.headers),
          responsePreview: options.provider === 'discogs' ? null : bodyText,
          errorMessage: res.ok ? null : `HTTP ${res.status} ${res.statusText}`,
        });

        if ((res.status === 429 || res.status === 503) && attempt < maxAttempts - 1) {
          const { waitMs } = bucket.rate.snapshot(Date.now(), background);
          if (waitMs <= 15_000 && Date.now() + waitMs < (options.deadline ?? Infinity)) continue;
        }
        return { status: res.status, ok: res.ok, headers: res.headers, bodyText, finalUrl: res.url };
      } catch (err) {
        const durationMs = Date.now() - started;
        if (!parent?.aborted) bucket.rate.finish(Date.now(), 0, new Headers());
        lastError = err instanceof Error ? err : new Error(String(err));

        finishTraceAsync(traceId, {
          statusCode: null,
          ok: false,
          durationMs,
          responseHeaders: {},
          responsePreview: null,
          errorMessage: lastError.message,
        });

        parent?.throwIfAborted();
      } finally {
        if (lease) await releaseProvider(options.provider, bucket.rate, lease);
      }
      if (attempt < maxAttempts - 1) {
        const delay = Math.min(8000, 1000 * 2 ** attempt) * (1 + Math.random());
        if (options.deadline && Date.now() + delay >= options.deadline) throw lastError;
        await pause(delay, undefined, { signal: parent });
      }
    }

    throw lastError ?? new Error(`${options.provider} request failed`);
  };

  bucket.queued++;
  const resultPromise = bucket.tail.then(execute, execute).finally(() => { bucket.queued--; });
  bucket.tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  return resultPromise;
}
