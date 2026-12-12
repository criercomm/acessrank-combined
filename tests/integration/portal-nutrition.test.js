import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Nutrition panels in the team portal (/portal/nutrition, /api/portal/nutrition): team only; a scan reads a
 * practice store's label photo; a person edits, must confirm, and approves; only approved content becomes markup.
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
const { closeOcr } = await import('../../server/lib/nutrition.js');
const { closeBrowser } = await import('../../server/lib/browser.js');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'nutrition');

let server; let base; let shop; let shopUrl; const adminCalls = [];

before(async () => {
  _setStoreForTests(await MemoryStore.create());
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // A tiny practice store: one product, a plain photo and a label photo.
  shop = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const src = (n) => `http://127.0.0.1:${shop.address().port}/img/${n}`;
    if (u.pathname === '/products.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ products: [{ title: 'Provence Nicoise', handle: 'provence-nicoise', images: [{ src: src('not-a-label.jpg') }, { src: src('label-tabular.jpg') }] }] }));
    }
    // A stand-in for the store's Shopify admin: finds a product by handle and accepts a product field.
    if (u.pathname === '/admin/api/2025-01/graphql.json' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => { body += c; });
      return req.on('end', () => {
        const call = JSON.parse(body); adminCalls.push({ token: req.headers['x-shopify-access-token'], ...call });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (/products\(/.test(call.query)) return res.end(JSON.stringify({ data: { products: { nodes: call.variables.q === 'handle:provence-nicoise' ? [{ id: 'gid://shopify/Product/1', handle: 'provence-nicoise' }] : [] } } }));
        return res.end(JSON.stringify({ data: { metafieldsSet: { metafields: [{ id: 'gid://shopify/Metafield/1' }], userErrors: [] } } }));
      });
    }
    const m = u.pathname.match(/^\/img\/([\w.-]+)$/);
    if (m && fs.existsSync(path.join(dir, m[1]))) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(path.join(dir, m[1]))); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => shop.listen(0, '127.0.0.1', r));
  shopUrl = `http://127.0.0.1:${shop.address().port}`;
});

after(async () => {
  await closeOcr(); await closeBrowser();
  await new Promise((r) => shop.close(r));
  await new Promise((r) => server.close(r));
});

