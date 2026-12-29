import test from 'node:test';
import assert from 'node:assert/strict';
import { aiTips, isProductPage } from '../../server/lib/ai-tips.js';

const page = (url, productData) => ({ url, seoRaw: { productData } });
const ids = (t) => t.map((x) => x.id);

test('only a single product counts as a product page', () => {
  assert.ok(isProductPage('https://a.com/products/granola'));
  assert.ok(isProductPage('https://a.com/product/granola/'));
  assert.ok(!isProductPage('https://a.com/products'));
  assert.ok(!isProductPage('https://a.com/collections/all'));
});

test('product data: missing, incomplete and complete', () => {
  assert.match(aiTips([page('https://a.com/products/x', { present: false, price: false, stock: false })])[0].title, /Add product data/);
  assert.match(aiTips([page('https://a.com/products/x', { present: true, price: true, stock: false })])[0].detail, /doesn’t say whether it’s in stock/);
  assert.match(aiTips([page('https://a.com/products/x', { present: true, price: false, stock: false })])[0].detail, /the price or whether/);
  assert.deepEqual(aiTips([page('https://a.com/products/x', { present: true, price: true, stock: true })]), []);
  // A home page with no product data is not a problem.
  assert.deepEqual(aiTips([page('https://a.com/', { present: false, price: false, stock: false })]), []);
});

test('llms.txt: only a plain "not there" is mentioned', () => {
  assert.deepEqual(ids(aiTips([], { status: 404 })), ['llmsTxt']);
  assert.deepEqual(ids(aiTips([], { status: 200, html: true })), ['llmsTxt'], 'a store that answers every address with a web page');
  for (const r of [{ status: 200, html: false }, { status: 403 }, { status: 503 }, null]) assert.deepEqual(aiTips([], r), []);
});
