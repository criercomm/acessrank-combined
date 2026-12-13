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

const { parsePanel, looksLikePanel, scanFiles, scanStore, reviewHtml, closeOcr, checkContent, ingredientsBox, consensus, settleWords, applyBlock, parseRead, readImage } = await import('../../server/lib/nutrition.js');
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

test('numbers that cannot both be right are caught, with the likely slip named (Top Seedz, Dec 2026)', () => {
  // The live reading: fibre 3g at "1%" (the label says 11%), and a serving size cut at the line break.
  const p = parsePanel('Nutrition Facts\nAbout 5 servings per container\nServing size 1 oz (28g/about 6\ncrackers)\nCalories 160\nTotal Fat 13g 17%\nSaturated Fat 1.5g 8%\nSodium 85mg 4%\nTotal Carbohydrate 9g 3%\nDietary Fiber 3g 1%\nTotal Sugars 0g\nProtein 4g');
  assert.equal(p.servingSize, '1 oz (28g/about 6 crackers)');
  const fibre = p.nutrients.find((n) => n.key === 'dietaryFiber');
  assert.equal(fibre.check, 'doubt');
  assert.equal(fibre.dailyValue, 1, 'the reading is never changed for the reviewer');
  assert.match(fibre.note, /percentage is 11%/);

  const row = (key, amount, unit, dailyValue) => ({ key, amount, unit, dailyValue, lessThan: false });
  const base = { servingSize: '1 oz (28g)', servingsPerContainer: '5', calories: 160, ingredients: '', contains: '' };
  const one = (...r) => checkContent({ ...base, nutrients: [row(...r)] }).rows[0];
  assert.match(one('saturatedFat', 15, 'g', 8).note, /amount is 1\.5g/); // lost decimal point
  assert.match(one('dietaryFiber', 30, 'g', 11).note, /amount is 3g/); // extra digit
  assert.match(one('totalFat', 13, 'g', 71).note, /percentage is 17%/); // swapped digits
  assert.equal(one('sodium', 85, 'mg', 0).check, 'doubt'); // 85mg can't be 0%
  assert.equal(one('totalFat', 13, 'g', 17).check, 'ok');

  // A part can't be bigger than its whole, and a cut-off serving size is flagged.
  const c = checkContent({ ...base, servingSize: '1 oz (28g/about 6', nutrients: [row('totalFat', 3, 'g', null), row('saturatedFat', 15, 'g', null), row('totalCarbohydrate', 9, 'g', 3), row('dietaryFiber', 3, 'g', 11), row('totalSugars', 12, 'g', null), row('addedSugars', 14, 'g', null), row('protein', 4, 'g', null)] });
  assert.equal(c.cutOff, true);
  assert.ok(c.flags.some((f) => /bracket that never closes/.test(f)));
  assert.ok(c.flags.some((f) => /Saturated plus trans fat/.test(f)));
  assert.ok(c.flags.some((f) => /Fiber plus sugars/.test(f)));
  assert.ok(c.flags.some((f) => /Added sugars/.test(f)));
  assert.equal(c.rows.find((r) => r.key === 'saturatedFat').check, 'doubt');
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

/** A practice site with the fixtures as its photos and whatever other routes a test needs. */
async function practiceSite(routes) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const m = u.pathname.match(/^\/(?:img|wp-content\/uploads)\/([\w.~-]+)$/);
    if (m && fs.existsSync(f(m[1]))) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(fs.readFileSync(f(m[1]))); }
    const hit = routes(u, origin);
    if (!hit) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': hit[0] }); res.end(hit[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => server.close(r)) };
}

