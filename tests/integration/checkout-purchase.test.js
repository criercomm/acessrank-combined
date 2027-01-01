import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { confirmation, testInstructions, selectedOption, watchPayment, declineEvidence, shipping } from '../../scripts/checkout-checks.mjs';

test('require explicit Shopify simulation instructions and a confirmed order', () => {
  const ok = 'Test Payment Gateway 1 to simulate an approved transaction';
  assert.equal(testInstructions('test mode', true), false);
  assert.equal(testInstructions(ok, true), false);
  assert.equal(testInstructions(ok, false), true);
  assert.equal(testInstructions(ok + '\n 2 to simulate a declined transaction', true), true);
  assert.equal(confirmation('Order #ABC processing'), null);
  assert.equal(confirmation('Your order is confirmed'), null);
  assert.equal(confirmation('Confirmation #TEST-1\nYour order is confirmed'), 'TEST-1');
});

test('keyboard purchase evidence uses computed labels, retained details and delayed focus', async t => {
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<label><input type=radio value=Dawn checked>Dawn<span hidden>Variant sold out</span></label>');
  await page.keyboard.press('Tab');
  const choice = await selectedOption(page);
  assert.equal(choice.value, 'Dawn');
  assert.doesNotMatch(choice.name, /sold out/);
  await page.locator('span').evaluate(el => { el.hidden = false; });
  assert.equal(await selectedOption(page), null);
  await page.setContent('<select><option>Dawn</option><option disabled>Ice</option></select>');
  await page.keyboard.press('Tab');
  assert.equal((await selectedOption(page)).value, 'Dawn');
  await page.setContent(['email','firstName','lastName','address1','city','zone','postalCode']
    .map(key => '<input name="' + key + '" autocomplete="shipping ' + key + '" value="dummy">').join('') +
    '<label><input type=radio checked>Standard</label><button>Pay now</button><p role=status></p><div tabindex=-1 role=alert></div>');
  const original = await shipping(page);
  assert.ok(original);
  await watchPayment(page);
  await page.evaluate(() => {
    document.querySelector('p').textContent = 'Processing…';
    const alert = document.querySelector('[role=alert]');
    setTimeout(() => { alert.textContent = 'There was an issue processing your payment.'; }, 200);
    setTimeout(() => alert.focus(), 450);
  });
  const result = await declineEvidence(page);
  assert.equal(result.focusOnAlert, true);
  assert.ok(result.timeline.some(step => step.messages.some(m => /Processing/.test(m.text))));
  assert.deepEqual(await shipping(page), original);
  await page.locator('input[name=email]').fill('');
  assert.equal(await shipping(page), null);
});

test('complete keyboard run on localhost rejects once and confirms exactly once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ar-lab-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const product = `<label><input name=color type=radio value=Ice checked>Ice</label>
    <label><input name=color type=radio value=Dawn>Dawn<span hidden>Variant sold out</span></label>
    <button onclick="document.querySelector('dialog').showModal()">Add to cart</button>
    <dialog aria-label="Your cart"><button>Close</button><span>Dawn</span>
    <a href="/checkouts/test">Check out</a></dialog>`;
  const checkout = `<form onsubmit="attempt();return false">
    ${['email','firstName','lastName','address1','city','zone','postalCode']
      .map(k => '<label>' + k + '<input name="' + k + '" autocomplete="shipping ' + k + '"></label>').join('')}
    <label><input type=radio checked>Standard</label>
    <table><tr><td>Quantity 1 The Complete Snowboard Dawn</td></tr></table>
    Test Payment Gateway 1 to simulate an approved transaction 2 to simulate a declined transaction
    <div role=alert tabindex=-1></div>
    <label>Card number<input autocomplete=cc-number></label>
    <label>Expiry<input autocomplete=cc-exp></label>
    <label>Security code<input autocomplete=cc-csc></label>
    <label>Name on card<input autocomplete=cc-name></label>
    <button>Pay now</button></form>
    <script>
    function attempt(){
      const card = document.querySelector('[autocomplete=cc-number]').value;
      fetch('/attempt/' + card).then(() => {
        if(card==='1') location.href='/thank-you';
        if(card==='2') {
          const el=document.querySelector('[role=alert]');
          el.textContent='Your card was declined.'; el.focus();
        }
      });
    }
    </script>`;
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    res.setHeader('Content-Type', 'text/html');
    if (req.url.startsWith('/products/')) return res.end(product);
    if (req.url === '/checkouts/test') return res.end(checkout);
    if (req.url === '/thank-you') return res.end(`
      <style>@keyframes fade {from{opacity:0}to{opacity:1}} main{animation:fade 1s}</style>
      <main><h2 tabindex=-1>Thank you!</h2><p>Your order is confirmed</p>
      Confirmation #MOCK-1 The Complete Snowboard Dawn</main>
      <script>document.querySelector("h2").focus()</script>`);
    res.end('');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const script = fileURLToPath(new URL('../../scripts/checkout-purchase.mjs', import.meta.url));
  const args = [script, '--decline-first', '--store', 'http://127.0.0.1:' + server.address().port];
  const chrome = await chromium.launch({ channel: 'chrome' }).catch(() => null);
  if (chrome) { await chrome.close(); args.push('--chrome'); }
  const env = { ...process.env };
  delete env.STORE_PASSWORD;
  await promisify(execFile)(process.execPath, args, { cwd: dir, env, timeout: 45000 });
  assert.deepEqual(paths.filter(path => path.startsWith('/attempt/')), ['/attempt/2', '/attempt/1']);
  assert.ok(!paths.includes('/cart'));
  const folder = join(dir, 'checkout-run', (await readdir(join(dir, 'checkout-run')))[0]);
  const report = JSON.parse(await readFile(join(folder, 'report.json'), 'utf8'));
  assert.ok(report.passed);
  assert.equal(report.steps.at(-1).id, 'MOCK-1');
  assert.equal(report.steps.at(-1).focus, 'Thank you!');
  assert.ok(report.steps.some(step => step.focusOnAlert && step.retained));
  for (const name of ['product', 'cart', 'declined', 'approved']) {
    assert.ok((await readFile(join(folder, name + '.png'))).length > 100);
  }
});
