import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The quick way in: list a store's photos, let Claude mark the ones that look like labels, let a person
 * confirm, and read only those, with Claude and the free reader side by side. Claude is played by a
 * stand-in here, so nothing leaves the machine and no key is needed.
 */

process.env.NODE_ENV = 'test';
process.env.SCAN_ALLOW_PRIVATE = '1';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.PORTAL_ADMIN_EMAIL = 'Team@Accessrank.test';
process.env.PORTAL_ADMIN_PASSWORD = 'admin-password-for-tests';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_PORTAL_LOGIN_BURST_PER_MIN = '5000';
delete process.env.ANTHROPIC_API_KEY;

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
const { SESSION_COOKIE } = await import('../../server/lib/portal.js');
const { closeOcr, mergeAi, parsePanel, chooseSources } = await import('../../server/lib/nutrition.js');
const { _setAiFetchForTests, aiEnabled } = await import('../../server/lib/nutrition-ai.js');
const { closeBrowser } = await import('../../server/lib/browser.js');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'nutrition');

let server; let base; let shop; let shopUrl; const asked = [];
/** What the stand-in answers. mode: 'ok' | 'refused'. */
let mode = 'ok';
/** True makes the stand-in refuse a forced tool. */
let noForce = false;
/** The name the stand-in says is printed on a label. */
let labelSays = '';
const claude = async (url, options) => {
  const body = JSON.parse(options.body);
  asked.push({ url, key: options.headers['x-api-key'] ?? options.headers.authorization, tool: body.tools?.[0]?.name ?? '', model: body.model, images: Array.isArray(body.messages[0].content) ? body.messages[0].content.filter((b) => b.type === 'image').length : 0 });
  const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
  if (mode === 'bearer-only' && !options.headers.authorization) return reply(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
  if (mode === 'refused') return reply(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
  if (!body.tools) return reply(200, { content: [{ type: 'text', text: 'ok' }] });
  // Some models refuse a forced tool, as the real service did on the first live read.
  if (noForce && body.tool_choice?.type !== 'auto') return reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } });
  if (body.tools[0].name === 'report_ok') return reply(200, { content: [{ type: 'tool_use', name: 'report_ok', input: { ok: true } }] });
  if (body.tools[0].name === 'report_photos') {
    // Three photos, in the store's order: a plain photo, a label, and a label the stand-in "misses".
    return reply(200, { content: [{ type: 'tool_use', name: 'report_photos', input: { photos: [{ photo: 1, nutrition_facts: false, ingredients: false }, { photo: 2, nutrition_facts: true, ingredients: true }, { photo: 3, nutrition_facts: false, ingredients: false }] } }] });
  }
  return reply(200, { content: [{ type: 'tool_use', name: 'record_label', input: {
    has_nutrition_facts: true, has_ingredients: true, name_on_label: labelSays, serving_size: '1 can (120g)', servings_per_container: '1', calories: 210,
    nutrients: [{ nutrient: 'totalFat', amount: 12, unit: 'g', daily_value: 15 }, { nutrient: 'sodium', amount: 460, unit: 'mg', daily_value: 20 }, { nutrient: 'totalCarbohydrate', amount: 6, unit: 'g', daily_value: 2 }, { nutrient: 'protein', amount: 19, unit: 'g', daily_value: null }, { nutrient: 'not-a-nutrient', amount: 1, unit: 'g' }],
    ingredients: 'Ingredients: Wild tuna, olive oil, potatoes*, sea salt. *Organic', contains: 'Fish (Tuna)', may_contain: 'sesame', hard_to_read: ['Sodium amount'],
  } }] });
};

before(async () => {
  _setStoreForTests(await MemoryStore.create());
  _setAiFetchForTests(claude);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  shop = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const src = (n) => `http://127.0.0.1:${shop.address().port}/img/${n}`;
    if (u.pathname === '/products.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ products: [
        { title: 'Provence Nicoise', handle: 'provence-nicoise', images: [{ src: src('not-a-label.jpg') }, { src: src('label-tabular.jpg') }] },
        { title: 'Variety Pack', handle: 'variety-pack', images: [{ src: src('label-tabular.jpg') }, { src: src('label-columns.jpg') }] },
      ] }));
    }
    const m = u.pathname.match(/^\/img\/([\w.-]+)$/);
    if (m && fs.existsSync(path.join(dir, m[1]))) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(path.join(dir, m[1]))); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => shop.listen(0, '127.0.0.1', r));
  shopUrl = `http://127.0.0.1:${shop.address().port}`;
});

