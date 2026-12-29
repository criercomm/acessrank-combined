/**
 * Shops a store with a screen reader and writes down every phrase it says:
 *   1. Tab through the home page    2. jump by heading    3. add one product to the cart (never goes to checkout)
 * `reader` is NVDA or VoiceOver (listen.spec.js) or the practice stand-in (practice.mjs).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { findings } from './rules.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export function checkUrl(raw) {
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol)) throw new Error('The address must start with http:// or https://');
  return u;
}

const focused = (page) => page.evaluate(() => {
  let e = document.activeElement;
  while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
  if (!e || e === document.body || e === document.documentElement) return null;
  window.__seen ||= new Map();
  if (!window.__seen.has(e)) window.__seen.set(e, window.__seen.size + 1);
  const name = (e.getAttribute('aria-label') || e.innerText || e.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const cls = typeof e.className === 'string' ? e.className.trim().split(/\s+/)[0] : '';
  const box = e.closest('dialog,[role=dialog],[role=alertdialog]');
  const dialog = box && (box.getAttribute('aria-label') || box.querySelector('h1,h2,h3')?.textContent.trim() || 'no title');
  return { key: window.__seen.get(e), dialog, name, element: e.tagName.toLowerCase() + (e.id ? `#${e.id}` : cls ? `.${cls}` : ''), href: e.href || undefined };
});

/** Everything said while `action` ran. */
async function hear(reader, action) {
  const from = (await reader.spokenPhraseLog()).length;
  await action();
  return (await reader.spokenPhraseLog()).slice(from).map(tidy).filter(Boolean);
}

async function open(page, url) {
  const res = await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
  if (res && res.status() >= 400) throw new Error(`${url} answered ${res.status()}. The store may be blocking automated visits.`);
  await sleep(2500);
}

async function firstInStock(page, origin) {
  const r = await page.evaluate(async (u) => {
    try { const x = await fetch(u); return x.ok ? await x.json() : null; } catch { return null; }
  }, `${origin}/products.json?limit=50`);
  const p = r?.products?.find((x) => x.variants?.some((v) => v.available));
  return p ? { title: p.title, url: `${origin}/products/${p.handle}` } : null;
}