test('WordPress (WooCommerce): products come from the store\'s public list; the page is read when the gallery has no panel', async () => {
  const site = await practiceSite((u, origin) => {
    if (u.pathname === '/wp-json/wc/store/v1/products') {
      return ['application/json', u.searchParams.get('page') === '1' ? JSON.stringify([
        { id: 1, name: 'Almond Granola', slug: 'almond-granola', permalink: `${origin}/product/almond-granola/`, images: [{ src: `${origin}/wp-content/uploads/not-a-label.jpg` }, { src: `${origin}/wp-content/uploads/label-vertical.jpg`, alt: 'Nutrition label' }] },
        { id: 2, name: 'Provence Nicoise', slug: 'provence-nicoise', permalink: `${origin}/product/provence-nicoise/`, images: [{ src: `${origin}/wp-content/uploads/not-a-label.jpg` }] },
      ]) : '[]'];
    }
    // The second product keeps its panel in the description, not the gallery.
    if (u.pathname === '/product/provence-nicoise/') return ['text/html', '<html><head><title>Provence Nicoise</title></head><body><img src="/wp-content/uploads/not-a-label.jpg"><p><img src="/wp-content/uploads/label-tabular-600x760.jpg"></p></body></html>'];
    return null;
  });
  try {
    const r = await scanStore(site.url);
    assert.equal(r.platform, 'woocommerce');
    assert.deepEqual([r.products, r.productsDone, r.panels.length], [2, 2, 2]);
    assert.deepEqual(r.panels.map((p) => [p.product, p.panel.calories]), [['Almond Granola', 230], ['Provence Nicoise', 200]]);
    assert.match(r.panels[1].src, /label-tabular\.jpg$/); // the full-size original, not the 600x760 copy
    assert.deepEqual(r.productsWithout, []);
  } finally { await site.close(); }
});

test('Wix, Squarespace and custom sites: product pages come from the sitemap', async () => {
  const site = await practiceSite((u, origin) => {
    if (u.pathname === '/robots.txt') return ['text/plain', `User-agent: *\nSitemap: ${origin}/sitemap.xml\n`];
    if (u.pathname === '/sitemap.xml') return ['application/xml', `<sitemapindex><sitemap><loc>${origin}/blog-posts-sitemap.xml</loc></sitemap><sitemap><loc>${origin}/store-products-sitemap.xml</loc></sitemap></sitemapindex>`];
    if (u.pathname === '/store-products-sitemap.xml') {
      return ['application/xml', `<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
        <url><loc>${origin}/product-page/almond-granola</loc><image:image><image:loc>${origin}/img/label-vertical.jpg</image:loc><image:title>Almond Granola</image:title></image:image></url>
        <url><loc>${origin}/product-page/provence-nicoise</loc></url>
        <url><loc>${origin}/product-page/plain-tin</loc></url></urlset>`];
    }
    if (u.pathname === '/product-page/provence-nicoise') return ['text/html', '<html><head><meta property="og:title" content="Provence Nicoise"></head><body><img src="/img/not-a-label.jpg"><img src="/img/label-tabular.jpg"></body></html>'];
    if (u.pathname === '/product-page/plain-tin') return ['text/html', '<html><head><title>Plain Tin</title></head><body><img src="/img/not-a-label.jpg"><img src="/img/also-missing.jpg"></body></html>'];
    return null;
  });
  try {
    const r = await scanStore(site.url);
    assert.equal(r.platform, 'sitemap');
    assert.equal(r.products, 3);
    assert.deepEqual(r.panels.map((p) => [p.product, p.panel.calories]), [['Almond Granola', 230], ['Provence Nicoise', 200]]);
    assert.deepEqual(r.productsWithout, ['Plain Tin']);
  } finally { await site.close(); }
});

test('a site with no product list and no sitemap: only the home page is read, and it says so', async () => {
  const site = await practiceSite((u) => (u.pathname === '/' ? ['text/html', '<html><head><title>Tiny Shop</title></head><body><img src="/img/not-a-label.jpg"><img src="/img/label-vertical.jpg"></body></html>'] : null));
  try {
    const r = await scanStore(site.url);
    assert.deepEqual([r.platform, r.noProductsFound, r.panels.length], ['page', true, 1]);
  } finally { await site.close(); }
});

