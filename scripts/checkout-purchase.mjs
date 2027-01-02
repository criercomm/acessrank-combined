#!/usr/bin/env node
/**
 * Buys one product from OUR OWN Shopify test store using the keyboard only, and says where it got stuck.
 *
 *   node scripts/checkout-purchase.mjs            (run on your own computer; asks for the store password)
 *   add --decline-first to test a rejection (2) and recover with approval (1) in one cart
 *   add --chrome to use installed Chrome instead of bundled Chromium
 *   add --headed to watch it
 *
 * It places a TEST order with made-up details through Shopify's test payment gateway (card number "1").
 * It runs only against the stores listed below (or a practice store on localhost), and it will not type
 * a card number unless the checkout page itself says payments are in test mode. It stops at any
 * "prove you're human" check. It is an automated keyboard run, not testing by a screen reader user.
 */
import { confirmation, testInstructions, selectedOption, watchPayment, declineEvidence, shipping, paymentError } from './checkout-checks.mjs';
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
if (base.username || base.password || (!local && (base.protocol !== 'https:' || base.port || !TEST_STORES.includes(base.hostname)))) {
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
const retry = args.includes('--decline-first');
const product = new URL(productPath, base);
if (product.origin !== base.origin) throw new Stop('Product must be on the practice store.');
const report = { store: base.hostname, retry, started: new Date().toISOString(), steps: [], submissions: [], passed: false };
fs.mkdirSync('checkout-run', { recursive: true });
const folder = fs.mkdtempSync('checkout-run/run-');
const save = () => fs.writeFileSync(folder + '/report.json', JSON.stringify(report, null, 2));
const done = (label, details = {}) => {
  report.steps.push({ time: new Date().toISOString(), label, ...details });
  save();
  console.log('  [done] ' + label);
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const browser = await chromium.launch({
  headless: !args.includes('--headed'), channel: args.includes('--chrome') ? 'chrome' : undefined,
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
const allowedHost = () => {
  const url = new URL(page.url());
  return url.origin === base.origin || (!local && url.origin === 'https://checkout.shopify.com');
};
async function picture(name) {
  if (!allowedHost()) return;
  // Redact embedded payment controls even though only dummy data is permitted.
  await page.screenshot({ path: folder + '/' + name + '.png', fullPage: true,
    mask: [page.locator('iframe, input[type="password"], input[autocomplete^="cc-"]')],
    maskColor: '#334155', animations: 'disabled', timeout: 10000 });
}

/** What has keyboard focus, looking inside iframes (Shopify's card fields are iframes). */
async function focused() {
  for (const frame of page.frames()) {
    const info = await frame.evaluate(() => {
      let e = document.activeElement;
      while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
      if (!e || e === document.body || e.tagName === 'IFRAME' || !document.hasFocus()) return null;
      const text = (n) => (n?.innerText || '').replace(/\s+/g, ' ').trim();
      const name = e.getAttribute('aria-label') || [...(e.labels || [])].map(text).join(' ') || (e.getAttribute('aria-labelledby') || '').split(' ').map((i) => text(document.getElementById(i))).join(' ').trim() || text(e) || '';
      return { tag: e.tagName, type: e.type || '', name, key: `${e.getAttribute('name') || ''} ${e.getAttribute('autocomplete') || ''} ${e.id}` };
    }).catch(() => null);
    if (info) return info;
  }
  return null;
}

async function tabTo(what, match, max = 60) {
  for (let i = 1; i <= max; i++) {
    await page.keyboard.press('Tab');
    const f = await focused();
    if (f && await match(f)) return { ...f, tabs: i };
  }
  throw new Stop('Tab never reaches ' + what + '.');
}

async function botCheck() {
  const text = await page.evaluate(() => document.body.innerText).catch(() => '');
  if (/\/(checkpoint|challenge)\b/i.test(page.url()) || /verify (that )?you('| a)re (a )?human/i.test(text) || (await page.locator('iframe[src*="hcaptcha"]:visible, iframe[src*="recaptcha/api2/bframe"]:visible').count())) {
    throw new Stop('A "prove you\'re human" check appeared. The run stopped and did not try to answer it.');
  }
}

async function fill(label, pattern, value) {
  const f = await tabTo(label, x => ['INPUT', 'SELECT', 'TEXTAREA'].includes(x.tag) && pattern.test(x.key));
  if (!allowedHost()) throw new Stop('Left the practice store.');
  if (f.tag === 'SELECT') await page.keyboard.type(value, { delay: 40 });
  else {
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(value, { delay: 25 });
  }
  if (label === 'card number') {
    const entered = await Promise.all(page.frames().map(frame => frame.evaluate(expected => {
      const el = document.activeElement;
      return el?.autocomplete === 'cc-number' && el.value.trim() === expected;
    }, value).catch(() => false)));
    if (!entered.some(Boolean)) throw new Stop('Test card entry not verified.');
  }
  await page.keyboard.press('Escape');
  done('Filled ' + label, { tabs: f.tabs, labelled: Boolean(f.name) });
}

async function openStore() {
  await page.goto(product.href, { waitUntil: 'domcontentloaded' });
  await botCheck();
  if (new URL(page.url()).pathname === '/password') {
    if (new URL(page.url()).origin !== base.origin) throw new Stop('Unexpected password page.');
    const box = page.locator('input[type=password]').first();
    if (!await box.isVisible()) {
      await tabTo('store entrance', f => /enter (using|with) password|enter store/i.test(f.name));
      await page.keyboard.press('Enter');
      await box.waitFor({ state: 'visible' });
    }
    if ((await focused())?.type !== 'password') await tabTo('store password', f => f.type === 'password');
    const password = process.env.STORE_PASSWORD || await askHidden('Store password (hidden): ');
    if (!password || new URL(page.url()).origin !== base.origin || !await box.evaluate(e => e === document.activeElement)) {
      throw new Stop('Check the visitor password and keyboard focus.');
    }
    await page.keyboard.insertText(password);
    await page.keyboard.press('Enter');
    await page.waitForURL(u => u.pathname !== '/password', { timeout: 20000, waitUntil: 'domcontentloaded' });
    await botCheck();
    if (new URL(page.url()).pathname !== product.pathname) await page.goto(product.href, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForLoadState('load');
  await page.locator('input[type=radio], select').first().waitFor({ state: 'attached' });
  await botCheck();
  if (new URL(page.url()).origin !== base.origin) throw new Stop('Unexpected product host.');
  done('Opened product');
}

async function cart() {
  const option = await tabTo('a product option', f => f.type === 'radio' || f.tag === 'SELECT');
  await page.keyboard.press(option.type === 'radio' ? 'ArrowRight' : 'ArrowDown');
  await wait(1200);
  const selected = await selectedOption(page);
  if (!selected) throw new Stop('Could not verify an enabled, selected product option.');
  done('Selected ' + selected.value, { accessibleOption: selected.name });
  await picture('product');
  await tabTo('Add to cart', f => f.tag === 'BUTTON' && /^add to (cart|bag)/i.test(f.name.trim()));
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog', { name: /cart|bag/i }).first();
  await drawer.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  if (!(await drawer.isVisible()) && !/^\/cart\b/.test(new URL(page.url()).pathname)) {
    await tabTo('View cart', f => ['A', 'BUTTON'].includes(f.tag) && /^(view (my )?)?(cart|bag)\b/i.test(f.name.trim()));
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /^\/cart\b/.test(location.pathname) || !!document.querySelector('[role=dialog]:not([hidden])'));
  }
  const area = await drawer.isVisible() ? drawer : page.locator('main');
  await area.getByText(selected.value, { exact: true }).first().waitFor({ timeout: 10000 });
  await botCheck();
  const button = await tabTo('Check out', f => ['BUTTON', 'A'].includes(f.tag) && /^check ?out\b/i.test(f.name.trim()));
  if (!await area.locator(':focus').count()) throw new Stop('Checkout is outside the active cart.');
  done('Verified option in cart and reached checkout button by Tab', { tabs: button.tabs, drawer: await drawer.isVisible() });
  await picture('cart');
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/(checkouts?|checkpoint|challenge)\b/i, { timeout: 30000, waitUntil: 'domcontentloaded' });
  await botCheck();
  if (!allowedHost()) throw new Stop('Unexpected checkout host.');
  await page.locator('input[name=email]').first().waitFor();
  done('Reached checkout');
  return selected.value;
}

async function guard(variant) {
  await botCheck();
  if (!allowedHost() || !/^\/checkouts?\//.test(new URL(page.url()).pathname)) throw new Stop('Unexpected checkout.');
  const text = await page.locator('body').innerText();
  if (!testInstructions(text, retry)) throw new Stop('Shopify test gateway instructions missing.');
  const row = page.getByRole('row').filter({ hasText: /The Complete Snowboard/i }).filter({ hasText: variant });
  if (await row.count() !== 1 || !/Quantity 1\b/i.test(await row.ariaSnapshot())) throw new Stop('Check product, variant and quantity.');
  if (await page.getByRole('checkbox', { name: /news and offers/i, checked: true }).count()) throw new Stop('Unexpected marketing opt-in.');
}

async function waitForCard() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (await frame.getByRole('textbox', { name: /card number/i }).first().isVisible().catch(() => false)) return;
    }
    await wait(250);
  }
  throw new Stop('Payment field did not become accessible.');
}

async function pay(variant, number) {
  const action = number === '2' ? 'decline' : 'approval';
  if (report.submissions.includes(action)) throw new Stop('Duplicate submission blocked.');
  await guard(variant);
  // Shopify remounts the payment fields after a rejection.
  await waitForCard();
  await fill('card number', /cc-number|\bnumber\b/i, number);
  await fill('expiry date', /cc-exp|expiry/i, '1230');
  await fill('security code', /cc-csc|verification|cvv/i, '123');
  await fill('name on card', /cc-name|\bname\b/i, 'Bogus Gateway');
  const button = await tabTo('Pay now', f => f.tag === 'BUTTON' && /^\s*(pay now|complete order|place order)\b/i.test(f.name));
  const payButton = page.getByRole('button', { name: /^(pay now|complete order|place order)\b/i }).and(page.locator(':focus'));
  await picture('before-' + action);
  await guard(variant);
  if (number === '2') await watchPayment(page);
  if (!await payButton.isEnabled({ timeout: 3000 })) throw new Stop('Payment button unavailable.');
  report.submissions.push(action);
  done('Submitting test ' + action, { focus: button.name.trim(), tabs: button.tabs });
  await page.keyboard.press('Enter');
}

async function run() {
  await openStore();
  const variant = await cart();
  await fill('email', /email/i, SHOPPER.email);
  await fill('first name', /firstName|given-name/i, SHOPPER.firstName);
  await fill('last name', /lastName|family-name/i, SHOPPER.lastName);
  await fill('address', /address1|address-line1|street-address/i, SHOPPER.address1);
  await fill('city', /\bcity\b|address-level2/i, SHOPPER.city);
  await fill('state', /zone|address-level1|province/i, SHOPPER.zone);
  await fill('ZIP code', /postalCode|postal-code|zip/i, SHOPPER.postalCode);
  await page.getByRole('radio', { name: /^Standard\b/i, checked: true }).waitFor({ timeout: 20000 });
  const before = await shipping(page);
  if (!before || before[0] !== SHOPPER.email || before[6] !== SHOPPER.postalCode) throw new Stop('Test delivery details incomplete.');
  if (retry) {
    await pay(variant, '2');
    const evidence = await declineEvidence(page);
    const after = await shipping(page);
    const retained = JSON.stringify(before) === JSON.stringify(after);
    done('Payment rejected', { ...evidence, retained });
    await picture('declined');
    if (!retained || !evidence.focusOnAlert) throw new Stop('Check focus and delivery details after rejection.');
  }
  await pay(variant, '1');
  await page.waitForURL(/thank[-_]you|\/orders\//i, { timeout: 45000 });
  if (!allowedHost()) throw new Stop('Unexpected confirmation host.');
  await page.getByText(/your order is confirmed|order confirmed/i).first().waitFor({ timeout: 15000 });
  const text = await page.locator('body').innerText();
  const id = confirmation(text);
  if (!id || !text.includes(variant) || !text.includes('The Complete Snowboard') || paymentError.test(text)) {
    throw new Stop('Order confirmation incomplete. Check the store before re-running.');
  }
  const focus = await focused();
  done('Confirmed test order #' + id, { id, focus: focus?.name?.slice(0, 90), tag: focus?.tag });
  // The outgoing card form can still be composited over the receipt during Shopify's page transition.
  await wait(1500);
  await page.getByText(/your order is confirmed|order confirmed/i).first().waitFor({ state: 'visible' });
  await picture('approved');
  report.passed = true;
}

try {
  await run();
} catch (err) {
  report.error = err.message.split('\n')[0].replace(/https?:\/\/\S+/g, '[url]');
  console.error('STOPPED: ' + report.error);
  if (report.submissions.length) console.error('Check order history before another run.');
  await picture('stopped').catch(() => {});
  process.exitCode = 1;
} finally {
  report.finished = new Date().toISOString();
  save();
  await browser.close();
  console.log((report.passed ? 'PASS' : 'STOPPED') + ' | ' + folder + '/report.json');
}
