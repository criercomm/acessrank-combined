/**
 * The keyboard walk-through against the practice store (tests/fixtures/walk-store).
 * "broken" plants the problems a human tester found on a real Shopify store in Dec 2026;
 * "good" is the same store with them fixed, so a check that cries wolf fails here too.
 */
process.env.SCAN_ALLOW_PRIVATE = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startWalkStore } from '../fixtures/walk-store/server.mjs';

const { runWalkthrough, closeWalkBrowser, ownerOf } = await import('../../server/lib/walkthrough.js');
const { closeBrowser } = await import('../../server/lib/browser.js');

let broken; let good; let brokenStore; let goodStore; let otherBroken; let otherGood; let otherBrokenStore; let otherGoodStore;

before(async () => {
  brokenStore = await startWalkStore({ mode: 'broken' });
  goodStore = await startWalkStore({ mode: 'good' });
  broken = await runWalkthrough(brokenStore.url);
  good = await runWalkthrough(goodStore.url);
  // The same store served the way a WordPress, Wix or custom site would serve it.
  otherBrokenStore = await startWalkStore({ mode: 'broken', platform: 'other' });
  otherGoodStore = await startWalkStore({ mode: 'good', platform: 'other' });
  otherBroken = await runWalkthrough(otherBrokenStore.url);
  otherGood = await runWalkthrough(otherGoodStore.url);
});

after(async () => {
  await closeWalkBrowser();
  await closeBrowser();
  await brokenStore?.close();
  await goodStore?.close();
  await otherBrokenStore?.close();
  await otherGoodStore?.close();
});

const has = (r, pattern, re) => r.findings.some((f) => f.pattern === pattern && re.test(`${f.step} ${f.detail}`));

test('every step runs on the practice store', () => {
  for (const r of [broken, good]) {
    assert.deepEqual(r.steps.filter((s) => s.status === 'skipped').map((s) => `${s.label}: ${s.note}`), []);
  }
});

