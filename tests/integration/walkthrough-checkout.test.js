/** The checkout level of the keyboard walk-through, against the practice store's stand-in checkout. */
process.env.SCAN_ALLOW_PRIVATE = '1';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startWalkStore } from '../fixtures/walk-store/server.mjs';

const { runWalkthrough, closeWalkBrowser } = await import('../../server/lib/walkthrough.js');
const { closeBrowser } = await import('../../server/lib/browser.js');
const permission = 'Practice store owner, test run';

after(async () => { await closeWalkBrowser(); await closeBrowser(); });

async function run(mode, checkout, options) {
  const store = await startWalkStore({ mode, checkout });
  try { return { r: await runWalkthrough(store.url, options), log: store.checkoutLog }; } finally { await store.close(); }
}

test('checkout is refused without permission', async () => {
  await assert.rejects(runWalkthrough('http://127.0.0.1:1/', { level: 'checkout' }), /needs the store's permission/);
});

test('reaches checkout by keyboard, submits nothing and records the permission', async () => {
  const { r, log } = await run('good', 'open', { level: 'checkout', permission });
  assert.equal(r.checkout.reached, true, r.checkout.note);
  assert.equal(r.checkout.permission, permission);
  assert.ok(r.checkout.stops.includes('Pay now'), r.checkout.stops.join(', '));
  assert.equal(log.visits, 1);
  assert.deepEqual(log.posts, []);
  assert.deepEqual(r.findings.filter((f) => f.step === 'Checkout' && f.pattern === 'P03'), []);
});

test('reports a checkout field Tab cannot reach', async () => {
  const { r } = await run('broken', 'open', { level: 'checkout', permission });
  assert.ok(r.findings.some((f) => f.step === 'Checkout' && f.pattern === 'P03' && /Apartment/.test(f.detail)), r.checkout.note);
});

test('stops at a "prove you are human" check', async () => {
  const { r, log } = await run('good', 'challenge', { level: 'checkout', permission });
  assert.equal(r.checkout.humanCheck, true);
  assert.equal(r.checkout.reached, false);
  assert.deepEqual(log.posts, []);
});

test('the free level still never reaches checkout', async () => {
  const { r, log } = await run('good', 'open', {});
  assert.equal(r.checkout, null);
  assert.equal(log.visits, 0);
});
