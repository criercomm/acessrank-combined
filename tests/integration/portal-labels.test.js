import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The Labels tab: a client edits an approved label and sends it with a photo; the team checks it, approves it or
 * sends it back; the approved label becomes what the Nutrition tab sends to the store. Photos are always
 * required, the monthly limit counts edits and new products, and no client reaches another client's labels.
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
const { SESSION_COOKIE, createClient, createLogin, createOperator } = await import('../../server/lib/portal.js');
const { nutritionRepo } = await import('../../server/lib/nutrition-store.js');
const { labelDiff, usedThisMonth, readPhoto } = await import('../../server/lib/label-changes.js');
const { _setTransportForTests } = await import('../../server/lib/email.js');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'nutrition');
const PHOTO = `data:image/jpeg;base64,${fs.readFileSync(path.join(dir, 'label-vertical.jpg')).toString('base64')}`;
const SHOP = 'https://granola.test';

const GRANOLA = { servingSize: '2/3 cup (55g)', servingsPerContainer: '4', calories: 230, ingredients: 'Whole Grain Oats, Almonds, Cane Sugar', contains: 'Tree Nuts (Almonds)', nutrients: [
  { key: 'totalFat', amount: 8, unit: 'g', lessThan: false, dailyValue: 10 }, { key: 'sodium', amount: 160, unit: 'mg', lessThan: false, dailyValue: 7 },
  { key: 'totalCarbohydrate', amount: 37, unit: 'g', lessThan: false, dailyValue: 13 }, { key: 'protein', amount: 3, unit: 'g', lessThan: false, dailyValue: null }] };

let server; let base; let store; let nutrition; let acme; let other; const logins = {}; const mail = [];
const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