function browser() {
  let cookie = '';
  const call = async (method, pathname, json) => {
    const res = await fetch(base + pathname, {
      method, redirect: 'manual',
      headers: { 'X-Forwarded-For': '203.0.113.51', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair;
    }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : type.startsWith('image/') ? Buffer.from(await res.arrayBuffer()) : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, j) => call('POST', p, j ?? {}), put: (p, j) => call('PUT', p, j), del: (p) => call('DELETE', p) };
}

test('signed out: no page and no API', async () => {
  const anon = browser();
  assert.equal((await anon.get('/portal/nutrition')).status, 302);
  assert.equal((await anon.get('/api/portal/nutrition')).status, 401);
  assert.equal((await anon.post('/api/portal/nutrition/scans', { url: shopUrl })).status, 401);
});

test('the team scans a store, corrects a panel, confirms and approves it', async () => {
  const team = browser();
  assert.equal((await team.post('/api/portal/login', { email: 'team@accessrank.test', password: 'admin-password-for-tests' })).status, 200);
  assert.equal((await team.get('/portal/nutrition')).status, 200);

  const empty = await team.post('/api/portal/nutrition/scans', { url: '' });
  assert.equal(empty.status, 400); assert.equal(empty.body.field, 'url');

  const started = await team.post('/api/portal/nutrition/scans', { url: shopUrl });
  assert.equal(started.status, 202);
  assert.equal((await team.post('/api/portal/nutrition/scans', { url: shopUrl })).status, 429); // one at a time
  let scan = started.body.scan;
  for (let i = 0; i < 90 && scan.status === 'running'; i++) { await new Promise((r) => setTimeout(r, 1000)); scan = (await team.get(`/api/portal/nutrition/scans/${scan.id}`)).body.scan; }
  assert.equal(scan.status, 'done', scan.error || '');
  assert.deepEqual([scan.total, scan.photos, scan.found, scan.saved, scan.productsDone], [1, 2, 1, 1, 1]);

  const list = (await team.get('/api/portal/nutrition')).body;
  assert.deepEqual(list.stores, [{ store: shopUrl, pending: 1, approved: 0, rejected: 0 }]);
  assert.equal(list.panels.length, 1);
  const id = list.panels[0].id;
  assert.equal(list.panels[0].product, 'Provence Nicoise');

  let panel = (await team.get(`/api/portal/nutrition/panels/${id}`)).body.panel;
  assert.equal(panel.content.calories, 200);
  assert.equal(panel.content.nutrients.find((n) => n.key === 'sodium').amount, 450);
  assert.match(panel.content.ingredients, /^Skipjack Tuna/);
  const photo = await team.get(`/api/portal/nutrition/panels/${id}/photo`);
  assert.equal(photo.status, 200); assert.equal(photo.headers.get('content-type'), 'image/jpeg');

  // Markup isn't available before approval, and approval needs the confirmation.
  assert.equal((await team.get(`/api/portal/nutrition/panels/${id}/html`)).status, 409);
  const unconfirmed = await team.post(`/api/portal/nutrition/panels/${id}/approve`, {});
  assert.equal(unconfirmed.status, 400); assert.equal(unconfirmed.body.code, 'confirm_required');

  // A wrong edit is caught: 4500mg sodium can't be 20%.
  const content = structuredClone(panel.content);
  content.nutrients.find((n) => n.key === 'sodium').amount = 4500;
  panel = (await team.put(`/api/portal/nutrition/panels/${id}`, { content, note: '' })).body.panel;
  assert.equal(panel.checks.rows.find((r) => r.key === 'sodium').check, 'doubt');
  const doubts = await team.post(`/api/portal/nutrition/panels/${id}/approve`, { confirmed: true });
  assert.equal(doubts.status, 400); assert.equal(doubts.body.code, 'doubts');
  // A note about something else doesn't wave the sodium through.
  await team.put(`/api/portal/nutrition/panels/${id}`, { content, note: 'Contains line added from the back of the tin.' });
  const wrongNote = await team.post(`/api/portal/nutrition/panels/${id}/approve`, { confirmed: true });
  assert.equal(wrongNote.status, 400); assert.equal(wrongNote.body.code, 'doubts');
  // A serving size cut off mid-bracket can't be approved at all.
  const cut = structuredClone(content); cut.nutrients.find((n) => n.key === 'sodium').amount = 450; cut.servingSize = '1 tin (120g';
  await team.put(`/api/portal/nutrition/panels/${id}`, { content: cut, note: '' });
  const cutOff = await team.post(`/api/portal/nutrition/panels/${id}/approve`, { confirmed: true });
  assert.equal(cutOff.status, 400); assert.equal(cutOff.body.code, 'cut_off');
  const bad = await team.put(`/api/portal/nutrition/panels/${id}`, { content: { ...content, calories: 'lots' } });
  assert.equal(bad.status, 400); assert.equal(bad.body.field, 'calories');

  // Put it right, add the allergen line, approve.
  content.nutrients.find((n) => n.key === 'sodium').amount = 450;
  content.contains = 'Fish (Tuna)';
  panel = (await team.put(`/api/portal/nutrition/panels/${id}`, { content, note: 'Contains line added from the back of the tin.' })).body.panel;
  assert.equal(panel.checks.counts.doubt, 0);
  assert.deepEqual(panel.checks.flags, []);
  const approved = await team.post(`/api/portal/nutrition/panels/${id}/approve`, { confirmed: true });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.panel.status, 'approved');
  assert.ok(approved.body.panel.reviewedBy);

  // Approved content is locked, and now gives real markup.
  assert.equal((await team.put(`/api/portal/nutrition/panels/${id}`, { content })).status, 409);
  const html = (await team.get(`/api/portal/nutrition/panels/${id}/html`)).body.html;
  assert.match(html, /<caption>Nutrition facts for Provence Nicoise<\/caption>/);
  assert.match(html, /<th scope="row">Sodium<\/th><td>450mg<\/td><td>20%<\/td>/);
  assert.match(html, /<strong>Contains:<\/strong> Fish \(Tuna\)\./);

  // A batch: nothing to write to yet, so it can only be downloaded. The panel stays approved and is marked sent.
  const store = approved.body.panel.store;
  let preview = (await team.get(`/api/portal/nutrition/batch?store=${encodeURIComponent(store)}`)).body;
  assert.deepEqual([preview.canSend, preview.ready, preview.products[0].handle, preview.products[0].sentAt], [false, 1, 'provence-nicoise', null]);
  assert.equal((await team.post('/api/portal/nutrition/batch', { store, how: 'store' })).body.code, 'no_access');
  const filed = (await team.post('/api/portal/nutrition/batch', { store, how: 'file' })).body;
  assert.equal(filed.sent, 1);
  const value = filed.file.products[0].value;
  assert.deepEqual(value.rows.find((r) => r.label === 'Sodium'), { label: 'Sodium', amount: '450mg', dv: '20%', indent: 0, bold: true });
  assert.equal(value.contains, 'Fish (Tuna)');
  let after1 = (await team.get(`/api/portal/nutrition/panels/${id}`)).body.panel;
  assert.deepEqual([after1.status, after1.sentHow, !!after1.sentAt], ['approved', 'file', true]);
  assert.equal((await team.post('/api/portal/nutrition/batch', { store, how: 'file', only: 'new' })).body.code, 'nothing_to_send');

  // With access to the store set up, the same batch is written to the product, and the panel is still approved.
  process.env.NUTRITION_SHOPIFY = JSON.stringify({ '127.0.0.1': { shop: 'practice-store.myshopify.com', token: 'shpat_test' } });
  process.env.NUTRITION_SHOPIFY_TEST_ORIGIN = shopUrl;
  preview = (await team.get(`/api/portal/nutrition/batch?store=${encodeURIComponent(store)}`)).body;
  assert.equal(preview.canSend, true);
  const sent = (await team.post('/api/portal/nutrition/batch', { store, how: 'store', only: 'all' })).body;
  assert.deepEqual([sent.sent, sent.results[0].ok], [1, true]);
  const set = adminCalls.find((c) => /metafieldsSet/.test(c.query));
  assert.equal(set.token, 'shpat_test');
  assert.deepEqual([set.variables.m[0].ownerId, set.variables.m[0].namespace, set.variables.m[0].key, set.variables.m[0].type], ['gid://shopify/Product/1', 'custom', 'nutrition_panel', 'json']);
  assert.equal(JSON.parse(set.variables.m[0].value).calories, '200');
  after1 = (await team.get(`/api/portal/nutrition/panels/${id}`)).body.panel;
  assert.deepEqual([after1.status, after1.sentHow], ['approved', 'store']);
  delete process.env.NUTRITION_SHOPIFY; delete process.env.NUTRITION_SHOPIFY_TEST_ORIGIN;

  // Scanning again leaves a reviewed panel alone.
  let again = (await team.post('/api/portal/nutrition/scans', { url: shopUrl })).body.scan;
  for (let i = 0; i < 90 && again.status === 'running'; i++) { await new Promise((r) => setTimeout(r, 1000)); again = (await team.get(`/api/portal/nutrition/scans/${again.id}`)).body.scan; }
  assert.deepEqual([again.saved, again.kept], [0, 1]);
  assert.equal((await team.get(`/api/portal/nutrition/panels/${id}`)).body.panel.content.contains, 'Fish (Tuna)');

  // Reopen, reject, delete.
  const reopened = (await team.post(`/api/portal/nutrition/panels/${id}/reopen`)).body.panel;
  assert.deepEqual([reopened.status, reopened.sentAt], ['pending', null]);
  assert.equal((await team.post(`/api/portal/nutrition/panels/${id}/reject`)).body.panel.status, 'rejected');
  assert.equal((await team.get('/api/portal/nutrition?status=rejected')).body.panels.length, 1);
  assert.equal((await team.del(`/api/portal/nutrition/panels/${id}`)).status, 200);
  assert.equal((await team.get(`/api/portal/nutrition/panels/${id}`)).status, 404);
  assert.equal((await team.get('/api/portal/nutrition/panels/not-an-id')).status, 404);
});