after(async () => {
  _setAiFetchForTests(null);
  delete process.env.ANTHROPIC_API_KEY;
  await closeOcr(); await closeBrowser();
  await new Promise((r) => shop.close(r));
  await new Promise((r) => server.close(r));
});

function browser() {
  let cookie = '';
  const call = async (method, pathname, json) => {
    const res = await fetch(base + pathname, { method, redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.52', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined });
    for (const set of res.headers.getSetCookie()) { const [pair] = set.split(';'); if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair; }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : type.startsWith('image/') ? Buffer.from(await res.arrayBuffer()) : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, j) => call('POST', p, j ?? {}) };
}
const signIn = async () => { const team = browser(); assert.equal((await team.post('/api/portal/login', { email: 'team@accessrank.test', password: 'admin-password-for-tests' })).status, 200); return team; };
const finish = async (team, kind, id) => { for (let i = 0; i < 600; i++) { const r = await team.get(`/api/portal/nutrition/${kind}s/${id}`); assert.equal(r.status, 200); if (r.body[kind].status !== 'running') return r.body[kind]; await new Promise((r2) => setTimeout(r2, 250)); } throw new Error('never finished'); };

test('two readings are put together: Claude first, the free reader as a second opinion', () => {
  const free = parsePanel(['Nutrition Facts\nServing size 1 oz (28g)\nCalories 160\nTotal Fat 13g 17%\nSodium 140mg 6%\nTotal Carbohydrate 7g 3%\nDietary Fiber 2g 7%\nProtein 7g\nINGREDIENTS: Sunflower Seeds, Pumpkin Seeds, Maple Syrup, Ohve Oil.']);
  const ai = { servingSize: '1 oz (28g)', servingsPerContainer: 'About 6', calories: 160, nutrients: [{ key: 'totalFat', amount: 13, unit: 'g', lessThan: false, dailyValue: 17 }, { key: 'sodium', amount: 110, unit: 'mg', lessThan: false, dailyValue: 5 }, { key: 'totalCarbohydrate', amount: 7, unit: 'g', lessThan: false, dailyValue: 3 }, { key: 'protein', amount: 7, unit: 'g', lessThan: false, dailyValue: null }], ingredients: 'Sunflower Seeds, Pumpkin Seeds, Maple Syrup, Olive Oil.', contains: '', mayContain: 'sesame', hardToRead: [] };
  const { content, panel } = mergeAi(free, ai);
  assert.equal(content.servingsPerContainer, 'About 6');
  assert.equal(content.nutrients.find((r) => r.key === 'sodium').amount, 110, "Claude's value is the one shown");
  assert.ok(content.nutrients.find((r) => r.key === 'dietaryFiber'), 'a line only the free reader found is kept');
  assert.match(content.ingredients, /Olive Oil\. May contain sesame$/);
  const flags = panel.flags.join('\n');
  assert.match(flags, /two readings disagree on Sodium \(110mg, 5% and 140mg, 6%\)/);
  assert.match(flags, /only one of the two readings: Dietary Fiber/);
  assert.match(flags, /ingredients differ on: "olive"/);
  assert.match(flags, /May contain sesame/);
  assert.doesNotMatch(flags, /Total Fat|Calories \(/, 'values both readers agree on are not flagged');
});

test('several photos of one product: each piece from the best photo, disagreements listed, other labels left out', () => {
  const row = (k, a, d) => ({ key: k, amount: a, unit: k === 'sodium' ? 'mg' : 'g', lessThan: false, dailyValue: d });
  const facts = (sodium, extra = {}) => ({ servingSize: '1 oz (28g)', servingsPerContainer: '', calories: 160, nutrients: [row('totalFat', 13, 17), row('sodium', sodium, sodium === 140 ? 6 : 5), row('totalCarbohydrate', 7, 3), row('protein', 7, null)], ingredients: '', contains: '', ...extra });
  const parts = [
    { id: 'a', label: 'photo 2', status: 'pending', readers: 1, labelName: '', content: facts(140, { ingredients: 'Sunflower Seeds, Ohve Oil' }) },
    { id: 'b', label: 'photo 3', status: 'pending', readers: 2, labelName: 'Sea Salt Seed Crackers', content: facts(110) },
    { id: 'c', label: 'photo 5', status: 'pending', readers: 2, labelName: 'Sea Salt Crackers', content: { ...facts(110, { servingsPerContainer: 'About 5', ingredients: 'Sunflower Seeds, Olive Oil, Sea Salt', contains: 'Sesame' }), nutrients: [] } },
    { id: 'd', label: 'photo 8', status: 'pending', readers: 2, labelName: 'Rosemary Seed Crackers', content: facts(105, { ingredients: 'Seeds, Rosemary' }) },
  ];
  const others = ['Top Seedz Rosemary Seed Crackers', 'Top Seedz Cumin Seed Crackers', 'Top Seedz Never Be Board Pack'];
  const r = chooseSources(parts, { product: 'Top Seedz Sea Salt Seed Crackers', others });
  assert.deepEqual(r.from, { nutrition: 'b', ingredients: 'c', contains: 'c' }, "Claude's readings are preferred over the free reader's");
  assert.equal(r.content.nutrients.find((x) => x.key === 'sodium').amount, 110);
  assert.equal(r.content.ingredients, 'Sunflower Seeds, Olive Oil, Sea Salt');
  assert.equal(r.content.servingsPerContainer, '', 'photo 5 has no nutrition lines, so it cannot lend its servings');
  assert.deepEqual(r.strays.map((x) => [x.id, x.product]), [['d', 'Top Seedz Rosemary Seed Crackers']]);
  const flags = r.flags.join('\n');
  assert.match(flags, /Photo 2 disagrees with photo 3 on Sodium\. Photo 3 is the one used here because Claude read it/);
  assert.match(flags, /Photo 2 gives a different ingredient list from photo 5/);
  assert.match(flags, /Left out: photo 8 \(its label says “Rosemary Seed Crackers”\)/);
  // An approved reading outranks everything.
  const approved = chooseSources(parts.map((p) => (p.id === 'a' ? { ...p, status: 'approved' } : p)), { product: 'Top Seedz Sea Salt Seed Crackers', others });
  assert.equal(approved.from.nutrition, 'a'); assert.equal(approved.from.ingredients, 'a');
  // A pack: every photo names another product.
  const pack = chooseSources([parts[3], { ...parts[1], id: 'e', labelName: 'Cumin Seed Crackers' }], { product: 'Top Seedz Never Be Board Pack', others: ['Top Seedz Rosemary Seed Crackers', 'Top Seedz Cumin Seed Crackers', 'Top Seedz Sea Salt Seed Crackers'] });
  assert.equal(pack.content, null);
  assert.deepEqual(pack.pack, ['Top Seedz Rosemary Seed Crackers', 'Top Seedz Cumin Seed Crackers']);
});

test('without a key: photos are listed and marked from their file names only', async () => {
  assert.equal(aiEnabled(), false);
  const team = await signIn();
  assert.equal((await team.get('/api/portal/nutrition')).body.ai, false);
  const anon = browser();
  assert.equal((await anon.post('/api/portal/nutrition/finds', { url: shopUrl })).status, 401);
  const started = await team.post('/api/portal/nutrition/finds', { url: shopUrl });
  assert.equal(started.status, 202);
  const find = await finish(team, 'find', started.body.find.id);
  assert.equal(find.status, 'done'); assert.equal(find.ai, false);
  assert.equal(find.photos.length, 3, 'a photo used on two products is listed once');
  assert.deepEqual(find.products.map((p) => p.photos), [[0, 1], [2]]);
  assert.ok(find.photos.every((ph) => ph.picked && !ph.looked), 'every file name here says "label"');
  assert.equal(asked.length, 0, 'nothing was sent anywhere');
  assert.ok(!JSON.stringify(find).includes('/img/'), "the store's photo addresses stay on the server");
});

test('with a key: Claude marks the labels, a person corrects the choice, and only those photos are read', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real'; mode = 'ok'; asked.length = 0;
  const team = await signIn();
  assert.equal((await team.get('/api/portal/nutrition')).body.ai, true);
  const find = await finish(team, 'find', (await team.post('/api/portal/nutrition/finds', { url: shopUrl })).body.find.id);
  assert.equal(find.ai, true);
  assert.deepEqual(find.photos.map((ph) => ph.picked), [false, true, false]);
  assert.deepEqual(asked.map((a) => [a.url, a.key, a.tool, a.images]), [['https://api.anthropic.com/v1/messages', 'test-key-not-real', 'report_photos', 3]]);
  assert.ok(!JSON.stringify(find).includes('test-key'), 'the key never comes back');

  const thumb = await team.get(`/api/portal/nutrition/finds/${find.id}/photos/1`);
  assert.equal(thumb.status, 200); assert.match(thumb.headers.get('content-type'), /^image\//);
  assert.equal((await team.get(`/api/portal/nutrition/finds/${find.id}/photos/9`)).status, 404);

  assert.equal((await team.post('/api/portal/nutrition/scans', { find: find.id, photos: [] })).status, 400);
  assert.equal((await team.post('/api/portal/nutrition/scans', { find: 'nope', photos: [1] })).status, 404);
  // The person keeps photo 1 and adds photo 2, which the stand-in missed.
  const started = await team.post('/api/portal/nutrition/scans', { find: find.id, photos: [1, 2, 2, 77] });
  assert.equal(started.status, 202);
  const scan = await finish(team, 'scan', started.body.scan.id);
  assert.equal(scan.status, 'done'); assert.equal(scan.chosen, true);
  assert.equal(scan.total, 2); assert.equal(scan.saved, 2); assert.equal(scan.aiError, '');
  assert.equal(asked.filter((a) => a.tool === 'record_label').length, 2);

  const list = (await team.get('/api/portal/nutrition')).body.panels;
  assert.deepEqual(list.map((p) => p.product).sort(), ['Provence Nicoise', 'Variety Pack']);
  const panel = (await team.get(`/api/portal/nutrition/panels/${list.find((p) => p.product === 'Provence Nicoise').id}`)).body.panel;
  assert.equal(panel.status, 'pending', 'still waits for a person');
  assert.equal(panel.content.calories, 210);
  assert.equal(panel.content.servingSize, '1 can (120g)');
  assert.equal(panel.content.nutrients.find((r) => r.key === 'sodium').amount, 460);
  assert.match(panel.content.ingredients, /^Wild tuna, olive oil, potatoes\*, sea salt\. \*Organic\. May contain sesame$/);
  assert.equal(panel.content.contains, 'Fish (Tuna)');
  assert.match(panel.readFlags.join('\n'), /hard to read in the photo: Sodium amount/);
  assert.ok(panel.readings.length > 0, "the free reader's text is kept as the second witness");
  assert.equal(panel.labelName, '', 'no name was read on this label');
  assert.equal(scan.reviews, 0, 'one label photo per product: nothing to put together');

  // Read a second photo of the same product: the two are put together as one review, ready to open.
  labelSays = 'Provence Nicoise';
  const again = await finish(team, 'scan', (await team.post('/api/portal/nutrition/scans', { find: find.id, photos: [0] })).body.scan.id);
  labelSays = '';
  assert.equal(again.aiError, ''); assert.equal(again.aiEmpty, 0);
  assert.equal(again.saved, 1); assert.equal(again.reviews, 1); assert.deepEqual(again.packs, []);
  const after = (await team.get('/api/portal/nutrition')).body.panels;
  const review = after.find((p) => p.source === 'assembled');
  assert.equal(review.product, 'Provence Nicoise'); assert.equal(review.status, 'pending');
  const opened = (await team.get(`/api/portal/nutrition/panels/${review.id}`)).body.panel;
  assert.equal(opened.content.calories, 210);
  assert.equal(opened.photos.length, 2);
  assert.deepEqual(opened.photos.map((ph) => ph.label), ['photo 1 (label says “Provence Nicoise”)', 'photo 2']);
  assert.ok(opened.from.nutrition && opened.from.ingredients);
});

test('if Claude refuses the key, the work carries on with the free reader and says so', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real'; mode = 'refused'; asked.length = 0;
  _setStoreForTests(await MemoryStore.create());
  const team = await signIn();
  const find = await finish(team, 'find', (await team.post('/api/portal/nutrition/finds', { url: shopUrl })).body.find.id);
  assert.equal(find.status, 'done'); assert.equal(find.ai, false);
  assert.match(find.aiError, /the API key was refused/);
  assert.ok(!find.aiError.includes('test-key'));
  const scan = await finish(team, 'scan', (await team.post('/api/portal/nutrition/scans', { find: find.id, photos: [1] })).body.scan.id);
  assert.equal(scan.status, 'done'); assert.equal(scan.saved, 1);
  assert.match(scan.aiError, /the API key was refused/);
  const list = (await team.get('/api/portal/nutrition')).body.panels;
  assert.equal(list.length, 1);
  assert.ok(list[0].hasNutrition, 'the free reader still read the label');
});

test('"Check Claude" says what each model answered, and why when it fails', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real'; mode = 'refused';
  const team = await signIn();
  const anon = browser();
  assert.equal((await anon.post('/api/portal/nutrition/ai-check')).status, 401);
  const bad = (await team.post('/api/portal/nutrition/ai-check')).body.check;
  assert.equal(bad.models.length, 2);
  assert.ok(bad.models.every((m) => !m.ok && m.status === 401 && /authentication_error: invalid x-api-key/.test(m.error)));
  assert.ok(!JSON.stringify(bad).includes('test-key'));
  assert.deepEqual(bad.key, { kind: 'not a Claude key (it does not start with sk-ant-)', length: 17, tidied: false, spaces: false });
  // A key pasted with quotes and a trailing space is tidied, and a key the service only takes as a Bearer token still works.
  process.env.ANTHROPIC_API_KEY = " 'sk-ant-usr-abc123' "; mode = 'bearer-only'; _setAiFetchForTests(claude); asked.length = 0;
  const good = (await team.post('/api/portal/nutrition/ai-check')).body.check;
  assert.ok(good.models.every((m) => m.ok), JSON.stringify(good.models));
  assert.equal(good.sentAs, 'Authorization: Bearer');
  assert.deepEqual(good.key, { kind: 'sk-ant-usr', length: 17, tidied: true, spaces: false });
  assert.deepEqual(asked.map((a) => a.key), ['sk-ant-usr-abc123', ...Array(4).fill('Bearer sk-ant-usr-abc123')]);
  assert.deepEqual(asked.map((a) => a.tool), ['', '', 'report_ok', '', 'report_ok'], 'each model is also asked through a tool, the way labels are read');
  assert.ok(!JSON.stringify(good).includes('abc123'));
  mode = 'ok'; _setAiFetchForTests(claude);
  delete process.env.ANTHROPIC_API_KEY;
  assert.deepEqual((await team.post('/api/portal/nutrition/ai-check')).body.check, { enabled: false, off: false, models: [] });
});

