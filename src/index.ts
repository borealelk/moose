import express, { type NextFunction, type Request, type Response } from 'express';
import { config, getProviderCapabilities } from './config.js';
import { ProviderCache } from './core/providerCache.js';
import { useProviderCache } from './core/publicJson.js';
import { pool, runMigrations } from './core/db.js';
import { useSharedBudgets } from './core/rateLimiter.js';
import { startMooseWorker } from './core/worker.js';
import { jobsRouter } from './routes/jobs.js';
import { subjectsRouter } from './routes/subjects.js';
import { tracesRouter } from './routes/traces.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'moose',
    signedCallbacks: Boolean(process.env.MOOSE_WEBHOOK_SECRET),
    studio: 'Boreal Elk',
    providers: getProviderCapabilities(),
  });
});

app.use('/v1', subjectsRouter);
app.use('/v1', jobsRouter);
app.use('/v1', tracesRouter);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[moose:api] Unhandled error:', err);
  res.status(500).json({ error: err instanceof Error ? err.message : 'Internal error' });
});

async function start(): Promise<void> {
  await runMigrations();
  console.log('[moose] PostgreSQL schema `moose` verified.');

  const cache = new ProviderCache(pool);
  useProviderCache(cache);
  app.get('/v1/cache', (_req, res) => res.json(cache.stats));
  useSharedBudgets();
  startMooseWorker();

  app.listen(config.port, config.host, () => {
    console.log(`[moose] Latent Discovery Engine listening on http://${config.host}:${config.port}`);
  });
}

void start();
