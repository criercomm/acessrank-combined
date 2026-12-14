import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * Products whose information is scattered: nutrition facts in one photo, ingredients in another or only in
 * the page text. The Nutrition tab shows each product's pieces and where they come from, lets an operator
 * add text that isn't in any photo, and accepts a nutrient the label gives only as a percentage.
 */

process.env.NODE_ENV = 'test';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.PORTAL_ADMIN_EMAIL = 'Team@Accessrank.test';
process.env.PORTAL_ADMIN_PASSWORD = 'admin-password-for-tests';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_PORTAL_LOGIN_BURST_PER_MIN = '5000';

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
const { SESSION_COOKIE } = await import('../../server/lib/portal.js');
const { nutritionRepo } = await import('../../server/lib/nutrition-store.js');

let server; let base; let store;
before(async () => {
  store = await MemoryStore.create();
  _setStoreForTests(store);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

let cookie = '';
const call = async (method, pathname, json) => {
  const res = await fetch(base + pathname, { method, redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.60', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined });
  for (const set of res.headers.getSetCookie()) { const [pair] = set.split(';'); if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair; }
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
};
const N = '/api/portal/nutrition';
const S = 'https://seeds.example';
const facts = { servingSize: '30g (about 10 crackers)', servingsPerContainer: '5', calories: 150, nutrients: [
  { key: 'totalFat', amount: 11, unit: 'g', lessThan: false, dailyValue: 14 }, { key: 'totalCarbohydrate', amount: 8, unit: 'g', lessThan: false, dailyValue: 3 },
  { key: 'protein', amount: 6, unit: 'g', lessThan: false, dailyValue: null }], ingredients: '', contains: '' };
const read = (product, handle, n, content) => ({ store: S, product, handle, productUrl: `${S}/products/${handle}`, imageUrl: `${S}/img/${handle}-${n}.jpg`, position: n, ocrConfidence: 90, read: { panel: { flags: [] }, readings: [] }, content });
const approve = async (id) => assert.equal((await call('POST', `${N}/panels/${id}/approve`, { confirmed: true })).status, 200);

test('a product is assembled from a photo and from text that is not in any photo', async () => {
  assert.equal((await call('POST', '/api/portal/login', { email: 'team@accessrank.test', password: 'admin-password-for-tests' })).status, 200);
  const repo = nutritionRepo(store);
  const photo = await repo.saveRead(read('Cumin Crackers', 'cumin', 8, facts));

  let p = (await call('GET', `${N}/products?store=${encodeURIComponent(S)}`)).body.products[0];
  assert.deepEqual([p.product, p.nutrition.state, p.ingredients.state, p.contains.state], ['Cumin Crackers', 'pending', 'missing', 'missing']);
  assert.equal(p.nutrition.from[0].label, 'photo 8');
  await approve(photo);

  // The ingredients are only in the page text: add them as text, which is reviewed like a photo.
  assert.equal((await call('POST', `${N}/panels`, { like: p.likeId })).body.code, 'source_required');
  assert.equal((await call('POST', `${N}/panels`, { like: 'nope', source: 'page' })).body.code, 'product_required');
  const text = (await call('POST', `${N}/panels`, { like: p.likeId, source: 'page' })).body.panel;
  assert.deepEqual([text.status, text.source, text.label, text.product, text.handle], ['pending', 'page', 'text from the product page', 'Cumin Crackers', 'cumin']);
  assert.equal((await call('GET', `${N}/panels/${text.id}/photo`)).body.code, 'no_photo');
  assert.equal((await call('POST', `${N}/panels/${text.id}/approve`, { confirmed: true })).body.code, 'empty');
  const saved = await call('PUT', `${N}/panels/${text.id}`, { content: { nutrients: [], ingredients: 'Sunflower seeds, sesame seeds, cumin, sea salt', contains: 'Sesame' }, note: '' });
  assert.equal(saved.status, 200);
  assert.match((await call('POST', `${N}/panels/${text.id}/approve`, {})).body.error, /where it came from/);
  await approve(text.id);

  p = (await call('GET', `${N}/products?store=${encodeURIComponent(S)}`)).body.products[0];
  assert.deepEqual([p.nutrition.state, p.ingredients.state, p.contains.state], ['approved', 'approved', 'approved']);
  assert.deepEqual([p.nutrition.from[0].label, p.ingredients.from[0].label], ['photo 8', 'text from the product page']);

  // The batch for the store carries both pieces as one product.
  const batch = (await call('GET', `${N}/batch?store=${encodeURIComponent(S)}`)).body.products[0];
  assert.deepEqual([batch.hasNutrition, batch.hasIngredients, batch.problems.length, batch.photos, batch.sources], [true, true, 0, [8], ['text from the product page', 'photo 8']]);
});

test('a nutrient the label gives only as a percentage can be saved, checked and sent', async () => {
  const repo = nutritionRepo(store);
  const id = await repo.saveRead(read('Plain Sardines', 'sardines', 4, facts));
  const refused = await call('PUT', `${N}/panels/${id}`, { content: { ...facts, nutrients: [...facts.nutrients, { key: 'calcium', amount: '', unit: 'mg', dailyValue: '' }] }, note: '' });
  assert.equal(refused.body.code, 'bad_value');
  assert.match(refused.body.error, /only a percentage/);
  const saved = (await call('PUT', `${N}/panels/${id}`, { content: { ...facts, nutrients: [...facts.nutrients, { key: 'calcium', amount: '', unit: 'mg', dailyValue: '45' }] }, note: '' })).body.panel;
  const calcium = saved.checks.rows.find((r) => r.key === 'calcium');
  assert.deepEqual([calcium.amount, calcium.dailyValue, calcium.check], [null, 45, 'unverified']);
  assert.match(calcium.note, /only a percentage/);
  await approve(id);
  const out = (await call('POST', `${N}/batch`, { store: S, how: 'file', only: 'all' })).body;
  const sent = out.file.products.find((x) => x.handle === 'sardines').value.rows.find((r) => r.label === 'Calcium');
  assert.deepEqual([sent.amount, sent.dv], ['', '45%']);
});

test('two approved sources for the same piece are shown as a conflict, not merged', async () => {
  const repo = nutritionRepo(store);
  const a = await repo.saveRead(read('Seed Mix', 'mix', 2, facts));
  const b = await repo.saveRead(read('Seed Mix', 'mix', 5, { ...facts, calories: 160 }));
  await approve(a); await approve(b);
  const p = (await call('GET', `${N}/products?store=${encodeURIComponent(S)}`)).body.products.find((x) => x.handle === 'mix');
  assert.equal(p.nutrition.state, 'conflict');
  assert.deepEqual(p.nutrition.from.map((f) => f.label), ['photo 2', 'photo 5']);
  const batch = (await call('GET', `${N}/batch?store=${encodeURIComponent(S)}`)).body.products.find((x) => x.handle === 'mix');
  assert.match(batch.problems[0], /photo 2, photo 5/);
});

test('a product with several panels is set up as a pack of the products it repeats', async () => {
  const repo = nutritionRepo(store);
  const T = 'https://packs.example';
  const at = (product, handle, n, content) => ({ ...read(product, handle, n, content), store: T, productUrl: `${T}/products/${handle}`, imageUrl: `${T}/img/${handle}-${n}.jpg` });
  const cumin = { ...facts, calories: 150 }; const rosemary = { ...facts, calories: 140, nutrients: [{ ...facts.nutrients[0], amount: 10, dailyValue: 13 }, facts.nutrients[1], facts.nutrients[2]] };
  const c = await repo.saveRead(at('Cumin Crackers', 'cumin', 4, cumin));
  const r = await repo.saveRead(at('Rosemary Crackers', 'rosemary', 4, rosemary));
  const p1 = await repo.saveRead(at('Board Pack', 'board-pack', 6, cumin));
  const p2 = await repo.saveRead(at('Board Pack', 'board-pack', 7, { ...rosemary, calories: 145 }));
  await approve(c); await approve(p1); await approve(p2);
  const q = `${N}/products?store=${encodeURIComponent(T)}`;
  let pack = (await call('GET', q)).body.products.find((x) => x.handle === 'board-pack');
  assert.equal(pack.nutrition.state, 'conflict');
  assert.deepEqual(pack.suggest.map((sg) => [sg.label, sg.match?.product ?? null, sg.near?.product ?? null, sg.near?.differs ?? null]), [['photo 6', 'Cumin Crackers', null, null], ['photo 7', null, 'Rosemary Crackers', ['Calories']]]);
  assert.equal((await call('GET', `${N}/batch?store=${encodeURIComponent(T)}`)).body.products.find((x) => x.handle === 'board-pack').problems.length, 1);

  assert.equal((await call('PUT', `${N}/packs`, { like: p1, items: [c] })).body.code, 'items_required');
  assert.equal((await call('PUT', `${N}/packs`, { like: p1, items: [c, r, p2] })).status, 200);
  pack = (await call('GET', q)).body.products.find((x) => x.handle === 'board-pack');
  assert.deepEqual([pack.pack.setAside, pack.pack.complete, pack.pack.items.map((i) => [i.product, i.state])], [2, false, [['Cumin Crackers', 'approved'], ['Rosemary Crackers', 'pending']]]);

  // Held back until every product in it is approved; then sent as a list of products, with no panel of its own.
  let batch = (await call('GET', `${N}/batch?store=${encodeURIComponent(T)}`)).body.products.find((x) => x.handle === 'board-pack');
  assert.deepEqual([batch.pack, batch.problems], [true, ['Rosemary Crackers has no approved nutrition facts yet.']]);
  await approve(r);
  const out = (await call('POST', `${N}/batch`, { store: T, how: 'file', only: 'all' })).body;
  assert.deepEqual(out.file.products.map((x) => [x.handle, x.pack === true, x.contents ?? null, !!x.value]), [['board-pack', true, ['cumin', 'rosemary'], false], ['cumin', false, null, true], ['rosemary', false, null, true]]);
  assert.equal(out.file.packField, 'custom.pack_contents');
  // A pack can't go inside another pack, and undoing it brings its own photos back.
  assert.equal((await call('PUT', `${N}/packs`, { like: c, items: [p1, r] })).body.code, 'pack_in_pack');
  assert.equal((await call('DELETE', `${N}/packs/${p1}`)).status, 200);
  assert.equal((await call('GET', q)).body.products.find((x) => x.handle === 'board-pack').nutrition.state, 'conflict');
});

test('a pack is sent to the store as the list of products in it', async () => {
  const { sendToShopify } = await import('../../server/lib/nutrition-send.js');
  const calls = [];
  const shop = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { query, variables } = JSON.parse(body); calls.push({ query, variables });
      res.setHeader('Content-Type', 'application/json');
      if (/products\(/.test(query)) { const handle = variables.q.replace('handle:', ''); return res.end(JSON.stringify({ data: { products: { nodes: handle === 'gone' ? [] : [{ id: `gid://shopify/Product/${handle}`, handle }] } } })); }
      return res.end(JSON.stringify({ data: { metafieldsSet: { metafields: [{ id: 'gid://shopify/Metafield/1' }], userErrors: [] } } }));
    });
  });
  await new Promise((r) => shop.listen(0, '127.0.0.1', r));
  process.env.NUTRITION_SHOPIFY_TEST_ORIGIN = `http://127.0.0.1:${shop.address().port}`;
  try {
    const results = await sendToShopify({ shop: 'x.myshopify.com', token: 't' }, [
      { handle: 'board-pack', product: 'Board Pack', pack: true, items: [{ handle: 'cumin', product: 'Cumin' }, { handle: 'rosemary', product: 'Rosemary' }] },
      { handle: 'other-pack', product: 'Other Pack', pack: true, items: [{ handle: 'cumin', product: 'Cumin' }, { handle: 'gone', product: 'Gone Crackers' }] },
    ]);
    assert.deepEqual(results.map((r) => [r.handle, r.ok]), [['board-pack', true], ['other-pack', false]]);
    assert.match(results[1].error, /Gone Crackers, one of the products in this pack, was not found/);
    const sets = calls.filter((c) => /metafieldsSet/.test(c.query));
    assert.equal(sets.length, 1);
    assert.deepEqual(sets[0].variables.m[0], { ownerId: 'gid://shopify/Product/board-pack', namespace: 'custom', key: 'pack_contents', type: 'list.product_reference', value: '["gid://shopify/Product/cumin","gid://shopify/Product/rosemary"]' });
  } finally { delete process.env.NUTRITION_SHOPIFY_TEST_ORIGIN; await new Promise((r) => shop.close(r)); }
});

test('a product is reviewed as one from two photos, and its photos are set aside once it is approved', async () => {
  const repo = nutritionRepo(store);
  const T = 'https://whole.example';
  const at = (n, content) => ({ ...read('Sea Salt Crackers', 'sea-salt', n, content), store: T, productUrl: `${T}/products/sea-salt`, imageUrl: `${T}/img/sea-salt-${n}.jpg` });
  const a = await repo.saveRead(at(3, facts));
  const b = await repo.saveRead(at(5, { servingSize: '', servingsPerContainer: '', calories: null, nutrients: [], ingredients: 'Seeds, sea salt', contains: 'Sesame' }));
  const c = await repo.saveRead(at(6, { ...facts, calories: 999, ingredients: 'Old recipe' }));
  const q = `${N}/products?store=${encodeURIComponent(T)}`;
  let p = (await call('GET', q)).body.products[0];
  assert.deepEqual([p.canAssemble, p.review], [true, null]);

  const made = await call('POST', `${N}/products/assemble`, { like: a });
  assert.equal(made.status, 201);
  const review = made.body.panel;
  assert.deepEqual([review.source, review.label, review.status, review.photos.map((x) => x.label), review.pieces.nutrition.map((x) => x.label), review.pieces.ingredients.map((x) => x.label)],
    ['assembled', 'product review', 'pending', ['photo 3', 'photo 5', 'photo 6'], ['photo 3', 'photo 6'], ['photo 5', 'photo 6']]);
  // Nutrition from the fuller of the two, ingredients from the longer list, allergen line with the ingredients.
  assert.deepEqual([review.content.calories, review.content.ingredients, review.content.contains, review.from.nutrition, review.from.ingredients], [150, 'Seeds, sea salt', 'Sesame', a, b]);
  // Asking again opens the same review, and a piece can be taken from another photo.
  assert.equal((await call('POST', `${N}/products/assemble`, { like: b })).body.panel.id, review.id);
  assert.equal((await call('POST', `${N}/panels/${review.id}/take`, { piece: 'contains', from: a })).body.code, 'bad_source');
  const taken = (await call('POST', `${N}/panels/${review.id}/take`, { piece: 'nutrition', from: c })).body.panel;
  assert.deepEqual([taken.content.calories, taken.content.ingredients, taken.from.nutrition], [999, 'Seeds, sea salt', c]);
  assert.equal((await call('POST', `${N}/panels/${review.id}/take`, { piece: 'nutrition', from: a })).body.panel.content.calories, 150);

  assert.match((await call('POST', `${N}/panels/${review.id}/approve`, {})).body.error, /the photos/);
  await approve(review.id);
  const statuses = async () => (await call('GET', `${N}?store=${encodeURIComponent(T)}`)).body.panels.map((x) => [x.label, x.status]).sort();
  assert.deepEqual(await statuses(), [['photo 3', 'set_aside'], ['photo 5', 'set_aside'], ['photo 6', 'set_aside'], ['product review', 'approved']]);
  p = (await call('GET', q)).body.products[0];
  assert.deepEqual([p.nutrition.state, p.ingredients.state, p.contains.state, p.nutrition.from[0].label, p.review.status, p.suggest], ['approved', 'approved', 'approved', 'product review', 'approved', null]);
  const batch = (await call('GET', `${N}/batch?store=${encodeURIComponent(T)}`)).body.products;
  assert.deepEqual(batch.map((x) => [x.handle, x.problems.length, x.sources]), [['sea-salt', 0, ['product review']]]);

  // Deleting the product review brings the photos back to be reviewed one by one.
  assert.equal((await call('DELETE', `${N}/panels/${review.id}`)).status, 200);
  assert.deepEqual(await statuses(), [['photo 3', 'pending'], ['photo 5', 'pending'], ['photo 6', 'pending']]);
});

test("a pack photo with no ingredients is offered the ingredients of the product whose label it repeats", async () => {
  const repo = nutritionRepo(store);
  const T = 'https://borrow.example';
  const at = (product, handle, n, content) => ({ ...read(product, handle, n, content), store: T, productUrl: `${T}/products/${handle}`, imageUrl: `${T}/img/${handle}-${n}.jpg` });
  // The pack prints the serving its own way, and one number was read differently.
  const pack = await repo.saveRead(at('Board Pack', 'board-pack', 10, { ...facts, servingSize: '7 crackers (28g)', calories: 150 }));
  await repo.saveRead(at('Sea Salt Crackers', 'sea-salt', 3, { ...facts, servingSize: '1 oz (28g)', calories: 150, nutrients: [facts.nutrients[0], { ...facts.nutrients[1], amount: 9 }, facts.nutrients[2]], ingredients: 'Seeds, sea salt', contains: 'Sesame' }));
  await repo.saveRead(at('Cumin Crackers', 'cumin', 3, { ...facts, calories: 170, nutrients: [{ ...facts.nutrients[0], amount: 14, dailyValue: 18 }, { ...facts.nutrients[1], amount: 5, dailyValue: 2 }, facts.nutrients[2]], ingredients: 'Seeds, cumin' }));
  await repo.saveRead(at('Rosemary Crackers', 'rosemary', 3, { ...facts, servingSize: 'whatever', calories: 150, ingredients: 'Seeds, rosemary' }));
  const others = (await call('GET', `${N}/panels/${pack}`)).body.panel.others;
  assert.deepEqual(others.map((o) => [o.label.split(',')[0], o.differs]), [['Rosemary Crackers', []], ['Sea Salt Crackers', ['Total Carbohydrate']], ['Cumin Crackers', ['Calories', 'Total Fat', 'Total Carbohydrate']]], 'a photo with no ingredients is shown every candidate, closest first');
  const withOwn = await repo.saveRead(at('Board Pack', 'board-pack', 11, { ...facts, calories: 150, ingredients: 'Seeds' }));
  assert.deepEqual((await call('GET', `${N}/panels/${withOwn}`)).body.panel.others.map((o) => o.label.split(',')[0]), ['Rosemary Crackers', 'Sea Salt Crackers'], 'a photo with its own list is offered close matches only');
  assert.equal(others[1].ingredients, 'Seeds, sea salt');
});

test('one panel per label: pack photos go to the product they name, a pack’s own sizes become its named parts', async () => {
  const repo = nutritionRepo(store);
  const T = 'https://labels.example';
  const full = { ...facts, servingSize: '1 oz (28g)', servingsPerContainer: 'About 5', calories: 160 };
  const snack = { ...facts, servingSize: '1 pouch (28g)', servingsPerContainer: '1', calories: 160 };
  const put = (product, handle, n, content, labelName) => repo.saveRead({ ...read(product, handle, n, content), store: T, productUrl: `${T}/products/${handle}`, imageUrl: `${T}/img/${handle}-${n}.jpg`, read: { panel: { flags: [], readers: 2 }, readings: [], ai: { labelName } } });
  // Three flavours sold on their own.
  await put('Top Seedz Sea Salt Seed Crackers', 'sea-salt', 2, { ...full, ingredients: 'Seeds, sea salt' }, 'Sea Salt Seed Crackers');
  await put('Top Seedz Rosemary Seed Crackers', 'rosemary', 2, { ...full, calories: 170, ingredients: 'Seeds, rosemary' }, 'Rosemary Seed Crackers');
  await put('Top Seedz Cumin Seed Crackers', 'cumin', 2, { ...full, calories: 150, ingredients: 'Seeds, cumin' }, 'Cumin Seed Crackers');
  // A pack of the full-size bags: its photos show the same labels.
  const packSea = await put('Top Seedz Complete Collection', 'collection', 6, { ...full }, 'Sea Salt Crackers');
  await put('Top Seedz Complete Collection', 'collection', 7, { ...full, calories: 170 }, 'Rosemary Crackers');
  // A sampler of snack-size pouches: same names, different labels.
  await put('Top Seedz Seedling Sampler', 'sampler', 3, { ...snack }, 'Sea Salt Crackers');
  await put('Top Seedz Seedling Sampler', 'sampler', 4, { ...snack, calories: 170 }, 'Rosemary Crackers');
  const edited = await put('Top Seedz Seedling Sampler', 'sampler', 5, { ...snack, calories: 150 }, 'Cumin Crackers');
  await call('PUT', `${N}/panels/${edited}`, { content: { ...snack, calories: 155 }, note: '' });

  const done = await call('POST', `${N}/products/sort`, { store: T });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body.sorted, { moved: 2, parts: 2, same: 0, packs: ['Top Seedz Complete Collection'], reviews: 2 }, 'the edited reading is left where it is, so the sampler is not yet all sorted');
  const list = done.body.products;
  const by = (name) => list.find((p) => p.product === name);
  assert.deepEqual(by('Top Seedz Sea Salt Seed Crackers').panels.filter((p) => p.source === 'photo').map((p) => p.label), ['photo 2', 'photo 6 on Top Seedz Complete Collection']);
  assert.ok(by('Top Seedz Sea Salt Seed Crackers').review, 'a label with two photos gets its review prepared');
  assert.deepEqual(by('Top Seedz Sea Salt Seed Crackers').usedOn, ['Top Seedz Complete Collection']);
  assert.equal(by('Top Seedz Sea Salt Seed Crackers').canAssemble, true);
  const pack = by('Top Seedz Complete Collection');
  assert.deepEqual(pack.pack.items.map((i) => i.product), ['Top Seedz Sea Salt Seed Crackers', 'Top Seedz Rosemary Seed Crackers']);
  assert.equal(pack.panels.length, 0, 'the pack has no panel of its own');
  assert.ok(by('Top Seedz Seedling Sampler: Sea Salt Crackers'), 'a snack-size label is its own entry');
  assert.equal(by('Top Seedz Seedling Sampler: Sea Salt Crackers').isPart, true);
  assert.equal(by('Top Seedz Seedling Sampler').panels.length, 1, 'the edited one stays on the sampler');
  assert.equal((await repo.get(packSea)).read.home.product, 'Top Seedz Complete Collection');

  // Running it again changes nothing, and a pack with no rows can still be undone.
  assert.deepEqual((await call('POST', `${N}/products/sort`, { store: T })).body.sorted, { moved: 0, parts: 0, same: 0, packs: [], reviews: 0 });
  const undone = await call('POST', `${N}/packs/remove`, { store: T, key: 'collection' });
  assert.equal(undone.status, 200);
  assert.ok(!undone.body.products.some((p) => p.product === 'Top Seedz Complete Collection' && p.pack));
  // A pack's own label can't be sent to a store yet, and says so.
  const part = by('Top Seedz Seedling Sampler: Sea Salt Crackers');
  await approve(part.panels[0].id);
  const batch = (await call('GET', `${N}/batch?store=${encodeURIComponent(T)}`)).body;
  const entry = (batch.products || batch.batch?.products || []).find((p) => /Sampler: Sea Salt/.test(p.product));
  assert.match(entry.problems.join(' '), /one label inside a pack/);
});

