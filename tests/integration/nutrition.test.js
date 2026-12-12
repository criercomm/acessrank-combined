/**
 * Nutrition panels (server/lib/nutrition.js): the parser on text OCR typically produces, the real OCR on
 * practice label photos in the two common layouts, and a walk through a tiny practice store.
 */
process.env.SCAN_ALLOW_PRIVATE = '1';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { parsePanel, looksLikePanel, scanFiles, scanStore, reviewHtml, closeOcr } = await import('../../server/lib/nutrition.js');
const { closeBrowser } = await import('../../server/lib/browser.js');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'nutrition');
const f = (n) => path.join(dir, n);
const get = (p, k) => p.nutrients.find((r) => r.key === k);

after(async () => { await closeOcr(); await closeBrowser(); });

test('parser: amounts are checked against their % Daily Value', () => {
  const p = parsePanel('Nutrition Facts\nServing size 1 cup (240g)\nCalories 150\nTotal Fat 8g 10%\nSodium 160mg 7%\nTotal Carbohydrate 12g 4%\nProtein 8g\nIngredients: Milk, Vitamin D3.\nContains: Milk.');
  assert.equal(p.calories, 150);
  assert.equal(get(p, 'totalFat').check, 'ok');
  assert.equal(get(p, 'sodium').check, 'ok');
  assert.equal(get(p, 'protein').check, 'unverified');
  assert.equal(p.servingSize, '1 cup (240g)');
  assert.equal(p.ingredients, 'Milk, Vitamin D3');
  assert.equal(p.contains, 'Milk');
  assert.deepEqual(p.flags, []);
});

test('parser: a misread digit is caught, not passed on', () => {
  // 160mg read as 760mg: 760mg would be 33%, the label says 7%.
  const p = parsePanel('Nutrition Facts Serving size 1 bar (40g) Calories 150\nTotal Fat 8g 10%\nSodium 760mg 7%\nTotal Carbohydrate 12g 4%\nProtein 8g');
  assert.equal(get(p, 'sodium').check, 'doubt');
  assert.match(get(p, 'sodium').note, /33%.*7% was read/);
  // Calories that don't add up are flagged.
  const q = parsePanel('Nutrition Facts Serving size 1 bar (40g) Calories 750\nTotal Fat 8g 10%\nSodium 160mg 7%\nTotal Carbohydrate 12g 4%\nProtein 8g');
  assert.ok(q.flags.some((x) => /Calories read as 750.*about 152/.test(x)));
});

test('parser: O for 0, a second reading that agrees wins, allergens named by species', () => {
  const p = parsePanel(['Total Fat 74g 18%\nCholesterol Omg O%\nSodium 450mg 20%\nTotal Carbohydrate 8g 3%\nProtein 11g\nCalories 200\nIngredients: Skipjack Tuna, Olive Oil, Salt.', 'Total Fat 14g 18%']);
  assert.equal(get(p, 'totalFat').amount, 14);
  assert.equal(get(p, 'totalFat').check, 'ok');
  assert.equal(get(p, 'cholesterol').amount, 0);
  assert.deepEqual(p.allergensSeen, ['fish']);
  assert.ok(p.flags.some((x) => /no "Contains:" allergen line/.test(x)));
});

test('parser: what a real tin label threw up (Dec 2026)', () => {
  const p = parsePanel('N utrition Total Fat 17g 22% Total Carbohydrate 7g 3%\nFacts Saturated Fat 2g 10% Dietary Fiber 4g 14%\n; A Trans Fat 0g lotal Sugars 4g\n1 serving per container - -\nServ. Size 1 can (120g) Cholesterol 40g 13% Incl. 0g Added Sugars 0%\n: Sodium 340mg 15% Protein 12g 24%\nCalories 230 |\nper serving Vit. D 3mcg 15% + Calcium 29.9mg 2% - Iron 2.2mg 12% + Potas. 480mg 10%\nIngredients: Atlantic Salmon, Water, Olive Oil, Salt, And Garlic.\n[CY A ZaN\npy Y #4 & !\navs Fy 7) [ Q\nSEEN');
  assert.equal(get(p, 'totalSugars').amount, 4); // "lotal Sugars"
  const c = get(p, 'cholesterol');
  assert.deepEqual([c.amount, c.unit, c.check], [40, 'mg', 'doubt']); // read as "40g"; 40mg is the 13% beside it
  assert.match(c.note, /unit was read as "g"/);
  assert.equal(p.ingredients, 'Atlantic Salmon, Water, Olive Oil, Salt, And Garlic'); // artwork after the full stop dropped
  assert.equal(get(p, 'calcium').amount, 29.9);
  assert.equal(p.calories, 230);
});