test('pop-ups, the menu, the gallery and the cart drawer must hold focus (P01)', () => {
  assert.ok(has(broken, 'P01', /Save 10% off.*focus stays behind/));
  assert.ok(has(broken, 'P01', /Phone menu.*Tab moves out/));
  assert.ok(has(broken, 'P01', /Phone menu.*Escape doesn't close/));
  assert.ok(has(broken, 'P01', /photo gallery opens, keyboard focus stays behind/));
  assert.ok(has(broken, 'P01', /cart drawer opens, keyboard focus stays behind/));
  assert.ok(has(broken, 'P01', /Cart drawer While the cart drawer is open, Tab moves out/));
});

test('the cart keeps the shopper in place and says what changed (P02, P04)', () => {
  assert.ok(has(broken, 'P02', /Cart drawer: remove item/));
  assert.ok(has(broken, 'P02', /Cart page: remove item/));
  assert.ok(has(broken, 'P04', /Cart drawer: remove item/));
  assert.ok(has(broken, 'P04', /Product page: quantity/));
});

test('names, roles, autofill, faint outlines, moving content and dead tab stops', () => {
  assert.ok(has(broken, 'P08', /"Send my code".*"Send Form"/));
  assert.ok(has(broken, 'P08', /Shows 1 on the cart icon.*"View Cart"/));
  assert.ok(has(broken, 'P09', /announced as a button/));
  assert.ok(has(broken, 'P09', /Looks disabled/));
  assert.ok(has(broken, 'P18', /autocomplete/));
  assert.ok(has(broken, 'P10', /outline is/));
  assert.ok(has(broken, 'P10', /icon is/));
  assert.ok(has(broken, 'P06', /pause button is off screen/));
  assert.ok(has(broken, 'P05', /Pause press logos/));
  assert.ok(has(broken, 'P12', /not a button, link or form field/));
});

test('the checks added from the Freshé human test (v0.2)', () => {
  assert.ok(has(broken, 'P15', /Small meals, big protein.*isn't marked as a heading/));
  assert.ok(has(broken, 'P15', /product card shows no product name/));
  assert.ok(has(broken, 'P15', /Cart page \(empty\).*no main heading/));
  assert.ok(has(broken, 'P14', /store-title\.png/));
  assert.ok(has(broken, 'P14', /only repeats the heading next to it/));
  assert.ok(has(broken, 'P11', /"Sold out" on a disabled button/));
  assert.ok(has(broken, 'P10', /"Add to cart" has no border or fill/));
  assert.ok(has(broken, 'P18', /asks for "name"/));
  assert.ok(has(broken, 'P08', /both announced as "Page 2"/));
  assert.ok(has(broken, 'P03', /Tab can't reach it/));
  assert.ok(has(broken, 'P07', /carousel has no Previous or Next/));
  assert.ok(has(broken, 'P07', /How subscriptions work.*keyboard can't reach/));
  assert.ok(has(broken, 'P09', /"5 stars" filter.*switched on/));
  assert.ok(has(broken, 'P04', /filtering by "5 stars"/));
  assert.ok(has(broken, 'P04', /announced while the page loaded.*Showing 3 reviews/));
  assert.ok(has(broken, 'P16', /"Sort by" dropdown loads a new page/));
  assert.ok(has(broken, 'P02', /cancelling the review form/));
  assert.ok(has(broken, 'P17', /Add Sold Out Tin.*nothing on screen/));
});

test('quick view, the empty cart drawer and tab order (v0.4)', () => {
  const step = (r, re) => r.steps.find((x) => re.test(x.label));
  for (const r of [broken, good, otherBroken, otherGood]) {
    assert.match(step(r, /quick view/).note, /Opened with "Quick view/);
    assert.equal(step(r, /cart is empty/).status, 'done');
  }
  assert.ok(has(broken, 'P01', /Quick view.*quick view opens, keyboard focus stays behind/));
  assert.ok(has(broken, 'P01', /Quick view.*Tab moves out of it/));
  assert.ok(has(broken, 'P03', /Quick view.*"Purchase options" choices can be picked with a mouse, but Tab skips them/));
  assert.ok(has(broken, 'P03', /Quick view \(open\).*Tab can't reach it/), 'photo thumbnails that only a mouse can use');
  assert.ok(has(broken, 'P04', /quick view opens, a status message is written 30 times/));
  assert.ok(has(broken, 'P19', /"Tin sizes" has a tab position set by hand/));
  assert.ok(has(broken, 'P19', /in the quick view: it goes from "View full details" backwards along the row to "Shipping and returns"/));
  // The drawer fails the same way empty as it does with an item in it: that is one fault, reported once.
  assert.equal(broken.findings.filter((f) => f.step === 'Empty cart drawer' && f.pattern === 'P01').length, 0);
  assert.ok(has(broken, 'P01', /cart drawer opens, keyboard focus stays behind/));
});

test('cookie banners, form boxes named only by a hint, and enlarged text (v0.5)', () => {
  for (const r of [broken, otherBroken]) {
    assert.ok(has(r, 'P20', /left open \(phone\).*completely covers/), 'banner on a phone');
    assert.ok(has(r, 'P20', /left open \(computer\).*completely covers/), 'banner on a computer');
    assert.ok(has(r, 'P21', /hint "Shop name", which disappears/));
    assert.ok(has(r, 'P21', /hint "Your town", which disappears/));
    assert.ok(has(r, 'P22', /hint "Shop name" is 1\.\d+:1.*needs 4\.5:1/));
    assert.ok(has(r, 'P23', /Home page \(enlarged\).*scrolls sideways by \d+ pixels/));
    assert.equal(r.findings.filter((f) => f.pattern === 'P21' && f.bestPractice).length, 0);
  }
  // The fixed store has the same banner. It leaves room for it, and the check really ran.
  assert.match(good.steps.find((x) => /Cookie banner: leave it open/.test(x.label)).note, /phone: 0 of \d+ controls covered; computer: 0 of \d+ controls covered/);
});

test('each finding says whose code it is in (v0.4.1)', () => {
  const at = (selector, html = '') => ownerOf({ body: false, selector, html });
  assert.deepEqual(at('#shop-hcaptcha-badge-container > div.info > ul.links > li:nth-of-type(1) > a.privacy'), { kind: 'platform', name: 'Shopify' });
  assert.deepEqual(at('div.jdgm-rev-widg > div.jdgm-histogram__row'), { kind: 'app', name: 'Judge.me reviews' });
  assert.deepEqual(at('div.sealsubs-target-element > span.sls-more-info-text'), { kind: 'app', name: 'Seal Subscriptions' });
  assert.deepEqual(at('#x', '<button class="klaviyo-close-form">'), { kind: 'app', name: 'Klaviyo' });
  assert.deepEqual(at('#ProductSubmitButton-template--1__main'), { kind: 'theme', name: '' });
  assert.deepEqual(ownerOf(null), { kind: 'theme', name: '' });
  // The practice store has no apps: everything is the theme's.
  assert.ok(broken.findings.every((f) => f.owner.kind === 'theme'));
  assert.deepEqual(broken.owners, { theme: broken.findings.length, app: 0, platform: 0 });
});

test('a store that opens products in place, with no pop-up, gets the same checks (v0.4.2)', async () => {
  const out = {};
  for (const mode of ['broken', 'good']) {
    const store = await startWalkStore({ mode, quick: 'inpage' });
    try { out[mode] = await runWalkthrough(store.url); assert.deepEqual(store.cartItems(), []); } finally { await store.close(); }
    assert.match(out[mode].steps.find((x) => /quick view/.test(x.label)).note, /Opened in the page with "Provence Tin" on \/pages\/shop/);
  }
  assert.ok(has(out.broken, 'P02', /Quick view After a product is opened from the list, keyboard focus is left at the top of the page/));
  assert.ok(has(out.broken, 'P03', /Quick view The "Purchase options" choices can be picked with a mouse, but Tab skips them/));
  assert.deepEqual(out.good.findings.filter((f) => /Quick view/.test(f.step)).map((f) => `${f.pattern}: ${f.detail}`), []);
});

test('if adding to the cart crashes the tab, the drawer is still tested from the header (v0.4.3)', async () => {
  const store = await startWalkStore({ mode: 'broken' });
  process.env.WALK_FORCE_DRAWER_FALLBACK = '1';
  let r;
  try { r = await runWalkthrough(store.url); } finally { delete process.env.WALK_FORCE_DRAWER_FALLBACK; }
  assert.deepEqual(store.cartItems(), []);
  await store.close();
  const step = r.steps.find((x) => /Add to cart/.test(x.label));
  assert.equal(step.status, 'note');
  assert.match(step.note, /opened from the cart button in the header instead and tested there/);
  assert.ok(has(r, 'P02', /Cart drawer: remove item/));
  assert.ok(has(r, 'P01', /While the cart drawer is open, Tab moves out/));
});

test('a store that refuses its product list for a while is still shopped (v0.4.5)', async () => {
  const store = await startWalkStore({ mode: 'good', listRefused: true });
  let r;
  try { r = await runWalkthrough(store.url); assert.deepEqual(store.cartItems(), []); } finally { await store.close(); }
  assert.deepEqual(r.steps.filter((x) => x.status === 'skipped').map((x) => `${x.label}: ${x.note}`), []);
  assert.match(r.steps.find((x) => /Find a product/.test(x.label)).note, /Found a product another way, because the store's product list answered 430/);
  assert.ok(r.steps.some((x) => /Add to cart/.test(x.label) && x.status === 'done'), 'the cart steps still ran');
  assert.equal(r.browser, 'Google Chrome');
});

test('the fixed store passes', () => {
  assert.deepEqual(good.findings.map((f) => `${f.pattern} ${f.step}: ${f.detail}`), []);
});

test('it leaves the cart empty and never goes to checkout', () => {
  assert.deepEqual(brokenStore.cartItems(), []);
  assert.deepEqual(goodStore.cartItems(), []);
  assert.match(broken.notes.join(' '), /did not go to checkout/);
});

test('a store that is not on Shopify is shopped the same way', () => {
  for (const r of [otherBroken, otherGood]) {
    assert.deepEqual(r.steps.filter((s) => s.status === 'skipped').map((s) => `${s.label}: ${s.note}`), []);
    assert.notEqual(r.site.platform, 'Shopify');
  }
  // The product came from the sitemap, the cart from the store's own addresses.
  assert.ok(has(otherBroken, 'P01', /cart drawer opens, keyboard focus stays behind/));
  assert.ok(has(otherBroken, 'P02', /Cart drawer: remove item/));
  assert.ok(has(otherBroken, 'P02', /Cart page: remove item/));
  assert.ok(has(otherBroken, 'P04', /Cart page: change quantity/));
  assert.ok(has(otherBroken, 'P17', /Add Sold Out Tin.*nothing on screen/));
  assert.ok(has(otherBroken, 'P15', /Cart page \(empty\).*no main heading/));
  assert.deepEqual(otherGood.findings.map((f) => `${f.pattern} ${f.step}: ${f.detail}`), []);
  assert.match(otherBroken.notes.join(' '), /thrown away/);
});
