import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

process.env.NODE_ENV = 'test';
process.env.SCAN_ALLOW_PRIVATE = '1';
process.env.IP_HASH_SALT = 'alt-check-test-only-long-enough-12345';
process.env.LOG_LEVEL = 'error';
const { runAltCheck } = await import('../../server/lib/scanner.js');
const { getBrowser, closeBrowser } = await import('../../server/lib/browser.js');
const photo = fs.readFileSync(new URL('../fixtures/nutrition/label-vertical.jpg', import.meta.url));

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  let downloads = 0;
  const cdn = await serve(t, (req, res) => {
    downloads++;
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(photo);
  });
  const shop = await serve(t, (req, res) => {
    if (!req.url.startsWith('/products/')) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><title>Store</title>
      <img src="${cdn}/label.jpg?v=2" alt="IMG_001.jpg">
      <img src="/unavailable.jpg">
      <img src="${cdn}/side.jpg" alt="Side of the jar">
      <img src="${cdn}/border.jpg" alt="">`);
  });
  return { url: shop + '/products/granola', downloads: () => downloads };
}

test('flagged CDN photos get bounded previews without extra requests, broken images keep their findings', async t => {
  t.after(closeBrowser);
  const store = await fixture(t);
  const result = await runAltCheck(store.url);
  assert.equal(result.needsWork, 2);
  assert.equal(store.downloads(), 3);
  const [label, broken] = result.problems;
  assert.equal(label.file, 'label.jpg');
  assert.match(label.preview, /^data:image\/webp;base64,/);
  assert.ok(label.preview.length <= 24576);
  assert.equal(broken.file, 'unavailable.jpg');
  assert.equal(broken.preview, undefined);
});

const built = fs.existsSync(new URL('../../dist/alt-check/index.html', import.meta.url));
test('food beta link and one-use handoff from a real checker result to the editable audit', {
  skip: !built && 'Build the site first with npm run build',
}, async t => {
  t.after(closeBrowser);
  const { default: app } = await import('../../server/app.js');
  const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
  _setStoreForTests(new MemoryStore());
  const base = await serve(t, app);
  const store = await fixture(t);
  const browser = await getBrowser();
  const page = await browser.newPage({ viewport: { width: 375, height: 810 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(12000);
  const posts = [];
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
  await page.goto(base + '/food', { waitUntil: 'domcontentloaded' });
  await page.locator('.fd-beta a').click();
  await page.waitForURL(base + '/beta');
  assert.ok(await page.locator('#beta-website').isVisible());
  await page.goto(base + '/alt-check');
  await page.locator('#ac-url').fill(store.url + '?utm_source=test#details');
  await page.getByRole('button', { name: 'Check images' }).click();
  const preview = page.locator('.ac-preview img');
  await preview.scrollIntoViewIfNeeded();
  assert.ok(await preview.evaluate(async img => {
    await img.decode();
    return img.naturalWidth > 0 && Math.max(img.naturalWidth, img.naturalHeight) <= 200;
  }));
  assert.match(await page.locator('.ac-list').innerText(), /Preview unavailable/);
  assert.equal(store.downloads(), 3);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 810 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no overflow at ' + width);
  }
  await page.locator('#ac-url').fill('different.example');
  await page.locator('[data-ac-audit]').press('Enter');
  await page.waitForURL(base + '/home#audit');
  const field = page.locator('#audit-url');
  assert.equal(await field.inputValue(), store.url);
  assert.ok(await field.isEditable());
  assert.equal(await page.locator('#audit-email').inputValue(), '');
  assert.deepEqual(posts, [base + '/api/alt-check']);
  await page.goto(base + '/alt-check');
  await page.goto(base + '/home#audit');
  assert.equal(await field.inputValue(), '');

  // The normal input is a bare domain. A clean result still leads to the full audit.
  await page.route('**/api/alt-check', route => route.fulfill({ json: {
    ok: true, pagesChecked: 1, counts: { total: 1, decorative: 0 }, problems: [], needsWork: 0,
  } }));
  await page.goto(base + '/alt-check');
  await page.locator('#ac-url').fill('store.example');
  await page.getByRole('button', { name: 'Check images' }).click();
  await page.locator('[data-ac-audit]').click();
  await page.waitForURL(base + '/home#audit');
  assert.equal(await field.inputValue(), 'https://store.example/');
  assert.equal(await page.locator('#audit-email').inputValue(), '');
  assert.ok(posts.every(url => url === base + '/api/alt-check'));
});