test('a marketing photo is not mistaken for a panel', () => {
  assert.equal(looksLikePanel('PROVENCE TIN\n11 grams of protein').nutrition, false);
  assert.equal(looksLikePanel('Nutrition Facts Calories 200 Total Fat 14g Sodium 450mg').nutrition, true);
});

test('OCR reads both label layouts, and finds nothing in a plain product photo', async () => {
  const r = await scanFiles([f('label-vertical.jpg'), f('label-tabular.jpg'), f('not-a-label.jpg')]);
  const [v, t, n] = r.panels.map((x) => x.panel);
  assert.equal(v.calories, 230);
  assert.deepEqual([get(v, 'totalFat').amount, get(v, 'sodium').amount, get(v, 'addedSugars').amount, get(v, 'iron').amount], [8, 160, 10, 8]);
  assert.equal(v.counts.doubt, 0);
  assert.match(v.ingredients, /^Whole Grain Oats, Almonds.*Mixed Tocopherols/);
  assert.match(v.contains, /Tree Nuts/);
  assert.equal(t.calories, 200);
  assert.equal(t.servingSize, '1 can (120g)');
  assert.deepEqual([get(t, 'totalFat').amount, get(t, 'sodium').amount, get(t, 'protein').amount, get(t, 'potassium').amount], [14, 450, 11, 370]);
  assert.match(t.ingredients, /^Skipjack Tuna, Red Potatoes.*And Spices$/);
  assert.deepEqual(n.found, { nutrition: false, ingredients: false });
  const html = reviewHtml(r);
  assert.match(html, /not yet safe to publish/);
  assert.match(html, /Skipjack Tuna/);
});

test('a store: only the photos that are panels are read in full', async () => {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/products.json') {
      const src = (n) => `http://127.0.0.1:${server.address().port}/img/${n}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ products: [{ title: 'Provence Tin', handle: 'provence-tin', images: [{ src: src('not-a-label.jpg') }, { src: src('label-tabular.jpg') }] }] }));
    }
    const m = u.pathname.match(/^\/img\/([\w.-]+)$/);
    if (m && fs.existsSync(f(m[1]))) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(f(m[1]))); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await scanStore(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(r.imagesChecked, 1); // the last photo is tried first; it has both the facts and the ingredients, so the product is done
    assert.equal(r.imagesTotal, 2);
    assert.equal(r.panels.length, 1);
    assert.equal(r.panels[0].position, 2);
    assert.equal(r.panels[0].panel.calories, 200);
  } finally { await new Promise((r) => server.close(r)); }
});

test('a site that is not a Shopify store: the photos on the page given are read', async () => {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/product/almond-granola/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>Almond Granola &amp; Honey</title></head><body><img src="/img/logo.svg"><img src="/img/not-a-label.jpg">
        <a href="/img/label-vertical.jpg"><img src="/img/label-vertical-300x300.jpg" srcset="/img/label-vertical-300x300.jpg 300w, /img/label-vertical.jpg 1600w"></a></body></html>`);
    }
    const m = u.pathname.match(/^\/img\/([\w.-]+)$/);
    if (m && fs.existsSync(f(m[1]))) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(f(m[1]))); }
    res.writeHead(404); res.end('not found'); // no /products.json here
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await scanStore(`http://127.0.0.1:${server.address().port}/product/almond-granola/`);
    assert.equal(r.pageOnly, true);
    assert.equal(r.imagesChecked, 2); // the label once (its size variants are one photo) and the plain photo; the logo is skipped
    assert.equal(r.panels.length, 1);
    assert.equal(r.panels[0].product, 'Almond Granola & Honey');
    assert.equal(r.panels[0].panel.calories, 230);
  } finally { await new Promise((r) => server.close(r)); }
});
