#!/usr/bin/env node
/**
 * Find and read the nutrition and ingredient panels in a store's product photos.
 *
 *   npm run nutrition -- https://store.com                    # every product
 *   npm run nutrition -- https://store.com --product handle   # one product
 *   npm run nutrition -- https://store.com --max 1500         # a very large store (the default limit is 600 photos)
 *   npm run nutrition -- --files label.jpg other.png          # photos saved on this computer
 *
 * It reads with free OCR on this computer; nothing is sent to an outside service. Results go to
 * nutrition-results/<store>/: "Review.html" (each photo beside what was read, doubtful values marked) and
 * "Data.json". Every value must be checked against the photo by a person before it is used.
 * A photo takes a few seconds; a panel takes about ten more.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.LOG_LEVEL ||= 'error'; // keep the browser's housekeeping lines out of the output
const { scanStore, scanFiles, reviewHtml, closeOcr } = await import('../server/lib/nutrition.js');
const { closeBrowser } = await import('../server/lib/browser.js');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const fi = args.indexOf('--files');
const files = fi >= 0 ? args.slice(fi + 1).filter((a) => !a.startsWith('--')) : [];
const url = args.find((a) => /^https?:\/\//.test(a));
if (!url && !files.length) {
  console.error('Usage: npm run nutrition -- https://store.com [--product handle] [--max 80]\n       npm run nutrition -- --files photo.jpg [more.png ...]');
  process.exit(1);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const name = url ? new URL(url).hostname.replace(/^www\./, '') : 'Files';
const outDir = path.join(root, 'nutrition-results', name);
fs.mkdirSync(outDir, { recursive: true });

let result;
try {
  if (files.length) {
    console.log(`Reading ${files.length} photo${files.length === 1 ? '' : 's'}...`);
    result = await scanFiles(files.map((f) => path.resolve(f)));
  } else {
    console.log(`Looking through the product photos on ${name}...`);
    result = await scanStore(url, {
      product: opt('--product'), maxImages: Number(opt('--max')) || 600,
      onProgress: ({ done, found, products, productsDone }) => { if (process.stdout.isTTY) process.stdout.write(`\r  product ${Math.min(productsDone + 1, products)} of ${products}, ${done} photos looked at, ${found} panel${found === 1 ? '' : 's'} found   `); },
    });
    if (process.stdout.isTTY) process.stdout.write('\n');
  }
} catch (err) {
  console.error(`\nCouldn't do it: ${String(err.message).split('\n')[0]}`);
  await closeOcr(); await closeBrowser(); process.exit(1);
}
await closeOcr(); await closeBrowser();

fs.writeFileSync(path.join(outDir, 'Review.html'), reviewHtml(result));
// The saved data leaves out embedded photos (they can be huge); the review page keeps them.
fs.writeFileSync(path.join(outDir, 'Data.json'), JSON.stringify({ ...result, panels: result.panels.map((p) => ({ ...p, src: p.src.startsWith('data:') ? p.file : p.src })) }, null, 2));

console.log(`\n${result.panels.length} panel${result.panels.length === 1 ? '' : 's'} found in ${result.imagesChecked} photo${result.imagesChecked === 1 ? '' : 's'}${result.products ? ` across ${result.productsDone} product${result.productsDone === 1 ? '' : 's'}` : ''}, ${Math.round(result.durationMs / 1000)}s`);
if (result.stopped) console.log(`  It stopped early because ${result.stopped} (${result.productsDone} of ${result.products} products done). Use --max to go further.`);
if (result.productsWithout?.length) console.log(`  No panel found for ${result.productsWithout.length} product${result.productsWithout.length === 1 ? '' : 's'}: ${result.productsWithout.slice(0, 15).join(', ')}${result.productsWithout.length > 15 ? ' and more' : ''}`);
for (const x of result.panels) {
  const p = x.panel;
  console.log(`\n  ${x.product}${x.position > 1 ? ` (photo ${x.position})` : ''}`);
  console.log(`    ${p.found.nutrition ? `${p.nutrients.length} nutrients read: ${p.counts.ok} check out, ${p.counts.doubt} doubtful, ${p.counts.unverified} to confirm by eye` : 'no nutrition facts read'}; ingredients ${p.found.ingredients ? 'read' : 'not read'}`);
  for (const f of p.flags) console.log(`    ! ${f}`);
}
if (result.errors.length) console.log(`\n  ${result.errors.length} photo${result.errors.length === 1 ? '' : 's'} couldn't be read.`);
console.log(`\nOpen ${path.relative(root, path.join(outDir, 'Review.html'))} to review. Nothing here is safe to publish until a person has checked it against the photos.`);
process.exit(0);
