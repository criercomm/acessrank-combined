import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyImage, looksLikeFileName, summarizeImages } from '../../server/lib/alt-check.js';

const img = (over) => ({ src: 'https://a.test/x.jpg', alt: null, label: '', inLink: false, linkName: '', ...over });

test('file names and numbers are not descriptions', () => {
  for (const t of ['IMG_4032.jpg', 'DSC 0012', '83721994', 'jar_front_02', 'photo(3)']) assert.equal(looksLikeFileName(t), true, t);
  for (const t of ['Roasted tomato sauce, 24 oz jar', '12-pack of oat bars', 'Acme']) assert.equal(looksLikeFileName(t), false, t);
});

test('images are sorted by what a screen reader user gets', () => {
  assert.equal(classifyImage(img({})), 'missing');
  assert.equal(classifyImage(img({ alt: '' })), 'decorative');
  assert.equal(classifyImage(img({ alt: '', inLink: true })), 'empty-link');
  assert.equal(classifyImage(img({ alt: '', inLink: true, linkName: 'Tomato sauce' })), 'decorative');
  assert.equal(classifyImage(img({ alt: 'image' })), 'generic');
  assert.equal(classifyImage(img({ alt: 'A jar of tomato sauce' })), 'described');
});

test('a picture repeated across pages is counted once', () => {
  const out = summarizeImages([{ url: 'a', images: [img({})] }, { url: 'b', images: [img({})] }]);
  assert.equal(out.counts.total, 1);
  assert.equal(out.needsWork, 1);
  assert.equal(out.problems[0].file, 'x.jpg');
});