test('a flavour sold as several listings: a pack photo goes to the listing with the same label, not the first that shares the name', async () => {
  const { sortByLabel } = await import('../../server/lib/nutrition.js');
  const facts = (servingSize, per, calories, fat) => ({ servingSize, servingsPerContainer: per, calories, nutrients: [{ key: 'totalFat', label: 'Total Fat', amount: fat, unit: 'g', dailyValue: 15 }, { key: 'sodium', label: 'Sodium', amount: 150, unit: 'mg', dailyValue: 7 }], ingredients: '', contains: '' });
  let n = 0;
  const row = (product, handle, labelName, content) => ({ id: `r${++n}`, source: 'photo', status: 'pending', product, handle, product_url: `https://shop.test/products/${handle}`, content, read: { ai: { labelName } } });
  const rows = [
    // Listings that share a flavour, in different sizes. None of their own photos carries a name.
    row('Top Seedz Sea Salt Roasted Seeds, 6-Pack – Gluten-Free, Vegan', 'sea-salt-roasted-6', '', facts('1oz (28g)', 'About 6', 170, 14)),
    row('Top Seedz Sea Salt Organic Roasted Seed Snack Packs, Grab & Go Counter Display (Wholesale)', 'sea-salt-roasted-display', '', facts('1 pouch (21g)', '10', 160, 13)),
    row('Top Seedz Sea Salt Seed Crackers, Family Pack – Organic', 'sea-salt-crackers-family', '', facts('1 pouch (21g)', '12', 120, 9)),
    row('Top Seedz 6-Seed Crackers – Organic, Gluten-Free, Vegan (5 oz)', 'six-seed', '', facts('1 oz (28g/about 6 crackers)', 'About 5', 160, 12)),
    row('Top Seedz 6-Seed Crackers, Family Pack – Organic', 'six-seed-family', '', facts('1 pouch (21g)', '12', 130, 10)),
    row('Top Seedz Rosemary Seed Crackers – Organic, Gluten-Free, Vegan (5 oz)', 'rosemary', '', facts('1 oz (28g/about 6 crackers)', 'About 5', 160, 11)),
    // A variety pack's photos.
    row('Top Seedz Snack Size Variety Pack of Seed Crackers & Roasted Seeds', 'sampler', 'Sea Salt Roasted Seeds', facts('1 pouch (21g)', '', 160, 13)),
    row('Never Be Board Pack', 'board', '6-Seed', facts('1 oz (28g/about 6 crackers)', 'About 5', 160, 12)),
    row('Never Be Board Pack', 'board', 'Rosemary', facts('7 crackers (28g)', 'About 5', 150, 10)),
  ];
  const { moves } = sortByLabel(rows);
  const to = (id) => moves.find((m) => m.id === id);
  assert.equal(to('r7').handle, 'sea-salt-roasted-display', 'the 21g pouch goes to the listing with the 21g label, not the 28g six-pack');
  assert.equal(to('r7').kind, 'product');
  assert.equal(to('r8').handle, 'six-seed', '"6-Seed" is a name, and the full-size label matches the full-size bag');
  assert.equal(to('r9').kind, 'part', 'a label that matches no listing stays the pack’s own');
  assert.equal(to('r9').product, 'Never Be Board Pack: Rosemary');
});

