import assert from 'node:assert/strict';

assert.equal(new URL(process.env.TEST_DATABASE_URL).pathname, '/moose_test');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { pool } = await import('../src/core/db.ts');
const { processNextMooseJob } = await import('../src/core/worker.ts');
const titles = [];
globalThis.fetch = async url => {
  const u = new URL(url);
  if (u.pathname === '/ws/2/release') {
    assert.equal(u.searchParams.get('offset'), '1');
    return Response.json({ releases: [JSON.parse(process.env.TEST_RELEASE)], 'release-count': 2, 'release-offset': 1 });
  }
  const title = u.searchParams.get('titles');
  if (title) titles.push(title.split(' (')[0]);
  if (String(url).includes('/recording?')) return Response.json({ recordings: [] });
    if (String(url).includes('list=search')) return Response.json({ query: { search: [] } });
    return Response.json({});
};
try {
  assert.ok(await processNextMooseJob(true));
  assert.deepEqual(titles, ['Two', 'Three', 'Four', 'Five', 'Six']);
} finally {
  await pool.end();
}
