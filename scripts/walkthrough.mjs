#!/usr/bin/env node
/**
 * Run the keyboard walk-through on a store and print what it found, in plain language.
 *   npm run walk -- https://freshemeals.com
 *   npm run walk -- --fixture broken      (the practice store with known problems)
 *   npm run walk -- --fixture good        (the same store with them fixed)
 *   npm run walk -- https://freshemeals.com --product /products/accessibility-test-product
 *   add --checkout --permission "who, when" to walk on into checkout (client stores only)
 *   add --json to print the raw result instead
 */
const args = process.argv.slice(2);
const json = args.includes('--json');
const fixtureIndex = args.indexOf('--fixture');
const productIndex = args.indexOf('--product');
const product = productIndex !== -1 ? args[productIndex + 1] : null;
const permissionIndex = args.indexOf('--permission');
const permission = permissionIndex !== -1 ? args[permissionIndex + 1] : '';
const level = args.includes('--checkout') ? 'checkout' : 'free';
let target = args.find((a, i) => !a.startsWith('--') && !(fixtureIndex !== -1 && i === fixtureIndex + 1) && !(productIndex !== -1 && i === productIndex + 1) && !(permissionIndex !== -1 && i === permissionIndex + 1));
let store;

if (fixtureIndex !== -1) {
  process.env.SCAN_ALLOW_PRIVATE = '1';
  const { startWalkStore } = await import('../tests/fixtures/walk-store/server.mjs');
  store = await startWalkStore({ mode: args[fixtureIndex + 1] || 'broken' });
  target = store.url;
}
if (!target) {
  console.error('usage: npm run walk -- <store address> [--product /products/<handle>] [--checkout --permission "who, when"] | --fixture <broken|good> [--json]');
  process.exit(1);
}

const { runWalkthrough, closeWalkBrowser } = await import('../server/lib/walkthrough.js');
const { closeBrowser } = await import('../server/lib/browser.js');

try {
  const r = await runWalkthrough(target, { product, level, permission });
  if (json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(`\nKeyboard walk-through of ${r.url}  (${(r.durationMs / 1000).toFixed(0)}s)`);
    if (r.site) console.log(`Theme: ${r.site.theme || r.site.platform}${r.site.themeVersion ? ` ${r.site.themeVersion}` : ""}${r.site.apps.length ? `  Apps: ${r.site.apps.join(", ")}` : ""}\n`);
    console.log('Steps');
    for (const s of r.steps) console.log(`  ${s.status === 'done' ? '[done]   ' : s.status === 'note' ? '[note]   ' : '[skipped]'} ${s.label}${s.note ? `  - ${s.note}` : ''}`);
    console.log(`\nFound ${r.findings.length}: ${r.counts.high || 0} high, ${r.counts.medium || 0} medium, ${r.counts.low || 0} low\n`);
    for (const f of r.findings) {
      console.log(`  [${f.severity.toUpperCase()}] ${f.pattern} ${f.title}${f.wcag ? ` (WCAG ${f.wcag})` : ''}${f.count > 1 ? `  x${f.count}` : ''}`);
      console.log(`         ${f.step}: ${f.detail}`);
      if (f.element?.selector) console.log(`         on: ${f.element.selector}${f.count > 1 ? ` and ${f.count - 1} more like it` : ''}`);
    }
    console.log(`\n${r.notes.join('\n')}\n`);
  }
} catch (err) {
  console.error(`Walk-through failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await closeWalkBrowser();
  await closeBrowser();
  if (store) await store.close();
}
