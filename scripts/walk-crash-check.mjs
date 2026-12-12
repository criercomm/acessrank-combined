#!/usr/bin/env node
/**
 * Why does a store's page crash the walk-through's browser after Add to cart?
 *
 *   npm run walk:crash                                  # Freshé's test product
 *   npm run walk:crash -- https://store.com/products/x  # any product page
 *
 * It presses Add to cart on the product page several times, each time in a fresh browser with ONE of the
 * walk-through's settings switched on, then with all of them, then with possible fixes. The setting whose
 * run crashes is the cause. It takes about two minutes, never goes to checkout, and empties the cart
 * after each try. Results print here and are saved to walk-results/Crash Check.txt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import config from '../server/lib/config.js';

const require = createRequire(import.meta.url);
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const target = process.argv.slice(2).find((a) => /^https?:/.test(a)) || 'https://freshemeals.com/products/accessibility-test-product';
const origin = new URL(target).origin;
const ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--mute-audio'];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const guard = (route) => {
  const req = route.request();
  if (['websocket', 'eventsource'].includes(req.resourceType())) return route.abort();
  if (/\/checkouts?\b|\/checkout\b/i.test(new URL(req.url()).pathname) && req.isNavigationRequest()) return route.abort();
  return route.continue();
};
const all = { route: guard, axe: true, ctx: { reducedMotion: 'reduce', serviceWorkers: 'block', userAgent: config.scanner.userAgent, extraHTTPHeaders: { 'X-Accessrank-Scanner': 'walk crash-check' } } };

// Round 1 (Dec 2026, Freshé): every try crashed, even the plain browser and a visible window, so none of the
// walk-through's settings is the cause. The page dies in Playwright's own Chromium right after Shopify starts
// preloading checkout files. Round 2 tries the two things left: don't load those files, or use real Chrome.
const noCheckoutFiles = (route) => (/\/cdn\/shopifycloud\/checkout-web\//.test(route.request().url()) ? route.abort() : guard(route));
const TRIES = [
  { name: 'Plain test browser (crashed last time; here to compare)' },
  { name: 'Fix D: plain test browser, checkout preload files blocked', route: (r) => (/\/cdn\/shopifycloud\/checkout-web\//.test(r.request().url()) ? r.abort() : r.continue()) },
  { name: 'Fix E: everything on, checkout preload files blocked', ...all, route: noCheckoutFiles },
  { name: 'Fix F: your real Google Chrome, nothing switched on', channel: 'chrome' },
  { name: 'Fix G: your real Google Chrome, everything on', ...all, channel: 'chrome' },
];

const lines = [];
const say = (t) => { console.log(t); lines.push(t); };
say(`Crash check for ${target}\n`);

for (const [i, t] of TRIES.entries()) {
  let browser; let result = ''; let crashed = false; const last = [];
  try {
    browser = await chromium.launch({ channel: t.channel || 'chromium', headless: !t.headed, args: [...ARGS, ...(t.args || [])] });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', ...(t.ctx || {}) });
    if (t.axe) await ctx.addInitScript({ content: `if (window.top === window) {\n${AXE}\n}` });
    if (t.route) await ctx.route('**/*', t.route);
    if (t.sameOriginGuard) await ctx.route((u) => u.origin === origin, guard);
    const page = await ctx.newPage();
    page.on('crash', () => { crashed = true; });
    page.on('request', (r) => { try { const u = new URL(r.url()); last.push(`${r.resourceType()} ${u.hostname}${u.pathname.slice(0, 50)}`); if (last.length > 5) last.shift(); } catch { /* ignore */ } });
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await wait(1500);
    // Close a cookie banner or pop-up if one is in the way.
    await page.keyboard.press('Escape').catch(() => {});
    const add = page.locator('form[action*="/cart/add"] button[type="submit"], button[name="add"]').first();
    await add.focus({ timeout: 5000 });
    const answered = page.waitForResponse((r) => /\/cart\/add/.test(r.url()), { timeout: 10000 }).then((r) => r.status()).catch(() => null);
    await page.keyboard.press('Enter');
    const status = await answered;
    for (let k = 0; k < 16 && !crashed; k++) await wait(500); // the drawer opens and settles
    if (crashed) result = `CRASHED after add to cart (store answered ${status ?? 'nothing'}). Last loads: ${last.join(', ')}`;
    else {
      const drawer = await page.evaluate(() => { const d = document.querySelector('cart-drawer, #CartDrawer'); return d ? (d.classList.contains('active') ? 'drawer open' : 'drawer closed') : 'no drawer'; }).catch((e) => `page unreadable (${e.message.split('\n')[0].slice(0, 60)})`);
      result = `ok (store answered ${status ?? 'nothing'}, ${drawer})`;
      await page.evaluate(() => fetch('/cart/clear.js', { method: 'POST' })).catch(() => {});
    }
  } catch (err) {
    result = `${crashed || /crash/i.test(err.message) ? 'CRASHED' : 'could not run'}: ${err.message.split('\n')[0].slice(0, 140)}${last.length ? `. Last loads: ${last.join(', ')}` : ''}`;
  } finally {
    await browser?.close().catch(() => {});
  }
  say(`${String(i + 1).padStart(2)}. ${t.name}\n    ${result}`);
}

// A crashed try can leave its item in that browser's cart only; each browser is thrown away, so nothing is left behind.
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'walk-results');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'Crash Check.txt'), lines.join('\n') + '\n');
say('\nSaved to walk-results/Crash Check.txt');
process.exit(0);
