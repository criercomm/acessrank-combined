import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * The walk-through in the team portal (/portal/walk, /api/portal/walk): team only, runs in the
 * background, and leaves the public free check alone. The walk itself shops the practice store.
 */

process.env.NODE_ENV = 'test';
process.env.SCAN_ALLOW_PRIVATE = '1';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.PORTAL_ADMIN_EMAIL = 'Team@Accessrank.test';
process.env.PORTAL_ADMIN_PASSWORD = 'admin-password-for-tests';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_PORTAL_LOGIN_BURST_PER_MIN = '5000';

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
const { SESSION_COOKIE } = await import('../../server/lib/portal.js');
const { closeWalkBrowser } = await import('../../server/lib/walkthrough.js');
const { closeBrowser } = await import('../../server/lib/browser.js');
const { startWalkStore } = await import('../fixtures/walk-store/server.mjs');

let server; let base; let store;

before(async () => {
  _setStoreForTests(await MemoryStore.create());
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  store = await startWalkStore({ mode: 'broken' });
});

after(async () => {
  await closeWalkBrowser(); await closeBrowser();
  await store.close();
  await new Promise((r) => server.close(r));
});

function browser() {
  let cookie = '';
  const call = async (method, pathname, json) => {
    const res = await fetch(base + pathname, {
      method, redirect: 'manual',
      headers: { 'X-Forwarded-For': '203.0.113.50', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair;
    }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, j) => call('POST', p, j ?? {}) };
}

test('signed out: no page and no API', async () => {
  const anon = browser();
  const page = await anon.get('/portal/walk');
  assert.equal(page.status, 302);
  assert.match(page.headers.get('location'), /client-login/);
  assert.equal((await anon.get('/api/portal/walk')).status, 401);
  assert.equal((await anon.post('/api/portal/walk', { url: store.url })).status, 401);
});

test('the team can run a walk-through and read its results', async () => {
  const team = browser();
  assert.equal((await team.post('/api/portal/login', { email: 'team@accessrank.test', password: 'admin-password-for-tests' })).status, 200);

  const page = await team.get('/portal/walk');
  assert.equal(page.status, 200);

  const bad = await team.post('/api/portal/walk', { url: '' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, 'url');

  const started = await team.post('/api/portal/walk', { url: store.url, product: '/products/provence-tin' });
  assert.equal(started.status, 202);
  assert.equal(started.body.run.status, 'running');
  const id = started.body.run.id;

  let run;
  for (let i = 0; i < 90; i++) {
    run = (await team.get(`/api/portal/walk/${id}`)).body.run;
    if (run.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  assert.equal(run.status, 'done', run.error || '');
  assert.ok(run.result.findings.some((f) => f.pattern === 'P01'), 'finds the focus problems');
  assert.ok(run.result.findings.some((f) => f.pattern === 'P08' && /Send Form/.test(f.detail)));
  assert.equal(run.product, '/products/provence-tin');

  const list = (await team.get('/api/portal/walk')).body;
  assert.equal(list.runs[0].id, id);
  assert.ok(list.runs[0].findings > 0);
});