test('listings that share a label become one: the plainest keeps it, the others use it, and unnamed pack photos go by their ingredients', async () => {
  const { sortByLabel } = await import('../../server/lib/nutrition.js');
  const facts = (servingSize, per, calories, fat, ingredients = '') => ({ servingSize, servingsPerContainer: per, calories, nutrients: [{ key: 'totalFat', label: 'Total Fat', amount: fat, unit: 'g', dailyValue: 15 }, { key: 'sodium', label: 'Sodium', amount: 150, unit: 'mg', dailyValue: 7 }], ingredients, contains: '' });
  const SEA = 'Ingredients: sunflower seeds*, pumpkin seeds*, sesame seeds*, flax seeds*, sea salt. *Organic';
  const ROSE = 'Ingredients: sunflower seeds*, pumpkin seeds*, sesame seeds*, flax seeds*, rosemary*, sea salt. *Organic';
  let n = 0;
  const row = (product, handle, labelName, content) => ({ id: `r${++n}`, source: 'photo', status: 'pending', product, handle, product_url: `https://shop.test/products/${handle}`, content, read: { ai: { labelName } } });
  const rows = [
    row('Top Seedz Sea Salt Roasted Seeds – Gluten-Free, Vegan Snack', 'sea-roasted', 'ROASTED SEEDS SEA SALT', facts('1oz (28g)', 'About 6', 170, 14, SEA)),        // r1
    row('Top Seedz Sea Salt Roasted Seeds, 6-Pack – Gluten-Free, Vegan', 'sea-roasted-6', '', facts('1 oz (28g)', '6', 170, 14, SEA)),                          // r2: same label, read a little differently
    row('Top Seedz Sea Salt Seed Crackers Grab & Go Individual Pack – Organic', 'sea-go', '', facts('1 pouch (43g)', '', 230, 17, SEA)),                         // r3
    row('Top Seedz Sea Salt Seed Crackers Grab & Go Individual Packs, 6-Pack – Organic', 'sea-go-6', '', facts('1 pouch (43g)', '', 230, 17, SEA)),              // r4: same label as r3
    row('Top Seedz Rosemary Seed Crackers Grab & Go Individual Pack – Organic', 'rose-go', '', facts('1 pouch (43g)', '', 230, 17, ROSE)),                       // r5: same numbers as r3, another flavour
    row('Top Seedz Sea Salt Seed Crackers, Family Pack – Organic', 'sea-family', '', facts('1 pouch (21g)', '12', 120, 9, SEA)),                                 // r6: another size
    row('Top Seedz Seed Crackers Grab & Go Variety, 6-Pack – Organic', 'go-variety', '', facts('1 pouch (43g)', '', 230, 17, SEA)),                             // r7: unnamed, on a page of two flavours
    row('Top Seedz Seed Crackers Grab & Go Variety, 6-Pack – Organic', 'go-variety', '', facts('1 pouch (43g)', '', 230, 17, ROSE)),                            // r8
  ];
  const { moves, packs } = sortByLabel(rows);
  const to = (id) => moves.find((m) => m.id === id);
  assert.equal(to('r2').handle, 'sea-roasted', 'the six-pack uses the single bag’s label');
  assert.equal(to('r2').same, true);
  assert.equal(to('r2').home.handle, 'sea-roasted-6', 'and the photo still says which page it is on');
  assert.equal(to('r4').handle, 'sea-go');
  assert.equal(to('r1'), undefined); assert.equal(to('r3'), undefined);
  assert.equal(to('r5'), undefined, 'the same numbers with other ingredients is another label');
  assert.equal(to('r6'), undefined, 'another pack size is another label');
  assert.equal(to('r7').handle, 'sea-go', 'an unnamed photo on a mixed page goes to the label with its ingredients and size');
  assert.equal(to('r8').handle, 'rose-go');
  const pack = (key) => packs.find((k) => k.key === key);
  assert.deepEqual(pack('sea-roasted-6').items.map((i) => i.handle), ['sea-roasted']); assert.equal(pack('sea-roasted-6').same, true);
  assert.deepEqual(pack('sea-go-6').items.map((i) => i.handle), ['sea-go']);
  assert.deepEqual(pack('go-variety').items.map((i) => i.handle).sort(), ['rose-go', 'sea-go']); assert.equal(pack('go-variety').same, false);
  assert.equal(packs.length, 3);
  // Sorting again from where things now are changes nothing: each photo remembers its page.
  const after = rows.map((r) => { const m = to(r.id); return m ? { ...r, product: m.product, handle: m.handle, product_url: m.productUrl, read: { ...r.read, home: m.home } } : r; });
  assert.deepEqual(sortByLabel(after).moves, []);
});