test('a page that builds itself with a script (as Wix pages do) is opened in a browser to find its photos', async () => {
  const site = await practiceSite((u) => (u.pathname === '/product-page/granola'
    ? ['text/html', '<html><head><title>Script Granola</title></head><body><div id="app"></div><script>setTimeout(function(){["not-a-label.jpg","label-vertical.jpg"].forEach(function(n){var i=new Image();i.src="/img/"+n;document.getElementById("app").appendChild(i);});},50);</script></body></html>']
    : null));
  try {
    const r = await scanStore(`${site.url}product-page/granola`);
    assert.deepEqual([r.platform, r.panels.length], ['page', 1]);
    assert.equal(r.panels[0].product, 'Script Granola');
    assert.equal(r.panels[0].panel.calories, 230);
  } finally { await site.close(); }
});

test('the ingredients block is found by position, so a column printed beside it is left out (Top Seedz, Dec 2026)', () => {
  // Word positions as the reader reported them on a real pouch: an address sits in the column to the left,
  // on the same lines as the ingredients, and "Good for You Ingredients" is marketing copy higher up.
  const w = (text, x0, y0, x1, y1) => ({ text, bbox: { x0, y0, x1, y1 } });
  const words = [
    w('Good', 180, 523, 240, 545), w('for', 250, 523, 280, 545), w('You', 290, 523, 350, 545), w('Ingredients', 361, 523, 512, 545),
    w('Top', 92, 753, 120, 767), w('Seedz', 126, 753, 170, 767), w('LLC', 176, 753, 196, 767), w('PO', 92, 773, 112, 786), w('Box', 118, 773, 150, 786), w('157', 156, 773, 190, 786),
    w('INGREDIENTS:', 635, 771, 785, 787), w('Sunflower', 797, 770, 912, 787), w('Seeds*,', 921, 771, 1000, 787),
    w('229', 92, 793, 122, 806), w('W', 128, 793, 150, 806), w('Genesee', 157, 793, 236, 806), w('St', 242, 793, 262, 806),
    w('Pumpkin', 635, 800, 735, 819), w('Seeds*,', 744, 799, 815, 815), w('Maple', 834, 800, 899, 819), w('Syrup*,', 908, 799, 985, 819),
    w('Buffalo,', 92, 812, 160, 826), w('NY', 166, 812, 190, 826), w('14202', 196, 812, 240, 826),
    w('Olive', 635, 828, 687, 844), w('Oil*.', 696, 828, 730, 844), w('*Organic', 740, 828, 832, 848),
    w('MAY', 635, 911, 672, 923), w('CONTAIN:', 680, 911, 765, 923), w('SESAME', 772, 911, 848, 923),
    w('Made', 635, 948, 675, 962), w('in', 681, 948, 695, 962), w('a', 701, 948, 710, 962), w('nut-free', 716, 948, 790, 962), w('facility!', 796, 948, 858, 962),
  ];
  const box = ingredientsBox(words, 1143, 1064);
  assert.ok(box.x0 > 600 && box.x0 < 636, 'starts at the ingredients column, right of the address');
  assert.ok(box.y0 > 745 && box.y0 < 772);
  assert.ok(box.x1 >= 1000);
  assert.ok(box.y1 >= 923 && box.y1 < 948, 'takes the "May contain" line, stops before the next sentence');
  // No "Ingredients:" heading on the photo: nothing to cut out.
  assert.equal(ingredientsBox(words.slice(0, 4), 1143, 1064), null);
});

