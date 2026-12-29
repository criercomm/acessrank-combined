import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The homepage store check over real HTTP: the work email is required and becomes a lead
 * before the scan runs, the full results come back (every issue, with where it was found,
 * and the nutrition facts), and the closing form adds a name to the same lead.
 */

process.env.NODE_ENV = 'test';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.SCAN_ALLOW_PRIVATE = '1';
process.env.LOG_LEVEL = 'error';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_SCAN_BURST_PER_MIN = '5000';
process.env.LIMIT_SCANS_PER_IP_PER_DAY = '5000';

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
const { closeBrowser } = await import('../../server/lib/browser.js');

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'fixtures', 'food-store');
let server; let shop; let base; let shopBase; let store;

before(async () => {
  store = new MemoryStore();
  _setStoreForTests(store);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  shop = http.createServer((req, res) => {
    const name = req.url === '/' ? 'index' : req.url.replace('/products/', '').split('?')[0];
    const file = path.join(FIXTURES, `${name}.html`);
    if (!/^[\w-]+$/.test(name) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => shop.listen(0, '127.0.0.1', r));
  shopBase = `http://127.0.0.1:${shop.address().port}`;
});

after(async () => {
  await closeBrowser();
  await new Promise((r) => server.close(r));
  await new Promise((r) => shop.close(r));
});

const post = (route, body) => fetch(base + route, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: base },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

test('the check refuses to run without a usable work email', async () => {
  const none = await post('/api/scan', { url: `${shopBase}/`, from: 'checker' });
  assert.equal(none.status, 400);
  assert.equal(none.body.field, 'email');
  const bad = await post('/api/scan', { url: `${shopBase}/`, from: 'checker', email: 'not-an-email' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, 'email');
});

test('the check records the lead and returns the full results', async () => {
  const r = await post('/api/scan', { url: `${shopBase}/`, from: 'checker', email: 'Dana@MeadowAndMill.com', lighthouse: false });
  assert.equal(r.status, 200);
  const lead = await store.findLeadByNormalizedEmail('dana@meadowandmill.com');
  assert.ok(lead, 'lead saved');
  assert.equal(lead.source, 'checker');
  assert.equal(lead.website_origin, shopBase);
  // Every issue, with where it was found.
  assert.equal(r.body.accessibility.issues.length, r.body.accessibility.totalIssues);
  assert.ok(r.body.accessibility.issues.every((i) => Array.isArray(i.where)));
  assert.ok(r.body.accessibility.issues.some((i) => i.where.length));
  assert.equal(r.body.nutrition.state, 'photo');
  // Suggestions for AI assistants come back in plain words, and the shop has neither product data nor llms.txt.
  assert.deepEqual(r.body.aiTips.map((t) => t.id), ['productData', 'llmsTxt']);
  // They never touch a score: the AI score is still the share of its own checks that passed.
  assert.equal(r.body.agent.score, Math.round((r.body.agent.passed / r.body.agent.total) * 100));
});

test('the closing form adds a name and note to the same lead', async () => {
  const r = await post('/api/lead', {
    source: 'checker', intent: 'call', firstName: 'Dana Fields', email: 'dana@meadowandmill.com',
    website: `${shopBase}/`, message: 'We got a demand letter.', consent: true, formLoadedAt: Date.now() - 60000,
  });
  assert.equal(r.status, 200);
  const lead = await store.findLeadByNormalizedEmail('dana@meadowandmill.com');
  assert.equal(lead.name, 'Dana Fields');
});

test('other scans (the signup form) still run without an email', async () => {
  const r = await post('/api/scan', { url: `${shopBase}/products/beeswax-candle`, lighthouse: false });
  assert.equal(r.status, 200);
});