test('in the portal: a six-pack listing uses the single bag’s label, and the review counts its photo as agreement', async () => {
  const repo = nutritionRepo(store);
  const T = 'https://same.example';
  const bag = { ...facts, servingSize: '1oz (28g)', servingsPerContainer: 'About 6', calories: 170, ingredients: 'Ingredients: Seeds*, maple syrup*, sea salt. *Organic' };
  const put = (product, handle, n, content, labelName = '') => repo.saveRead({ ...read(product, handle, n, content), store: T, productUrl: `${T}/products/${handle}`, imageUrl: `${T}/img/${handle}-${n}.jpg`, read: { panel: { flags: [], readers: 2 }, readings: [], ai: { labelName } } });
  await put('Top Seedz Maple Roasted Seeds', 'maple', 2, bag, 'ROASTED SEEDS MAPLE');
  await put('Top Seedz Maple Roasted Seeds, 6-Pack', 'maple-6', 3, { ...bag, servingSize: '1 oz (28g)', servingsPerContainer: '6' });
  await put('Top Seedz Cumin Seed Crackers', 'cumin-x', 2, { ...bag, calories: 150, ingredients: 'Ingredients: Seeds*, cumin*. *Organic' });

  const done = await call('POST', `${N}/products/sort`, { store: T });
  assert.deepEqual(done.body.sorted, { moved: 0, parts: 0, same: 1, packs: [], reviews: 1 });
  const by = (name) => done.body.products.find((p) => p.product === name);
  assert.deepEqual(by('Top Seedz Maple Roasted Seeds').usedOn, ['Top Seedz Maple Roasted Seeds, 6-Pack']);
  assert.equal(by('Top Seedz Maple Roasted Seeds, 6-Pack').pack.same, true);
  assert.deepEqual(done.body.products.map((p) => !!p.pack), [false, false, true], 'labels to check come first');
  const review = (await call('GET', `${N}/panels/${by('Top Seedz Maple Roasted Seeds').review.id}`)).body.panel;
  assert.deepEqual(review.agree, { nutrition: 1, ingredients: 1 });
  assert.deepEqual(review.photos.map((p) => p.label), ['photo 2 (label says “ROASTED SEEDS MAPLE”)', 'photo 3 on Top Seedz Maple Roasted Seeds, 6-Pack']);

  // A review someone has changed is kept when the store is sorted again; "Give it its own label" undoes the join.
  await call('PUT', `${N}/panels/${review.id}`, { content: { ...review.content, calories: 171 }, note: '' });
  const again = await call('POST', `${N}/products/sort`, { store: T });
  assert.equal(again.body.products.find((p) => p.product === 'Top Seedz Maple Roasted Seeds').review.id, review.id);
  // The batch names the six-pack as showing the single bag's panel.
  const batch = (await call('GET', `${N}/batch?store=${encodeURIComponent(T)}`)).body;
  const six = (batch.products ?? batch.batch?.products ?? []).find((p) => p.handle === 'maple-6');
  assert.ok(six && six.pack && six.items[0].handle === 'maple', JSON.stringify(batch).slice(0, 300));
});