test('a model that refuses a forced tool is asked again without forcing, and still reads the label', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real'; mode = 'ok'; noForce = true; _setAiFetchForTests(claude); asked.length = 0;
  try {
    const team = await signIn();
    const check = (await team.post('/api/portal/nutrition/ai-check')).body.check;
    assert.ok(check.models.every((m) => m.ok && m.tool === 'auto'), JSON.stringify(check.models));
    const { readLabel } = await import('../../server/lib/nutrition-ai.js');
    const { readFile } = await import('node:fs/promises');
    const buffer = await readFile(new URL('../fixtures/nutrition/label-columns.jpg', import.meta.url));
    asked.length = 0;
    const out = await readLabel({ buffer, type: 'image/jpeg' }, [{ key: 'totalFat', label: 'Total Fat' }, { key: 'sodium', label: 'Sodium' }]);
    assert.equal(out.calories, 210);
    assert.equal(asked.length, 1, 'once a model has refused, it is not forced again');
  } finally { noForce = false; _setAiFetchForTests(claude); delete process.env.ANTHROPIC_API_KEY; }
});

test('a label kept outside the photo gallery (in a tab or pop-up) is found in the product page', async () => {
  const { _labelImagesInDataForTests: inData } = await import('../../server/lib/nutrition.js');
  // As a real store's page holds it: escaped, inside a block of page data, not shown until a tab is opened.
  const graza = '<script type="application/json">{"ingredients": "\\u003cp\\u003e\\u003cstrong\\u003eINGREDIENTS\\u003c\\/strong\\u003e: POTATOES.\\u003c\\/p\\u003e" ,"nutrition": &quot;\\n\\u003cimg src=\\&quot;\\/\\/www.shop.test\\/cdn\\/shop\\/files\\/Nutrition-Facts_Classic.png?v=1778483297\\u0026amp;width=800\\&quot; alt=\\&quot;\\&quot;\\u003e&quot;}</script><img src="//www.shop.test/cdn/shop/files/hero.jpg"><img src="//www.shop.test/cdn/shop/files/logo.png">';
  assert.deepEqual(inData(graza, 'https://www.shop.test/products/chips').map((c) => c.src), ['https://www.shop.test/cdn/shop/files/Nutrition-Facts_Classic.png?v=1778483297']);

  delete process.env.ANTHROPIC_API_KEY;
  const dir2 = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'fixtures', 'nutrition');
  const store2 = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const port = store2.address().port;
    if (u.pathname === '/products.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ products: [{ title: 'Sea Salt Chips', handle: 'chips', images: [{ src: `http://127.0.0.1:${port}/img/not-a-label.jpg` }] }] })); }
    // The panel's file name says nothing; the words before it do.
    if (u.pathname === '/products/chips') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(`<html><body><img src="/img/not-a-label.jpg"><script type="application/json">{"nutrition": "\\n\\u003cimg src=\\"\\/\\/127.0.0.1:${port}\\/img\\/label-columns.jpg?v=3\\u0026amp;width=800\\"\\u003e"}</script></body></html>`); }
    const m = u.pathname.match(/^\/img\/([\w.-]+)$/);
    if (m && fs.existsSync(path.join(dir2, m[1]))) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(path.join(dir2, m[1]))); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => store2.listen(0, '127.0.0.1', r));
  try {
    const team = await signIn();
    const find = await finish(team, 'find', (await team.post('/api/portal/nutrition/finds', { url: `http://127.0.0.1:${store2.address().port}` })).body.find.id);
    assert.deepEqual(find.photos.map((ph) => [ph.position, ph.fromPage, ph.picked]), [[1, false, true], [2, true, true]], 'the page image is listed after the gallery and marked (with no key, both are marked from their file names)');
    assert.equal(find.fromPages, 1);
    const scan = await finish(team, 'scan', (await team.post('/api/portal/nutrition/scans', { find: find.id, photos: [1] })).body.scan.id);
    assert.equal(scan.saved, 1);
    const row = (await team.get('/api/portal/nutrition')).body.panels.find((p) => p.product === 'Sea Salt Chips');
    assert.equal(row.label, 'page image 2');
    assert.ok(row.hasNutrition);
  } finally { await new Promise((r) => store2.close(r)); }
});

