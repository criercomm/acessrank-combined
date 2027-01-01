#!/usr/bin/env node
/**
 * Buys one product from OUR OWN Shopify test store using the keyboard only, and says where it got stuck.
 *
 *   node scripts/checkout-purchase.mjs            (run on your own computer; asks for the store password)
 *   add --headed to watch it
 *
 * It places a TEST order with made-up details through Shopify's test payment gateway (card number "1").
 * It runs only against the stores listed below (or a practice store on localhost), and it will not type
 * a card number unless the checkout page itself says payments are in test mode. It stops at any
 * "prove you're human" check. It is an automated keyboard run, not testing by a screen reader user.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { chromium } from 'playwright';

const TEST_STORES = ['accessrank-checkout-lab.myshopify.com']; // Accessrank Checkout Lab (free Shopify dev store)
const SHOPPER = { email: 'test.shopper@example.com', firstName: 'Test', lastName: 'Shopper', address1: '123 Test Street', city: 'Los Angeles', zone: 'California', postalCode: '90001' };

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const base = new URL(opt('--store', `https://${TEST_STORES[0]}`));
const productPath = opt('--product', '/products/the-complete-snowboard');
const local = ['localhost', '127.0.0.1'].includes(base.hostname);
if (!local && !TEST_STORES.includes(base.hostname)) {
  console.error(`Refusing to run: ${base.hostname} is not one of our test stores. This script places orders.`);
  process.exit(2);
}

class Stop extends Error {}
/** Asks in the Terminal without showing what is typed. */
function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.resolve('');
  const muted = new Writable({ write: (_c, _e, cb) => cb() });
  const rl = readline.createInterface({ input: process.stdin, output: muted, terminal: true });
  process.stdout.write(question);
  return new Promise((r) => rl.question('', (a) => { rl.close(); process.stdout.write('\n'); r(a.trim()); }));
}
const steps = [];
const done = (label, note = '') => { steps.push(label); console.log(`  [done]    ${label}${note ? `  - ${note}` : ''}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ headless: !args.includes('--headed'), executablePath: process.env.CHROMIUM_PATH || undefined });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();

const allowedHost = () => { const h = new URL(page.url()).hostname; return h === base.hostname || h === 'checkout.shopify.com'; };

/** What has keyboard focus, looking inside iframes (Shopify's card fields are iframes). */
async function focused() {
  for (const frame of page.frames()) {
    const info = await frame.evaluate(() => {
      let e = document.activeElement;
      while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
      if (!e || e === document.body || e.tagName === 'IFRAME' || !document.hasFocus()) return null;
      const text = (n) => (n?.textContent || '').replace(/\s+/g, ' ').trim();
      const name = e.getAttribute('aria-label') || [...(e.labels || [])].map(text).join(' ') || (e.getAttribute('aria-labelledby') || '').split(' ').map((i) => text(document.getElementById(i))).join(' ').trim() || text(e) || e.value || '';
      return { tag: e.tagName, type: e.type || '', name, key: `${e.getAttribute('name') || ''} ${e.getAttribute('autocomplete') || ''} ${e.id}`, value: e.value || '' };
    }).catch(() => null);
    if (info) return info;
  }
  return null;
}

async function tabTo(what, match, { max = 150, required = true } = {}) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const f = await focused();
    if (f && match(f)) return f;
  }
  if (required) throw new Stop(`Tab never reaches ${what}.`);
  return null;
}

async function botCheck() {
  const text = await page.evaluate(() => document.body.innerText).catch(() => '');
  if (/\/(checkpoint|challenge)\b/i.test(page.url()) || /verify (that )?you('| a)re (a )?human/i.test(text) || (await page.locator('iframe[src*="hcaptcha"]:visible, iframe[src*="recaptcha/api2/bframe"]:visible').count())) {
    throw new Stop('A "prove you\'re human" check appeared. The run stopped and did not try to answer it.');
  }
}

async function fill(label, pattern, value, { required = true } = {}) {
  const f = await tabTo(`the ${label} field`, (x) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(x.tag) && pattern.test(x.key), { max: 60, required });
  if (!f) return;
  if (!f.name) console.log(`  [problem] The ${label} field has no spoken name.`);
  if (f.tag === 'SELECT') await page.keyboard.type(value, { delay: 40 });
  else { await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type(value, { delay: 25 }); }
  await page.keyboard.press('Escape'); // close any address suggestions
  done(`Filled ${label} by keyboard`);
}

const testModeSaid = async () => {
  for (const frame of page.frames()) {
    const t = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (/test mode|test payment|bogus gateway|for testing/i.test(t)) return true;
  }
  return false;
};

let ok = false;
try {
  console.log(`\nKeyboard purchase on ${base.hostname}\n`);
  const product = new URL(productPath, base).href;
  await page.goto(product, { waitUntil: 'domcontentloaded' });

  if (new URL(page.url()).pathname === '/password') {
    const password = process.env.STORE_PASSWORD || await askHidden('Store password (Checkout Lab admin: Online Store > Preferences; it stays hidden): ');
    if (!password) throw new Stop('The store has a password page and no password was given.');
    const box = page.locator('input[type="password"]').first();
    if (!(await box.isVisible())) await page.getByText(/enter (using|with) password|enter store/i).first().click();
    await box.fill(password);
    await box.press('Enter');
    await page.waitForURL((u) => u.pathname !== '/password', { timeout: 20_000 }).catch(() => { throw new Stop('The store password was not accepted.'); });
    await page.goto(product, { waitUntil: 'domcontentloaded' });
  }
  await wait(1500);
  await botCheck();
  done('Opened the product page');

  const radio = await tabTo('the product choices', (f) => f.type === 'radio', { max: 60, required: false });
  if (radio) { await page.keyboard.press('ArrowRight'); await wait(800); done('Chose an option with the arrow keys', (await focused())?.value || ''); }
  else {
    await page.goto(product, { waitUntil: 'domcontentloaded' });
    const list = await tabTo('the option list', (f) => f.tag === 'SELECT', { max: 60, required: false });
    if (list) { await page.keyboard.press('ArrowDown'); await wait(800); done('Chose an option with the arrow keys'); }
    else { console.log('  [problem] No product choice could be reached by keyboard.'); await page.goto(product); }
  }

  await tabTo('the "Add to cart" button', (f) => /add to (cart|bag)/i.test(f.name));
  await page.keyboard.press('Enter');
  await wait(3000);
  done('Added to cart');

  await page.goto(new URL('/cart', base).href, { waitUntil: 'domcontentloaded' });
  await wait(1500);
  await tabTo('the "Check out" button', (f) => /^\s*check ?out\b/i.test(f.name));
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/(checkouts?|checkpoint|challenge)\b/i, { timeout: 30_000, waitUntil: 'domcontentloaded' }).catch(() => { throw new Stop('Pressing Enter on "Check out" did not open checkout.'); });
  await wait(5000);
  await botCheck();
  if (!allowedHost()) throw new Stop(`Checkout moved to another address (${new URL(page.url()).hostname}).`);
  done('Reached checkout');

  await fill('email', /email/i, SHOPPER.email);
  await fill('first name', /firstName|given-name/i, SHOPPER.firstName);
  await fill('last name', /lastName|family-name/i, SHOPPER.lastName);
  await fill('address', /address1|address-line1|street-address/i, SHOPPER.address1);
  await fill('city', /\bcity\b|address-level2/i, SHOPPER.city);
  await fill('state', /zone|address-level1|province/i, SHOPPER.zone);
  await fill('ZIP code', /postalCode|postal-code|zip/i, SHOPPER.postalCode);
  await wait(6000); // delivery options load

  const text = await page.evaluate(() => document.body.innerText);
  if (/shipping not available|no shipping options|can('|no)t be shipped/i.test(text)) throw new Stop('Checkout offers no delivery option for the test address. Check the store\'s shipping rates.');

  if (!(await testModeSaid())) throw new Stop('The checkout page does not say payments are in test mode, so no card number was typed.');
  done('Checkout says payments are in test mode');

  await fill('card number', /cc-number|\bnumber\b/i, '1');
  await fill('expiry date', /cc-exp|expiry/i, '1230');
  await fill('security code', /cc-csc|verification|cvv/i, '123');
  await fill('name on card', /cc-name|\bname\b/i, 'Bogus Gateway', { required: false });
  await wait(1500);

  await tabTo('the "Pay now" button', (f) => /^\s*(pay now|complete order|place order)\b/i.test(f.name), { max: 80 });
  await botCheck();
  if (!allowedHost()) throw new Stop('The page left the test store before payment.');
  await page.keyboard.press('Enter');
  await page.waitForURL(/thank[-_]you|\/orders\//i, { timeout: 45_000 }).catch(() => { throw new Stop('Pressed "Pay now" but no order confirmation appeared.'); });
  await wait(3000);
  const order = (await page.evaluate(() => document.body.innerText)).match(/(?:confirmation|order)\s*#\s*([A-Z0-9-]+)/i);
  done('Test order placed', order ? `confirmation ${order[1]}` : '');
  ok = true;
} catch (err) {
  console.log(`\n  [STOPPED] ${err instanceof Stop ? err.message : `Unexpected error: ${err.message.split('\n')[0]}`}`);
  fs.mkdirSync('checkout-run', { recursive: true });
  await page.screenshot({ path: 'checkout-run/stopped.png', fullPage: true }).catch(() => {});
  console.log('  Picture of the page where it stopped: checkout-run/stopped.png');
} finally {
  await browser.close();
}
console.log(`\n${ok ? 'PASS: bought by keyboard only, through to the confirmation page.' : `NOT PASSED after ${steps.length} steps.`}\n`);
process.exit(ok ? 0 : 1);