async function addApproved(product, handle, content, position = 1) {
  const id = await nutrition.saveRead({ store: SHOP, product, handle, productUrl: `${SHOP}/products/${handle}`, imageUrl: `${SHOP}/img/${handle}-${position}.jpg`, position, ocrConfidence: 90, read: {}, content });
  await nutrition.setStatus(id, 'approved', 'Team'); return id;
}
function browser() {
  let cookie = '';
  const call = async (method, pathname, json, raw) => {
    const res = await fetch(base + pathname, { method, redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.61', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined });
    for (const set of res.headers.getSetCookie()) { const [pair] = set.split(';'); if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair; }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, body: type.includes('json') ? await res.json() : type.startsWith('image/') ? Buffer.from(await res.arrayBuffer()) : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, j) => call('POST', p, j ?? {}), raw: (p, j) => call('POST', p, j, true), put: (p, j) => call('PUT', p, j), del: (p) => call('DELETE', p) };
}
const as = async (email, password) => { const b = browser(); assert.equal((await b.post('/api/portal/login', { email, password })).status, 200); return b; };
const team = () => as('team@accessrank.test', 'admin-password-for-tests');
const client = (name) => as(logins[name].email, logins[name].password);
const edited = (fn) => { const c = structuredClone(GRANOLA); fn(c); return c; };
const sodium = (c) => c.nutrients.find((n) => n.key === 'sodium');

before(async () => {
  store = await MemoryStore.create(); _setStoreForTests(store); nutrition = nutritionRepo(store);
  _setTransportForTests({ send: async (m) => { mail.push(m); return { id: 'x' }; } });
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  acme = await createClient(store, 'Acme Granola'); other = await createClient(store, 'Other Foods');
  for (const [name, c] of [['acme', acme], ['other', other]]) { const made = await createLogin(store, c.id, { name: `${name} person`, email: `${name}@client.test` }); logins[name] = { email: `${name}@client.test`, password: made.password }; }
  const a = await addApproved('Almond Granola', 'almond', GRANOLA); await nutrition.markSent([a], { batch: 'b', by: 'Team', how: 'store' });
  await addApproved('Cocoa Granola', 'cocoa', { ...GRANOLA, calories: 240 });
  await nutrition.setPack({ store: SHOP, key: 'variety', product: 'Variety Pack', handle: 'variety', productUrl: '', items: [{ key: 'almond', handle: 'almond', product: 'Almond Granola' }, { key: 'cocoa', handle: 'cocoa', product: 'Cocoa Granola' }], by: 'Team' });
});
after(async () => { _setTransportForTests(null); await new Promise((r) => server.close(r)); });

test('signed out and not switched on: nothing to see', async () => {
  const anon = browser();
  assert.equal((await anon.get('/api/portal/labels')).status, 401);
  assert.equal((await anon.get('/api/portal/label-review')).status, 401);
  assert.equal((await anon.get('/portal/label-changes')).status, 302);
  const c = await client('acme');
  assert.deepEqual((await c.get('/api/portal/labels')).body, { ok: true, enabled: false });
  assert.equal((await c.get('/api/portal/label-review')).status, 404);
  assert.equal((await c.get('/portal/label-changes')).status, 302);
});

test('the team switches the tab on for one client, with a monthly limit', async () => {
  const t = await team();
  assert.equal((await t.get('/portal/label-changes')).status, 200);
  assert.equal((await t.put(`/api/portal/label-review/clients/${acme.id}`, { store: 'https://unknown.test', monthlyLimit: '' })).body.field, 'store');
  assert.equal((await t.put(`/api/portal/label-review/clients/${acme.id}`, { store: SHOP, monthlyLimit: 'lots' })).body.field, 'monthlyLimit');
  const on = await t.put(`/api/portal/label-review/clients/${acme.id}`, { store: SHOP, monthlyLimit: '2' });
  assert.equal(on.status, 200); assert.equal(on.body.on[0].allowance.used, 0); // labels already there are onboarding
  const d = (await (await client('acme')).get('/api/portal/labels')).body;
  assert.deepEqual(d.labels.map((l) => [l.product, l.status, !!l.pack]), [['Almond Granola', 'live', false], ['Cocoa Granola', 'approved', false], ['Variety Pack', 'approved', true]]);
  assert.deepEqual([d.allowance.used, d.allowance.limit], [0, 2]);
  assert.equal((await (await client('other')).get('/api/portal/labels')).body.enabled, false);
});

test('a photo is always required, and a change that changes nothing is refused', async () => {
  const c = await client('acme'); const url = '/api/portal/labels/changes';
  const content = edited((x) => { sodium(x).amount = 150; });
  assert.equal((await c.raw(url, { key: 'almond', content })).body.code, 'photo_required');
  assert.equal((await c.raw(url, { key: 'almond', content, photo: 'data:image/jpeg;base64,aGVsbG8=' })).body.code, 'bad_photo');
  assert.equal((await c.raw(url, { key: 'almond', content: GRANOLA, photo: PHOTO })).body.code, 'no_change');
  assert.equal((await c.raw(url, { key: 'variety', content, photo: PHOTO })).status, 404); // a pack has no label of its own
  assert.equal((await c.raw(url, { key: 'almond', content: edited((x) => { sodium(x).amount = 'salty'; }), photo: PHOTO })).body.code, 'bad_value');
  assert.equal((await (await client('other')).raw(url, { key: 'almond', content, photo: PHOTO })).status, 404);
});

let changeId;
test('the client sends a change; the store and the approved label stay as they were', async () => {
  const c = await client('acme');
  const sent = await c.raw('/api/portal/labels/changes', { key: 'almond', content: edited((x) => { sodium(x).amount = 150; }), photo: PHOTO });
  assert.equal(sent.status, 201);
  const label = sent.body.labels[0]; changeId = label.change.id;
  assert.equal(label.status, 'review'); assert.equal(sent.body.allowance.used, 1);
  assert.deepEqual(label.change.changes, [{ field: 'sodium:amount', label: 'Sodium amount', from: '160mg', to: '150mg' }]);
  assert.equal(sodium(label.content).amount, 160);
  assert.equal((await c.raw('/api/portal/labels/changes', { key: 'almond', content: edited((x) => { x.calories = 1; }), photo: PHOTO })).body.code, 'waiting');
  await until(() => mail.length); assert.match(mail[0].subject, /Acme Granola changed a label: Almond Granola/); assert.match(mail[0].text, /Sodium amount: 160mg to 150mg/);
  assert.equal((await c.get(`/api/portal/labels/changes/${changeId}/photo`)).type, 'image/jpeg');
  const o = await client('other');
  assert.equal((await o.get(`/api/portal/labels/changes/${changeId}/photo`)).status, 404);
  assert.equal((await o.post(`/api/portal/labels/changes/${changeId}/withdraw`)).status, 404);
});

test('the team sends it back, the client corrects it, the team approves it', async () => {
  const t = await team(); const c = await client('acme');
  assert.equal((await t.post(`/api/portal/label-review/changes/${changeId}/return`, { reply: '' })).body.field, 'reply');
  assert.equal((await t.post(`/api/portal/label-review/changes/${changeId}/return`, { reply: 'The photo says 140mg.' })).status, 200);
  let d = (await c.get('/api/portal/labels')).body;
  assert.deepEqual([d.labels[0].status, d.labels[0].question, sodium(d.labels[0].sentBack).amount, d.allowance.used], ['check', 'The photo says 140mg.', 150, 0]);

  const again = (await c.raw('/api/portal/labels/changes', { key: 'almond', content: edited((x) => { sodium(x).amount = 140; sodium(x).dailyValue = 60; }), photo: PHOTO })).body;
  const id = again.labels[0].change.id; assert.equal(again.labels[0].question, '');
  const seen = (await t.get(`/api/portal/label-review/changes/${id}`)).body.change;
  assert.equal(seen.doubts[0].label, 'Sodium'); assert.equal(seen.movedOn, false);
  const url = `/api/portal/label-review/changes/${id}/approve`;
  assert.equal((await t.post(url, {})).body.code, 'confirm_required');
  assert.equal((await t.post(url, { confirmed: true })).body.code, 'doubts'); // 140mg isn't 60%
  const right = edited((x) => { sodium(x).amount = 140; sodium(x).dailyValue = 6; });
  assert.equal((await t.post(url, { confirmed: true, content: right })).status, 200);
  assert.equal((await t.post(url, { confirmed: true, content: right })).body.code, 'decided');

  d = (await c.get('/api/portal/labels')).body;
  assert.deepEqual([d.labels[0].status, sodium(d.labels[0].content).amount, sodium(d.labels[0].content).dailyValue], ['approved', 140, 6]);
  assert.deepEqual((await c.get('/api/portal/labels/photo?key=almond')).body, readPhoto(PHOTO).data); // the label on file is the new one
});

test('the approved change is what the Nutrition tab sends, once, and then the label is live', async () => {
  const t = await team();
  const batch = (await t.get(`/api/portal/nutrition/batch?store=${encodeURIComponent(SHOP)}`)).body.products.find((p) => p.handle === 'almond');
  assert.deepEqual([batch.problems, batch.sentAt], [[], null]);
  const file = (await t.post('/api/portal/nutrition/batch', { store: SHOP, how: 'file', only: 'new' })).body.file;
  assert.equal(file.products.filter((p) => p.handle === 'almond').length, 1);
  assert.equal(file.products.find((p) => p.handle === 'almond').value.rows.find((r) => r.label === 'Sodium').amount, '140mg');
  assert.equal((await (await client('acme')).get('/api/portal/labels')).body.labels[0].status, 'live');
});

test('a second change to a label already changed once works the same way', async () => {
  const t = await team(); const c = await client('acme');
  const now = (await c.get('/api/portal/labels')).body.labels[0].content; const next = structuredClone(now); next.ingredients += ', Honey';
  const sent = (await c.raw('/api/portal/labels/changes', { key: 'almond', content: next, photo: PHOTO })).body; assert.equal(sent.allowance.used, 2);
  assert.equal((await t.post(`/api/portal/label-review/changes/${sent.labels[0].change.id}/approve`, { confirmed: true })).status, 200);
  assert.match((await c.get('/api/portal/labels')).body.labels[0].content.ingredients, /Honey$/);
  assert.equal((await nutrition.list({ store: SHOP })).filter((r) => r.handle === 'almond' && r.status === 'approved').length, 1);
});

test('the monthly limit holds, and taking a change back frees it', async () => {
  const t = await team(); const c = await client('acme'); const url = '/api/portal/labels/changes';
  const content = { ...GRANOLA, calories: 250 };
  const no = await c.raw(url, { key: 'cocoa', content, photo: PHOTO }); assert.equal(no.status, 409); assert.equal(no.body.code, 'limit_reached');
  await t.put(`/api/portal/label-review/clients/${acme.id}`, { store: SHOP, monthlyLimit: '3' });
  const yes = await c.raw(url, { key: 'cocoa', content, photo: PHOTO }); assert.equal(yes.status, 201); assert.equal(yes.body.allowance.used, 3);
  assert.equal((await t.del(`/api/portal/label-review/clients/${acme.id}`)).body.code, 'waiting');
  const id = yes.body.labels[1].change.id; const back = await c.post(`${url}/${id}/withdraw`);
  assert.deepEqual([back.body.allowance.used, back.body.labels[1].status], [2, 'live']);
  assert.equal((await c.post(`${url}/${id}/withdraw`)).body.code, 'decided');
});

test('new products count toward the month; onboarding labels, packs and other months do not', () => {
  const row = (handle, created, status = 'approved') => ({ handle, product: handle, status, created_at: created, content: GRANOLA });
  const r = usedThisMonth({ since: '2026-12-05T00:00:00Z', now: new Date('2026-12-20T00:00:00Z'), packs: [{ product_key: 'pack' }],
    rows: [row('old', '2026-12-01T00:00:00Z'), row('new', '2026-12-10T00:00:00Z'), row('waiting', '2026-12-10T00:00:00Z', 'pending'), row('pack', '2026-12-10T00:00:00Z')],
    changes: [{ status: 'approved', sent_at: '2026-12-08T00:00:00Z' }, { status: 'returned', sent_at: '2026-12-08T00:00:00Z' }, { status: 'approved', sent_at: '2026-12-01T05:00:00Z' }] }); // still November in Los Angeles
  assert.deepEqual(r, { edits: 1, added: 1, total: 2 });
  assert.deepEqual(labelDiff(GRANOLA, { ...GRANOLA, nutrients: GRANOLA.nutrients.slice(1) }).map((x) => [x.label, x.to]), [['Total Fat amount', ''], ['Total Fat % Daily Value', '']]);
});

test('the team can ask a question; an operator reaches only their own clients; the team only looks at the client page', async () => {
  const t = await team(); const c = await client('acme');
  assert.equal((await t.post('/api/portal/label-review/questions', { clientId: acme.id, key: 'cocoa', question: 'Is it 240 calories?' })).status, 200);
  assert.deepEqual((await c.get('/api/portal/labels')).body.labels.filter((l) => l.status === 'check').map((l) => l.question), ['Is it 240 calories?']);
  assert.equal((await t.get(`/api/portal/labels?as=${acme.id}`)).body.readOnly, true);
  assert.equal((await t.raw('/api/portal/labels/changes', { key: 'cocoa', content: GRANOLA, photo: PHOTO })).body.code, 'client_only');
  const op = await createOperator(store, { name: 'Op', email: 'op@accessrank.test', role: 'operator' });
  const o = await as('op@accessrank.test', op.password);
  assert.deepEqual((await o.get('/api/portal/label-review')).body.on, []);
  assert.equal((await o.get(`/api/portal/labels?as=${acme.id}`)).status, 404);
  assert.equal((await o.get(`/api/portal/label-review/changes/${changeId}`)).status, 404);
});