test('a page with a flavour switcher holds its sister products’ labels too: each label goes to the page that lists it first', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const store3 = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const port = store3.address().port; const at = (n) => `http://127.0.0.1:${port}/img/${n}`;
    if (u.pathname === '/products.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ products: [
      { title: 'Classic Chips', handle: 'classic', images: [{ src: at('bag-classic.jpg') }] }, { title: 'Vinegar Chips', handle: 'vinegar', images: [{ src: at('bag-vinegar.jpg') }] }] })); }
    const page = (first, second) => `<html><body><script type="application/json">{"flavours":[{"nutrition":"\\u003cimg src=\\"${at(first).replace(/\//g, '\\/')}\\"\\u003e"},{"nutrition":"\\u003cimg src=\\"${at(second).replace(/\//g, '\\/')}\\"\\u003e"}]}</script></body></html>`;
    if (u.pathname === '/products/classic') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page('Nutrition-Facts_Classic.jpg', 'Nutrition-Facts_Vinegar.jpg')); }
    if (u.pathname === '/products/vinegar') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page('Nutrition-Facts_Vinegar.jpg', 'Nutrition-Facts_Classic.jpg')); }
    if (/^\/img\//.test(u.pathname)) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(path.join(dir, /Nutrition/.test(u.pathname) ? 'label-columns.jpg' : 'not-a-label.jpg'))); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => store3.listen(0, '127.0.0.1', r));
  try {
    const team = await signIn();
    const find = await finish(team, 'find', (await team.post('/api/portal/nutrition/finds', { url: `http://127.0.0.1:${store3.address().port}` })).body.find.id);
    const shown = find.products.map((p) => [p.title, p.photos.map((n) => find.photos[n].fromPage ? 'page' : 'gallery')]);
    assert.deepEqual(shown, [['Classic Chips', ['gallery', 'page']], ['Vinegar Chips', ['gallery', 'page']]]);
    assert.equal(find.fromPages, 2);
  } finally { await new Promise((r) => store3.close(r)); }
});