test('several readings of one block: disagreements are listed with how each was read, and only the settleable are settled', () => {
  const readings = ['Sunflower Seeds*, Pumpkin Seeds*, Maple Syrup*, Ohve OIl*. *Organic', 'Sunflower Seeds*, Pumpkin Seeds*, Maple Syrup*, Ohve OIl*. *Organic',
    'Sunflower Seeds*, Pumpkin Seeds*, Maple Syrup*, Olive OIl*. *Organic', 'Sunflower Seeds*, Pumpkin Seeds*, Maple Syrup*, Ohve OIl*. *Organic'];
  const agreed = consensus(readings);
  assert.equal(agreed.text, readings[0]);
  assert.deepEqual(agreed.uncertain, [{ word: 'Ohve', also: ['Olive'] }]);
  const settled = settleWords(agreed.text, agreed.uncertain);
  assert.equal(settled.text, 'Sunflower Seeds*, Pumpkin Seeds*, Maple Syrup*, Olive Oil*. *Organic');
  assert.deepEqual(settled.fixed.map((f) => [f.from, f.to]), [['Ohve', 'Olive'], ['OIl', 'Oil']]);
  assert.deepEqual(settled.uncertain, []);
  // A word that isn't an everyday ingredient word is never changed; it stays listed for the reviewer.
  const odd = consensus(['Water, Xanthan Gurn, Salt', 'Water, Xanthan Gum, Salt', 'Water, Xanthan Gurn, Salt']);
  const kept = settleWords(odd.text, odd.uncertain);
  assert.equal(kept.text, 'Water, Xanthan Gurn, Salt');
  assert.deepEqual(kept.uncertain, [{ word: 'Gurn', also: ['Gum'] }]);
  assert.deepEqual(consensus(['Oats, Honey', 'Oats, Honey']).uncertain, []);

  // Folding it into a panel: the block reading replaces a mixed-up one, and what was done is said in the flags.
  const panel = parsePanel(['Nutrition Facts\nCalories 160\nTotal Fat 13g 17%\nSodium 0mg 0%\nTotal Carbohydrate 7g 3%\nProtein 7g\nPO Box 157 INGREDIENTS: Sunflower Seeds*,\n229 W Genesee St\n']);
  assert.match(panel.ingredients, /Genesee/);
  applyBlock(panel, { box: { x: 0.5, y: 0.7, w: 0.3, h: 0.2 }, passes: 4, ingredients: agreed.text, uncertain: agreed.uncertain, starred: true, statement: { kind: 'may', text: 'sesame' } });
  assert.equal(panel.ingredients, 'Sunflower Seeds*, Pumpkin Seeds*, Maple Syrup*, Olive Oil*. *Organic. May contain sesame');
  assert.ok(panel.flags.some((f) => /Tidied from the readings: "Ohve" to "Olive", "OIl" to "Oil"/.test(f)));
  assert.ok(panel.flags.some((f) => /also says "May contain sesame"/.test(f)));
  assert.ok(panel.flags.some((f) => /asterisks/.test(f)));
  assert.deepEqual(panel.allergensSeen, ['sesame']);
  // A block reading that caught less of the list than the whole-photo reading is not used.
  const full = parsePanel(['Ingredients: Oats, Almonds, Cane Sugar, Honey, Sea Salt.\n']);
  applyBlock(full, { box: { x: 0, y: 0, w: 1, h: 1 }, passes: 4, ingredients: 'Oats, Almonds', uncertain: [], starred: false, statement: null });
  assert.equal(full.ingredients, 'Oats, Almonds, Cane Sugar, Honey, Sea Salt');
});

test('OCR: a label with the ingredients in a column of their own is read block by block', async () => {
  const read = await readImage(fs.readFileSync(f('label-columns.jpg')));
  const panel = parseRead(read);
  assert.equal(panel.ingredients, 'Sunflower Seeds*, Pumpkin Seeds*, Cane Sugar*, Cinnamon*, Sea Salt. *Organic. May contain sesame');
  assert.ok(read.block.passes >= 4);
  assert.ok(read.block.box.x > 0.45 && read.block.box.y > 0.6 && read.block.box.w < 0.5, 'the block is the lower right of the label');
  assert.equal(panel.calories, 160);
  assert.ok(panel.nutrients.length >= 12);
});
