import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { closeBrowser, getBrowser } from '../../server/lib/browser.js';
import { slimImage } from '../../server/lib/social-layouts.js';

let browser = null;
try { browser = await getBrowser(); } catch { /* no Chromium on this machine */ }
const skip = browser ? false : 'no Chromium';
after(() => closeBrowser?.());

/** A noisy picture, so it is as heavy as a photo. `clear` leaves the left half transparent. */
async function picture(w, h, { type = 'image/png', clear = false } = {}) {
  const page = await browser.newPage();
  const b = await page.evaluate(({ w, h, type, clear }) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); const d = g.createImageData(w, h);
    for (let i = 0; i < d.data.length; i += 4) { const x = (i / 4) % w; d.data[i] = Math.random() * 255; d.data[i + 1] = x % 255; d.data[i + 2] = 90; d.data[i + 3] = clear && x < w / 2 ? 0 : 255; }
    g.putImageData(d, 0, 0); return c.toDataURL(type, 0.95).split(',')[1];
  }, { w, h, type, clear });
  await page.close();
  return Buffer.from(b, 'base64');
}
async function size(data, type) {
  const page = await browser.newPage();
  const s = await page.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }, `data:${type};base64,${data.toString('base64')}`);
  await page.close();
  return s;
}

test('an oversized picture comes down to 1920 pixels as a JPEG', { skip }, async () => {
  const r = await slimImage(await picture(2400, 1600), 'image/png');
  assert.equal(r.contentType, 'image/jpeg');
  assert.deepEqual(await size(r.data, r.contentType), [1920, 1280]);
});

test('a heavy flat PNG keeps its size but becomes a JPEG', { skip }, async () => {
  const r = await slimImage(await picture(1200, 1200), 'image/png');
  assert.equal(r.contentType, 'image/jpeg');
  assert.deepEqual(await size(r.data, r.contentType), [1200, 1200]);
});

test('a picture with transparency stays a PNG', { skip }, async () => {
  const r = await slimImage(await picture(2400, 1200, { clear: true }), 'image/png');
  assert.equal(r.contentType, 'image/png');
  assert.equal(r.data[25], 6, 'still has an alpha channel');
});

test('small pictures, right-sized JPEGs and GIFs are left alone', { skip }, async () => {
  assert.equal(await slimImage(await picture(200, 200), 'image/png'), null);
  assert.equal(await slimImage(await picture(1200, 1200, { type: 'image/jpeg' }), 'image/jpeg'), null);
  assert.equal(await slimImage(Buffer.from('GIF89a'), 'image/gif'), null);
});