test('every line of a label is kept: voluntary nutrients have a row, and anything without one is named (Joon, Dec 2026)', async () => {
  const { toContent, cleanContent, checkContent, storePanel, panelHtml } = await import('../../server/lib/nutrition.js');
  const { readLabel } = await import('../../server/lib/nutrition-ai.js');
  const { NUTRIENT_LIST } = await import('../../server/lib/nutrition.js');
  // The free reader: the label's own text.
  const read = parsePanel(['Nutrition Facts\nAbout 2.5 Servings Per Container\nServing Size 1/2 Cup with shells (28g without shells)\nCalories 180\nTotal Fat 12g 16%\nSaturated Fat 1.5g 8%\nPolyunsaturated Fat 4g\nMonounsaturated Fat 6g\nTrans Fat 0g\nCholesterol 0mg 0%\nSodium 240mg 11%\nTotal Carbohydrate 8g 3%\nDietary Fiber 3g 11%\nSoluble Fiber 1g\nTotal Sugars 2g\nIncludes 0g Added Sugars 0%\nProtein 6g 10%\nVit. D 0mcg 0% Calcium 30mg 2%\nIron 1.2mg 6% Potas. 300mg 6%\nMagnesium 32mg 8%\nCopper 0.25mg 30%']);
  const got = (k) => read.nutrients.find((r) => r.key === k);
  assert.deepEqual([got('magnesium').amount, got('magnesium').dailyValue, got('magnesium').check], [32, 8, 'ok']);
  assert.deepEqual([got('copper').amount, got('copper').check], [0.25, 'ok']);
  assert.deepEqual([got('saturatedFat').amount, got('polyunsaturatedFat').amount, got('dietaryFiber').amount, got('solubleFiber').amount], [1.5, 4, 3, 1], 'the longer names never land on the shorter ones');
  // Saved, checked, and sent on with the rest.
  const c = cleanContent(toContent(read)); assert.equal(c.nutrients.find((r) => r.key === 'copper').amount, 0.25);
  assert.equal(checkContent(c).rows.find((r) => r.key === 'magnesium').check, 'ok');
  assert.ok(storePanel(c).rows.some((r) => r.label === 'Magnesium' && r.amount === '32mg' && r.dv === '8%' && !r.bold)); assert.match(panelHtml(c), /Magnesium<\/th><td>32mg<\/td><td>8%/);
  assert.ok(!checkContent({ ...c, nutrients: c.nutrients.filter((r) => r.key !== 'magnesium') }).flags.some((f) => /Magnesium/.test(f)), 'a label without one is not told it is missing');
  // Claude: a listed nutrient goes in its row; one the form doesn't know is named, never dropped.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'; let sent = '';
  _setAiFetchForTests(async (url, options) => { sent = options.body; return { ok: true, status: 200, json: async () => ({ content: [{ type: 'tool_use', name: 'record_label', input: { has_nutrition_facts: true, has_ingredients: false, calories: 180, nutrients: [{ nutrient: 'totalFat', amount: 12, unit: 'g', daily_value: 16 }, { nutrient: 'sodium', amount: 240, unit: 'mg', daily_value: 11 }, { nutrient: 'magnesium', amount: 32, unit: 'mg', daily_value: 8 }, { nutrient: 'Caffeine', amount: 40, unit: 'mg' }], other_lines: ['Omega-3 Fatty Acids 320mg'] } }] }) }; });
  try {
    const ai = await readLabel({ buffer: Buffer.from('x'), type: 'image/png' }, NUTRIENT_LIST);
    assert.doesNotMatch(sent, /Skip lines/); assert.deepEqual(ai.otherLines, ['Omega-3 Fatty Acids 320mg', 'Caffeine 40mg']);
    const { content, panel } = mergeAi({ ...read, nutrients: [] }, ai);
    assert.equal(content.nutrients.find((r) => r.key === 'magnesium').amount, 32); assert.ok(panel.flags.some((f) => /"Omega-3 Fatty Acids 320mg", "Caffeine 40mg", which this form has no row for/.test(f)));
    const part = { id: 'a', label: 'photo 1', status: 'pending', content, labelName: '', readers: 2, unplaced: panel.unplaced };
    assert.ok(chooseSources([part, { ...part, id: 'b', label: 'photo 2' }], { product: 'Nuts' }).flags.some((f) => /has no row for/.test(f)), 'the product review says so too');
  } finally { _setAiFetchForTests(claude); delete process.env.ANTHROPIC_API_KEY; }
});

