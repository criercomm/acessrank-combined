import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findings, nameIn } from './rules.mjs';
const t = (stop, said, more = {}) => ({ stop, said, element: 'a', name: '', ...more });
const ids = (h) => findings({ headings: ['x'], ...h }).map((f) => f.id);

test('names survive once the reader’s own words are removed', () => {
  assert.equal(nameIn('Provence Tin, link'), 'Provence Tin');
  assert.equal(nameIn('link, graphic'), '');
  assert.equal(nameIn('main landmark, button, Add to cart'), 'Add to cart');
});
test('silent, nameless and file-name stops are flagged', () => {
  assert.deepEqual(ids({ tabs: [t(1, '')] }), ['L1']);
  assert.deepEqual(ids({ tabs: [t(1, 'link')] }), ['L2']);
  assert.deepEqual(ids({ tabs: [t(1, 'button, unlabelled')] }), ['L2']);
  assert.deepEqual(ids({ tabs: [t(1, 'link, hero_final2.jpg')] }), ['L3']);
});
test('a control named with one of the reader’s own words is fine', () => {
  assert.deepEqual(ids({ tabs: [t(1, 'button, Search', { name: 'Search' }), t(2, 'Menu, button', { name: 'Menu' })] }), []);
});
test('same words, different pages', () => {
  assert.deepEqual(ids({ tabs: [t(1, 'link, Learn more', { href: '/a' }), t(2, 'link, Learn more', { href: '/b' })] }), ['L4']);
  assert.deepEqual(ids({ tabs: [t(1, 'link, Soup', { href: '/a' }), t(2, 'link, Soup', { href: '/a' })] }), []);
});
test('no headings, and a silent cart', () => {
  assert.deepEqual(ids({ headings: [] }), ['L5']);
  assert.deepEqual(ids({ cart: { product: 'Soup', said: [], pageSaid: [] } }), ['L6']);
  assert.deepEqual(ids({ cart: { product: 'Soup', said: [], pageSaid: ['Added'] } }), ['L7']);
  assert.deepEqual(ids({ cart: { product: 'Soup', said: ['Added'], pageSaid: [] } }), []);
});

test('button instructions and dialog metadata are not cart confirmations', () => {
  const check = (...said) => ids({ cart: { product: 'Soup', said, pageSaid: [] } });
  assert.deepEqual(check('unavailable'), ['L8']);
  assert.deepEqual(check('You are currently on a button. To click this button, press Control-Option-Space.'), ['L8']);
  assert.deepEqual(check('Your cart web dialog with 12 items'), ['L8']);
  assert.deepEqual(check('unavailable', 'Soup added to your cart'), []);
  assert.deepEqual(check('One item in your basket'), []);
  assert.deepEqual(check('This item is sold out'), []);
});
