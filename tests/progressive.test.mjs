import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

test('catalog is delivered before durable background work, which resumes from its cursor', async t => {
  assert.equal(new URL(process.env.TEST_DATABASE_URL).pathname, '/moose_test');
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.MOOSE_WEBHOOK_SECRET = 'fixture';
  process.env.DISCOGS_TOKEN = 'discogs-fixture';
  const { pool, runMigrations } = await import('../src/core/db.ts');
  const { enqueueSubjectDiscovery, promoteDiscoveries } = await import('../src/core/queue.ts');
  const { processNextMooseJob } = await import('../src/core/worker.ts');
  const key = randomUUID();
  t.after(async () => {
    await pool.query('DELETE FROM moose.subjects WHERE external_key IN ($1,$2)', [key,key + '-museum']);
    await pool.query('DELETE FROM moose.provider_cache WHERE provider=$1', [key]);
    await pool.end();
  });
  await runMigrations();
  await runMigrations();
  const { reserveProvider, releaseProvider } = await import('../src/core/providerBudget.ts');
  const { ProviderRate } = await import('../src/core/providerRate.ts');
  const firstRate = new ProviderRate(1000), otherRate = new ProviderRate(1000);
  try {
    const first = await reserveProvider(key,firstRate,false,5000);
    assert.ok(first.lease);
    assert.equal((await reserveProvider(key,otherRate,false,5000)).lease,null);
    firstRate.finish(Date.now(),429,new Headers({'Retry-After':'120'}));
    await releaseProvider(key,firstRate,first.lease);
    const deferred = await reserveProvider(key,otherRate,true,5000);
    assert.equal(deferred.lease,null);
    assert.ok(deferred.waitMs>110000);
    assert.equal(otherRate.snapshot(Date.now()).requestsLastMinute,1);
  } finally { await pool.query('DELETE FROM moose.provider_budgets WHERE provider=$1',[key]); }
  const { useSharedBudgets } = await import('../src/core/rateLimiter.ts');
  useSharedBudgets();
  const { ProviderCache } = await import('../src/core/providerCache.ts');
  const { useProviderCache } = await import('../src/core/publicJson.ts');
  const cache = new ProviderCache(pool);
  // Isolate this fixture from other tests sharing the test database.
  useProviderCache({ get: (provider, resource, ...args) => cache.get(key, provider + resource, ...args) });
  const valid = value => value?.id === key;
  await cache.get(key, key, 10000, async () => ({ id: key }), valid);
  const restarted = new ProviderCache(pool);
  assert.deepEqual(await restarted.get(key, key, 10000, async () => assert.fail(), valid), { id: key });
  await pool.query("UPDATE moose.provider_cache SET expires_at=now() WHERE provider=$1", [key]);
  await restarted.get(key, key, 10000, async () => ({ id: key }), valid);
  assert.equal(restarted.stats.writes, 1);
  const deliveries = [];
  const name = 'Night Ferry', id = randomUUID();
  const credit = [{ artist: { name, id } }];
  const recording = { id: randomUUID(), title: 'Hidden', 'artist-credit': credit, relations: [
    { type: 'samples material', direction: 'forward', recording: { id: randomUUID(), title: 'Rain' } },
  ] };
  const release = { 'artist-credit': credit, 'release-group': { title: 'Night', id: randomUUID(), 'primary-type': 'Album' },
    media: [{ tracks: [{ recording }, ...['One','Two','Three','Four','Five','Six'].map(title =>
      ({ recording: { ...recording, id: randomUUID(), title, relations: [] } }))] }] };
  const pages = [];
  let outage = true, failAlbums = false, urlChecks = 0, failCover = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url);
    if (failCover && u.hostname === 'coverartarchive.org') {
      failCover = false;
      return new Response('', { status: 500 });
    }
    if (u.hostname === 'api.discogs.com') {
      assert.equal(options.headers.Authorization, 'Discogs token=discogs-fixture');
      if (u.pathname === '/artists/72/releases') return Response.json({
        pagination: { page: 1, pages: 1 }, releases: [{ role: 'Main', type: 'master', main_release: 83 }],
      });
      if (u.pathname === '/releases/83') return Response.json({
        id: 83, title: 'Early', artists: [{ id: 72 }], tracklist: [{ title: 'Aurora', type_: 'track' }],
      });
      throw Error('Unexpected Discogs URL');
    }
    if (u.hostname === 'host.test') {
      assert.ok(options.headers['X-Moose-Signature']);
      deliveries.push(JSON.parse(options.body));
    }
    if (u.pathname === '/ws/2/recording/' + recording.relations[0].recording.id) {
      const performer = [{ artist: { name: 'Dawn', id: randomUUID() } }];
      return Response.json({ ...recording.relations[0].recording, 'artist-credit': performer, relations: [],
        releases: [{ id: randomUUID(), title: 'Early Light', 'artist-credit': performer,
          status: 'Official', date: '1979', 'release-group': { 'primary-type': 'Album' },
          media: [{ format: 'Vinyl', tracks: [{ title: 'Rain', 'artist-credit': performer }] }] }] });
    }
    if (u.pathname === '/ws/2/url') {
      urlChecks++;
      return Response.json({ error: 'Not Found' }, { status: 404 });
    }
    if (u.pathname === '/ws/2/artist') return Response.json({ artists: [{ id, name, score: 100 }] });
    if (u.pathname === '/ws/2/artist/' + id) return Response.json({ id, name });
    if (failAlbums && u.pathname === '/ws/2/release-group') {
      failAlbums = false;
      return new Response('busy', { status: 503, headers: { 'X-RateLimit-Zone': 'global' } });
    }
    if (u.pathname === '/ws/2/release-group') return Response.json({ 'release-groups': [
      { ...release['release-group'], 'first-release-date': '2007-03-04' },
    ] });
    if (u.pathname === '/ws/2/release') {
      const offset = Number(u.searchParams.get('offset'));
      pages.push(offset);
      assert.equal(u.searchParams.get('type'), 'album|ep|single');
      return Response.json({ releases: [release], 'release-count': 2, 'release-offset': offset });
    }
    if (outage && u.searchParams.get('titles')?.startsWith('One (')) {
      outage = false;
      return new Response('offline', { status: 503 });
    }
    if (u.pathname === '/ws/2/recording' && u.searchParams.has('artist')) {
      return Response.json({ 'recording-count': 2, 'recording-offset': 0,
        recordings: ['Aurora', 'Twilight'].map(title => ({ id: randomUUID(), title, 'artist-credit': credit, relations: [] })) });
    }
    if (u.pathname.startsWith('/ws/2/recording')) throw Error('Unexpected per-song call');
    if (String(url).includes('list=search')) return Response.json({ query: { search: [] } });
    return Response.json({});
  });
  const { subject } = await enqueueSubjectDiscovery({ name, context: { spotifyArtistId: 'fixture' }, externalKey: key, blueprint: 'music-artist',
    webhookUrl: 'https://host.test/hook?updates=incremental&dispatchId=' + randomUUID() });
  const job = async () => (await pool.query('SELECT * FROM moose.crawl_jobs WHERE subject_id=$1', [subject.id])).rows[0];
  await processNextMooseJob();
  assert.equal((await job()).stage, 'research_queued', (await job()).last_error);
  assert.equal(deliveries.at(-1).event, 'subject.discovered');
  assert.equal(deliveries[0].event, 'subject.preview');
  const album = deliveries.find(d => d.event === 'subject.preview' && d.listings.length)?.listings[0];
  assert.equal(album.metadata.year, '2007');
  assert.equal(album.imageUrl, null);
  assert.ok(deliveries.at(-1).listings.some(item => item.externalKey === album.externalKey));
  const { harvestMusicBrainz } = await import('../src/harvesters/musicbrainz.ts');
  const replay = await harvestMusicBrainz({ subject, accumulatedMetadata: {}, existingSignals: [] });
  assert.equal(replay.metadataPatch.musicbrainzId, id);
  assert.equal(urlChecks, 1);
  assert.ok((await job()).catalog_retries.artwork);
  await pool.query('UPDATE moose.crawl_jobs SET next_run_at=now() WHERE subject_id=$1', [subject.id]);
  assert.ok(await processNextMooseJob(true, 'artwork'));
  assert.equal((await job()).research_pass, 0);
  assert.deepEqual((await job()).catalog_retries, {});
  const checkpoint = async () => (await pool.query(
    "SELECT payload FROM moose.raw_signals WHERE subject_id=$1 AND signal_type='catalog_page'", [subject.id])).rows[0].payload;
  for (const pass of [1,2,3,4]) {
    if (pass === 2) {
      const state = await checkpoint();
      for (const task of state.pending) if (task.title !== 'One') task.readyAt = 0;
      await pool.query("UPDATE moose.raw_signals SET payload=$2 WHERE subject_id=$1 AND signal_type='catalog_page'",
        [subject.id, JSON.stringify(state)]);
    }
    if (pass === 4) {
      const state = await checkpoint();
      assert.deepEqual(state.pending.map(t => t.title), ['One']);
      assert.ok(state.delaySeconds > 15);
      state.pending[0].readyAt = 0;
      state.pending[0].retry.ready.wikipedia = 0;
      await pool.query("UPDATE moose.raw_signals SET payload=$2 WHERE subject_id=$1 AND signal_type='catalog_page'",
        [subject.id, JSON.stringify(state)]);
    }
    await pool.query('UPDATE moose.crawl_jobs SET next_run_at=NOW() WHERE subject_id=$1', [subject.id]);
    if (pass === 2) {
      // A new process has only the PostgreSQL checkpoint to resume from.
      await promisify(execFile)(process.execPath, ['--import', 'tsx', 'tests/resume-worker.mjs'], {
        env: { ...process.env, TEST_RELEASE: JSON.stringify(release) },
      });
      assert.equal((await checkpoint()).nextOffset, null);
    } else {
      await processNextMooseJob(true);
    }
    if (pass === 1) {
      assert.ok((await job()).catalog_retries.relationships);
      await pool.query('UPDATE moose.crawl_jobs SET next_run_at=now() WHERE subject_id=$1', [subject.id]);
      assert.ok(await processNextMooseJob(true, 'relationships'));
      assert.equal((await job()).research_pass, 1);
      assert.equal(deliveries.at(-1).metadata.connections[0].record.album, 'Early Light');
    }
    assert.equal((await checkpoint()).pending.length, [6,1,1,0][pass - 1]);
    assert.equal((await job()).stage, pass === 4 ? 'done' : 'research_queued', (await job()).last_error);
    assert.equal(deliveries.at(-1).event, 'subject.enriched');
    assert.equal(deliveries.at(-1).metadata.connections[0].song, 'Hidden');
  }
  // The child advanced the second release page while Wikipedia work was pending.
  assert.equal((await checkpoint()).nextOffset, null);
  assert.deepEqual(pages, [0]);
  const checked = await pool.query("SELECT title FROM moose.raw_signals WHERE subject_id=$1 AND signal_type='song_evidence' AND payload->'unavailable' = '[]'::jsonb", [subject.id]);
  assert.equal(checked.rowCount, 7);
  assert.equal(deliveries.filter(d => d.event === 'subject.enriched').length, 2);
  // Refresh with a transient failure after a successful identity lookup.
  await pool.query('DELETE FROM moose.provider_cache WHERE provider=$1', [key]);
  failAlbums = true;
  await enqueueSubjectDiscovery({ name, externalKey: key, blueprint: 'music-artist', force: true,
    webhookUrl: 'https://host.test/hook?updates=incremental&dispatchId=' + randomUUID() });
  await processNextMooseJob();
  const deferred = await job();
  assert.equal(deferred.catalog_retries.albums.attempts, 1);
  assert.equal(deliveries.at(-1).metadata.musicbrainzId, id);
  await pool.query(`UPDATE moose.crawl_jobs SET next_run_at=now(),
    catalog_retries=jsonb_set(catalog_retries,'{albums,at}','0') WHERE subject_id=$1`, [subject.id]);
  await processNextMooseJob(true, 'catalog');
  assert.equal((await job()).research_pass, 0);
  assert.deepEqual(Object.keys((await job()).catalog_retries), ['artwork']);
  assert.equal(deliveries.at(-1).event, 'subject.enriched');
  assert.ok(deliveries.at(-1).listings.some(item => item.externalKey === album.externalKey));
  assert.ok(deliveries.every((d, i) => !i || d.revision > deliveries[i - 1].revision));
  await pool.query(`UPDATE moose.subjects SET enriched_metadata=enriched_metadata||'{"discogsId":"72"}'
    WHERE id=$1`, [subject.id]);
  await pool.query(`UPDATE moose.crawl_jobs SET research_at=null, next_run_at=now(),
    catalog_retries=catalog_retries||'{"discogs":{"at":0,"attempts":0}}' WHERE subject_id=$1`, [subject.id]);
  assert.ok(await processNextMooseJob(true, 'discogs'));
  assert.deepEqual((await job()).catalog_retries.discogs.cursor.pending, [83]);
  assert.equal((await job()).research_at, null);
  await pool.query(`UPDATE moose.crawl_jobs SET next_run_at=now(),
    catalog_retries=jsonb_set(catalog_retries,'{discogs,at}','0') WHERE subject_id=$1`, [subject.id]);
  assert.ok(await processNextMooseJob(true, 'discogs'));
  const resumed = await job();
  assert.ok(resumed.research_at);
  assert.equal(resumed.research_pass, 0);
  assert.equal(resumed.catalog_retries.discogs, undefined);
  assert.ok(resumed.catalog_retries.artwork);
  const tracks = await pool.query("SELECT payload FROM moose.raw_signals WHERE subject_id=$1 AND source='discogs'", [subject.id]);
  assert.deepEqual(tracks.rows[0].payload.tracks, ['Aurora']);
  await pool.query(`INSERT INTO moose.resolved_listings
    (subject_id,category,resolver,external_key,title,why_it_matters,buy_url,metadata,expires_at)
    SELECT subject_id,category,resolver,'zzz',title,why_it_matters,buy_url,metadata,expires_at
    FROM moose.resolved_listings WHERE subject_id=$1 AND resolver='coverart-vinyl'`, [subject.id]);
  failCover = true;
  const advanceCover = async () => {
    await pool.query("UPDATE moose.crawl_jobs SET next_run_at=now() WHERE subject_id=$1", [subject.id]);
    assert.ok(await processNextMooseJob(true, 'artwork'));
    return (await job()).catalog_retries.artwork;
  };
  const partial = await advanceCover();
  assert.equal(partial.after, album.externalKey);
  const retry = await advanceCover();
  assert.deepEqual(retry.retryCovers, [album.externalKey]);
  assert.ok(retry.at > Date.now());

  // The final release page is already saved. Late tracklists should reuse
  // the same recording index across separate database claims.
  const verify = async title => {
    await pool.query(`UPDATE moose.crawl_jobs SET next_run_at=now(), research_at=now(), research_pass=1
      WHERE subject_id=$1`, [subject.id]);
    assert.ok(await processNextMooseJob(true, 'research'));
    const found = await pool.query(`SELECT payload FROM moose.raw_signals
      WHERE subject_id=$1 AND signal_type='song_evidence' AND title=$2`, [subject.id, title]);
    assert.equal(found.rows[0].payload.musicbrainz.via, 'recording');
    assert.deepEqual(found.rows[0].payload.unavailable, []);
  };
  await verify('Aurora');
  assert.equal((await pool.query("SELECT 1 FROM moose.raw_signals WHERE subject_id=$1 AND signal_type='recording_page'",
    [subject.id])).rowCount, 1);
  await pool.query(`UPDATE moose.raw_signals SET payload=jsonb_set(payload,'{tracks}','["Aurora","Twilight"]')
    WHERE subject_id=$1 AND source='discogs'`, [subject.id]);
  const hits = cache.stats.hits;
  await verify('Twilight');
  assert.equal(cache.stats.hits, hits);

  // A different blueprint can register the same worker without music APIs.
  const { getBlueprint } = await import('../src/blueprints/index.ts');
  const generic = getBlueprint('generic');
  const snapshot = { ...generic };
  const visits = [];
  try {
    generic.harvesters = [];
    generic.expand = async () => [{ source: 'museum', signalType: 'external_link', externalKey: 'gallery',
      title: 'Pocket Watch', content: '' }];
    generic.relationships = {
      depth: 2,
      seeds: signals => signals.filter(s => s.source === 'museum').map(s => ({
        root: { kind: 'object', id: s.externalKey, label: s.title },
        links: [{ relation: 'made_by', evidence: 'https://museum.test/collection',
          target: { kind: 'craftsperson', id: 'maker', label: 'Alice' } }],
      })),
      canExpand: node => node.kind === 'craftsperson',
      expand: async node => {
        visits.push(node.id);
        return [{ relation: 'trained_at', evidence: 'https://museum.test/maker',
          target: { kind: 'workshop', id: 'west', label: 'West Studio' } }];
      },
      project: paths => ({ workshops: paths.filter(p => p.links.length === 2).map(p => p.links[1].target.label) }),
    };
    const other = await enqueueSubjectDiscovery({ name: 'Pocket Watch', externalKey: key + '-museum', blueprint: 'generic',
      webhookUrl: 'https://host.test/hook?updates=incremental&dispatchId=' + randomUUID() });
    assert.ok(await processNextMooseJob());
    await pool.query('UPDATE moose.crawl_jobs SET next_run_at=now() WHERE subject_id=$1', [other.subject.id]);
    assert.ok(await processNextMooseJob(true, 'relationships'));
    assert.deepEqual(visits, ['maker']);
    assert.deepEqual(deliveries.at(-1).metadata.workshops, ['West Studio']);

    // Simulate two independent hosts' requests and a delayed promotion.
    const low = 'https://host.test/hook?updates=incremental&dispatchId=' + randomUUID();
    const high = 'https://host.test/hook?updates=incremental&dispatchId=' + randomUUID();
    const submit = (externalKey, webhookUrl, priority) => enqueueSubjectDiscovery({
      name: 'Pocket Watch', externalKey, blueprint: 'generic', webhookUrl, priority, force: true,
    });
    const keys = [key + '-low', key + '-high'];
    try {
      const a = await submit(keys[0], low, 10);
      const b = await submit(keys[1], high, 15);
      const promote = (webhookUrl, priority) => promoteDiscoveries([{ externalKey: keys[1], webhookUrl, priority }]);
      const job = async id => (await pool.query('SELECT * FROM moose.crawl_jobs WHERE subject_id=$1',[id])).rows[0];
      const before = await job(b.subject.id);
      assert.equal(await promote(low, 100), 0);
      assert.equal(await promote(high, 100), 1);
      assert.equal(await promote(high, 20), 0);
      assert.deepEqual(await job(b.subject.id), { ...before, priority: 100 });
      assert.ok(await processNextMooseJob());
      assert.equal((await job(a.subject.id)).attempts, 0);
      assert.equal((await job(b.subject.id)).background, true);
      assert.ok(await processNextMooseJob());
      const due = async seconds => pool.query(`UPDATE moose.crawl_jobs SET status='pending', background=true,
        research_at=now() - interval '1 second' * CASE WHEN subject_id=$1 THEN $3::int ELSE 0 END,
        next_run_at=now()-interval '10 minutes' WHERE subject_id IN ($1,$2)`, [a.subject.id,b.subject.id,seconds]);
      const order = [];
      generic.expand = async ctx => { order.push(ctx.subject.id); return []; };
      await due(5);
      assert.ok(await processNextMooseJob(true,'research'));
      await due(120);
      assert.ok(await processNextMooseJob(true,'research'));
      assert.deepEqual(order, [b.subject.id,a.subject.id]);
      await submit(keys[1], low, 20);
      assert.equal((await job(b.subject.id)).priority, 20);
      assert.equal(await promote(high, 100), 0);
    } finally {
      await pool.query('DELETE FROM moose.subjects WHERE external_key = ANY($1)', [keys]);
    }
  } finally {
    delete generic.relationships;
    delete generic.expand;
    Object.assign(generic, snapshot);
  }
});