test('one product scanned, or a store that stops answering: each flavour’s label still goes to its own product (Graza, Dec 2026)', async () => {
  delete process.env.ANTHROPIC_API_KEY; let refuse = false;
  const flavours = [['Hot \'n Sweet Olive Oil Potato Chips', 'hot', 'Hot-n-Sweet'], ['Zesty Caesar Olive Oil Potato Chips', 'caesar', 'Zesty-Caesar'], ['Sea Salt & Vinegar Olive Oil Potato Chips', 'vinegar', 'Salt-Vinegar'], ['Classic Sea Salt Olive Oil Potato Chips', 'potato-chips', 'Classic']];
  const shop4 = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const at = (n) => `http://127.0.0.1:${shop4.address().port}/img/${n}`;
    if (u.pathname === '/products.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ products: flavours.map(([title, handle]) => ({ title, handle, images: [{ src: at(`bag-${handle}.jpg`) }] })) })); }
    if (/^\/products\//.test(u.pathname)) {
      if (refuse && !/potato-chips/.test(u.pathname)) { res.writeHead(u.pathname.endsWith('hot') ? 429 : 404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      const here = flavours.find((f) => u.pathname.endsWith(f[1])); const order = [here, ...flavours.filter((f) => f !== here)];
      return res.end(`<html><body><script type="application/json">[${order.map((f) => `"${at(`Nutrition-Facts_${f[2]}.png`).replace(/\//g, '\\/')}"`).join(',')}]</script></body></html>`);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => shop4.listen(0, '127.0.0.1', r)); const root = `http://127.0.0.1:${shop4.address().port}`;
  try {
    const { findLabelPhotos } = await import('../../server/lib/nutrition.js');
    const labels = async (url, o) => Object.fromEntries((await findLabelPhotos(url, { pagePauseMs: 0, ...o })).photos.filter((p) => p.fromPage).map((p) => [p.src.split('_').pop(), [p.handle, p.productUrl.split('/').pop()].join(' ')]).sort());
    const right = { 'Classic.png': 'potato-chips potato-chips', 'Hot-n-Sweet.png': 'hot hot', 'Salt-Vinegar.png': 'vinegar vinegar', 'Zesty-Caesar.png': 'caesar caesar' };
    assert.deepEqual(await labels(root), right, 'the whole store');
    assert.deepEqual(await labels(root, { product: 'potato-chips' }), right, 'one product');
    assert.deepEqual(await labels(`${root}/products/potato-chips`), right, 'one product page’s address');
    const one = await findLabelPhotos(`${root}/products/potato-chips`, { pagePauseMs: 0 }); assert.equal(one.photos.filter((p) => !p.fromPage).length, 1, 'only that product’s own gallery is listed'); assert.equal(one.pagesRead, 1);
    refuse = true; assert.deepEqual(await labels(root), right, 'when only one page could be read');
  } finally { await new Promise((r) => shop4.close(r)); }
});

test('a scan or list lost in a restart is said at once; one the server never knew keeps the old answer', async () => {
  const team = await signIn(); const gone = '00000000-0000-4000-8000-000000000000';
  for (const kind of ['scans', 'finds']) {
    const before = await team.get(`/api/portal/nutrition/${kind}/${gone}?began=2026-12-15T10:00:00.000Z`.replace('2026-12-15T10:00:00.000Z', new Date(Date.now() - 86400000).toISOString()));
    assert.deepEqual([before.status, before.body.code], [410, 'restarted']); assert.match(before.body.error, /The site restarted/);
    assert.equal((await team.get(`/api/portal/nutrition/${kind}/${gone}?began=${new Date().toISOString()}`)).status, 404); assert.equal((await team.get(`/api/portal/nutrition/${kind}/${gone}`)).status, 404);
  }
});