export async function listen({ page, reader, url, maxTabs = 60, maxHeadings = 30, log = console.log }) {
  const start = checkUrl(url);
  const heard = { url: start.href, reader: tidy(`${reader.name} ${reader.version || ''}`), practice: !!reader.practice, when: new Date().toISOString(), tabs: [], headings: [], cart: null, notes: [] };

  log(`Opening ${start.href} with ${heard.reader}`);
  await open(page, start.href);
  await reader.navigateToWebContent();
  // Safari's plain Tab skips links unless the shopper changes a setting. Option+Tab reaches everything.
  const tabKey = /voiceover/i.test(reader.name) ? 'Option+Tab' : 'Tab';
  const seen = new Set();
  let closed = 0;
  let left = 0;
  for (let i = 1; i <= maxTabs; i++) {
    const said = await hear(reader, () => reader.press(tabKey, { capture: true }));
    const el = await focused(page);
    if (!el) { if (++left > 2) break; continue; } // past the end of the page: go round once
    if (seen.has(el.key)) {
      // Round and round inside a pop-up: close it the way a shopper would, and carry on with the page.
      if (el.dialog && closed < 2) { closed++; heard.notes.push(`Closed a pop-up with Escape: ${el.dialog}`); await reader.press('Escape'); await sleep(800); continue; }
      break;
    }
    seen.add(el.key);
    heard.tabs.push({ stop: heard.tabs.length + 1, said: said.join(', '), element: el.element, name: el.name, href: el.href });
  }
  if (heard.tabs.length >= maxTabs) heard.notes.push(`Stopped after ${maxTabs} Tab stops. The page has more.`);
  log(`Tab stops heard: ${heard.tabs.length}`);

  await open(page, start.href);
  await reader.navigateToWebContent();
  for (let i = 0; i < maxHeadings; i++) {
    const said = (await hear(reader, () => reader.nextHeading())).join(', ');
    if (!said || /no next heading|heading not found|no more headings|end of document/i.test(said) || said === heard.headings.at(-1)) break;
    if (/heading/i.test(said)) heard.headings.push(said);
  }
  log(`Headings heard: ${heard.headings.length}`);

  const product = await firstInStock(page, start.origin);
  if (!product) heard.notes.push('No product list found, so Add to cart was not tried.');
  else {
    await open(page, product.url);
    await reader.navigateToWebContent();
    const add = page.locator('form[action*="/cart/add"] :is(button[type=submit], button[name=add], input[type=submit]):visible:enabled').first();
    if (!(await add.count())) heard.notes.push(`No usable Add to cart button found on ${product.title}.`);
    else {
      // Note what the page itself posts for screen readers, to compare with what was heard.
      await page.evaluate(() => {
        window.__posted = [];
        const live = '[aria-live]:not([aria-live=off]),[role=status],[role=alert],[role=log]';
        new MutationObserver((ms) => ms.forEach((m) => {
          const box = (m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest(live);
          const text = box?.textContent.trim().replace(/\s+/g, ' ');
          if (text && window.__posted.at(-1) !== text) window.__posted.push(text.slice(0, 200));
        })).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      await add.focus();
      await sleep(1500);
      const said = await hear(reader, () => reader.press('Enter', { capture: true, captureOptions: { initialTimeout: 8000 } }));
      await sleep(3000);
      const now = await focused(page).catch(() => null);
      const movedTo = now && !(await add.evaluate((e) => e === document.activeElement).catch(() => false)) ? (now.name || now.element) : null;
      const pageSaid = await page.evaluate(() => window.__posted || []).catch(() => []);
      // The button's own name being repeated is not news about the cart.
      const own = tidy(await add.textContent().catch(() => '')).toLowerCase();
      heard.cart = { product: product.title, said: said.filter((s) => !own || s.toLowerCase().replace(/\bbutton\b|,/g, '').trim() !== own), pageSaid, movedTo };
      log(`After Add to cart: ${heard.cart.said.join(' / ') || '(nothing heard)'}`);
    }
  }
  heard.findings = findings(heard);
  return heard;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function report(h) {
  const list = (a) => (a.length ? `<ul>${a.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p>None.</p>');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>What ${esc(h.reader)} said on ${esc(new URL(h.url).host)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:32px;color:#1a1a1a;background:#fff}table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:8px 12px 8px 0;border-bottom:1px solid #ccc;overflow-wrap:anywhere}h2{margin-top:36px}</style></head><body><main>
<h1>What ${esc(h.reader)} said on ${esc(new URL(h.url).host)}</h1>
<p>${esc(h.url)}, ${esc(h.when.slice(0, 10))}. ${h.practice ? '<strong>Practice run with a stand-in, not a real screen reader. Don’t share it with a client.</strong> ' : ''}These are the words the screen reader spoke. A person should confirm each point by ear.</p>
<h2>To check (${h.findings.length})</h2>${h.findings.map((f) => `<h3>${esc(f.title)} (${f.count})</h3>${list(f.items)}`).join('') || '<p>Nothing stood out.</p>'}
<h2>Add to cart</h2>${h.cart ? `<p>Product: ${esc(h.cart.product)}</p><h3>Heard</h3>${list(h.cart.said)}<h3>Messages the page posted for screen readers</h3>${list(h.cart.pageSaid)}<h3>Where the shopper was left</h3><p>${esc(h.cart.movedTo || 'On the Add to cart button, or nowhere')}</p>` : '<p>Not tried.</p>'}
<h2>Headings, in order</h2>${list(h.headings)}
<h2>Pressing Tab through the page</h2><table><thead><tr><th scope="col">Stop</th><th scope="col">What was said</th><th scope="col">Where</th></tr></thead><tbody>${h.tabs.map((t) => `<tr><td>${t.stop}</td><td>${esc(t.said) || '(nothing)'}</td><td>${esc(t.element)}</td></tr>`).join('')}</tbody></table>
${h.notes.length ? `<h2>Notes</h2>${list(h.notes)}` : ''}</main></body></html>`;
}

export async function save(h, dir = 'results') {
  await mkdir(dir, { recursive: true });
  const base = `${dir}/${new URL(h.url).hostname}-${h.reader.split(' ')[0].toLowerCase()}`;
  await writeFile(`${base}.json`, JSON.stringify(h, null, 2));
  await writeFile(`${base}.html`, report(h));
  return `${base}.html`;
}
