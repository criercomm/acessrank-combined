import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';

/** The free checker's light nutrition look, run as a real scan of a made-up food store. */
process.env.NODE_ENV = 'test';
process.env.SCAN_ALLOW_PRIVATE = '1';
const { runScan } = await import('../../server/lib/scanner.js');
const { closeBrowser } = await import('../../server/lib/browser.js');
const { checkPage, hasFacts, nutritionFinding, nutritionWords } = await import('../../server/lib/nutrition-light.js');
const { buildReportContext, renderReportHtml } = await import('../../server/lib/pdf.js');

const DIR = new URL('../fixtures/food-store/', import.meta.url);
let server; let base;
before(async () => {
  server = http.createServer((req, res) => {
    const name = req.url === '/' ? 'index' : req.url.replace('/products/', '').split('?')[0];
    const file = new URL(`${name}.html`, DIR);
    if (!/^[\w-]+$/.test(name) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await closeBrowser(); server.close(); });

test('a food store: one product readable, one only in a photo, the gift card left out', async () => {
  const r = await runScan(`${base}/`);
  assert.equal(r.nutrition.state, 'photo');
  assert.deepEqual(r.nutrition.products.map((p) => [p.title, p.state]).sort(), [['Maple Almond Granola', 'photo'], ['Seeded Oat Crackers', 'text']]);
  assert.match(nutritionWords(r.nutrition).title, /on 1 of the 2 product pages we checked/);
  const html = await renderReportHtml(buildReportContext({ scan: { id: 'x' }, result: r, lead: { name: 'Dana' } }));
  assert.match(html, /Can a screen reader read your nutrition facts\?/);
  assert.match(html, /For full results, contact us\./); assert.doesNotMatch(html, /in-depth/);
});

test('a selling line is not nutrition facts, and a vague photo name is not called a photo', async () => {
  const r = await runScan(`${base}/products/hidden-facts-bar`, { maxPages: 1 });
  assert.equal(r.nutrition.state, 'none');
  assert.match(nutritionWords(r.nutrition).title, /didn’t find/);
});

test('pages that are not food say nothing about nutrition', async () => {
  for (const p of ['/products/beeswax-candle', '/products/gift-card', '/']) {
    const r = await runScan(`${base}${p}`, { maxPages: 1 });
    assert.equal(r.nutrition, null, p);
  }
  const html = await renderReportHtml(buildReportContext({ scan: { id: 'x' }, result: await runScan(`${base}/`, { maxPages: 1 }), lead: {} }));
  assert.doesNotMatch(html, /nutrition facts/i);
});

test('rules: facts in a photo’s description count, and popular layouts are read', () => {
  const full = 'Calories 120 Total Fat 8g 10% Sodium 90mg 4% Total Carbohydrate 9g Protein 4g';
  assert.ok(hasFacts(full)); assert.ok(hasFacts('Calories: 120, Fat: 8 g, Sodium: 90 mg, Carbs: 9 g'));
  assert.ok(!hasFacts('Only 120 calories with 10g protein and 2g carbs'));
  const page = { url: 'u', title: 'Sea Salt Popcorn', isProduct: true, ldNutrition: false, text: 'Delicious gluten-free snack. Ingredients: corn. Contains: milk', images: [{ name: 'nutrition.jpg', alt: full }], dataImages: [] };
  assert.equal(checkPage(page), 'text');
  assert.equal(checkPage({ ...page, images: [] }), 'none');
  assert.equal(checkPage({ ...page, title: 'House Blend Coffee', images: [] }), null);
  assert.equal(checkPage({ ...page, title: 'Salmon Dog Treats' }), null);
  assert.equal(nutritionFinding([]), null);
});

test('the sales email says why someone wrote and what the nutrition look found', async () => {
  const { leadNotificationEmail, reportEmail } = await import('../../server/lib/email.js');
  assert.match(leadNotificationEmail({ lead: { email: 'a@b.co', intent: 'lawsuit' }, kind: 'contact_sales' }).text, /Asked about: Served a demand letter/);
  const result = { origin: 'https://x.test', nutrition: { state: 'photo', checked: 1, unreadable: 1, products: [{ title: 'Granola', url: 'https://x.test/products/g', state: 'photo' }] } };
  assert.match(leadNotificationEmail({ lead: { email: 'a@b.co' }, result }).text, /only in a photo.*x\.test\/products\/g/);
  const mail = reportEmail({ lead: { name: 'Dana' }, result });
  assert.match(mail.text, /only in a photo/); assert.doesNotMatch(mail.html, /in-depth/);
});
