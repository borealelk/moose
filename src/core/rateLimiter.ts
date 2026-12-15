import { config } from '../config.js';
import { pool } from './db.js';

export type MooseProvider =
  | 'musicbrainz'
  | 'wikipedia'
  | 'wikidata'
  | 'reddit'
  | 'shopify'
  | 'youtube'
  | 'gemini'
  | 'openai'
  | 'ollama'
  | 'reverb'
  | 'discogs'
  | 'ticketmaster'
  | 'openlibrary'
  | 'webhook';

interface ProviderBucket {
  minGapMs: number;
  lastFinishedAt: number;
  consecutiveThrottles: number;
  cooldownUntil: number;
  tail: Promise<void>;
}

const DEFAULT_GAPS_MS: Record<MooseProvider, number> = {
  musicbrainz: 1500,
  reddit: 2000,
  discogs: 1100,
  wikipedia: 400,
  wikidata: 500,
  shopify: 600,
  reverb: 450,
  youtube: 300,
  ticketmaster: 350,
  gemini: 400,
  openai: 350,
  ollama: 50,
  openlibrary: 500,
  webhook: 0,
};

const buckets = new Map<MooseProvider, ProviderBucket>();
let traceCount = 0;

function getBucket(provider: MooseProvider): ProviderBucket {
  let bucket = buckets.get(provider);
  if (!bucket) {
    bucket = {
      minGapMs: DEFAULT_GAPS_MS[provider] ?? 500,
      lastFinishedAt: 0,
      consecutiveThrottles: 0,
      cooldownUntil: 0,
      tail: Promise.resolve(),
    };
    buckets.set(provider, bucket);
  }
  return bucket;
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
  for (const k of ['content-type', 'retry-after', 'x-ratelimit-remaining', 'x-discogs-ratelimit-remaining']) {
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
}

export interface PoliteFetchResult {
  status: number;
  ok: boolean;
  headers: Headers;
  bodyText: string;
}

export async function politeFetch(
  url: string,
  options: PoliteFetchOptions,
): Promise<PoliteFetchResult> {
  const bucket = getBucket(options.provider);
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
      const now = Date.now();
      const waitMs = Math.max(
        0,
        bucket.cooldownUntil - now,
        bucket.minGapMs - (now - bucket.lastFinishedAt),
      );
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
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
      try {
        const res = await fetch(url, {
          method,
          headers,
          body: options.body,
          signal: AbortSignal.timeout(options.timeoutMs ?? 9000),
        });
        const bodyText = await res.text();
        const durationMs = Date.now() - started;
        bucket.lastFinishedAt = Date.now();

        finishTraceAsync(traceId, {
          statusCode: res.status,
          ok: res.ok,
          durationMs,
          responseHeaders: pickHeaders(res.headers),
          responsePreview: bodyText,
          errorMessage: res.ok ? null : `HTTP ${res.status} ${res.statusText}`,
        });

        if (res.status === 429 || res.status === 503) {
          bucket.consecutiveThrottles += 1;
          if (bucket.consecutiveThrottles >= 2) {
            bucket.cooldownUntil = Date.now() + 20_000;
          }
          if (attempt < maxAttempts - 1) {
            const retryAfter = Number(res.headers.get('Retry-After'));
            const headerMs =
              Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(15_000, (retryAfter + 1) * 1000)
                : 0;
            const backoffMs = Math.max(headerMs, 2500 * (attempt + 1));
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
            continue;
          }
        } else {
          bucket.consecutiveThrottles = 0;
        }

        return { status: res.status, ok: res.ok, headers: res.headers, bodyText };
      } catch (err) {
        const durationMs = Date.now() - started;
        bucket.lastFinishedAt = Date.now();
        lastError = err instanceof Error ? err : new Error(String(err));

        finishTraceAsync(traceId, {
          statusCode: null,
          ok: false,
          durationMs,
          responseHeaders: {},
          responsePreview: null,
          errorMessage: lastError.message,
        });

        if (attempt < maxAttempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
          continue;
        }
      }
    }

    throw lastError ?? new Error(`${options.provider} request failed`);
  };

  const resultPromise = bucket.tail.then(execute, execute);
  bucket.tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  return resultPromise;
}
