/**
 * A tiny practice storefront for the keyboard walk-through (server/lib/walkthrough.js).
 *
 * It copies the shape of a Shopify store closely enough for the walk-through to shop it:
 * /products.json, /products/<handle>, /cart, /cart/add.js, /cart/change.js and /cart.js.
 *
 * Two modes:
 *   broken: reproduces problems a human tester found on a real Shopify (Dawn) store in Dec 2026:
 *           menu and pop-ups that don't hold focus, a cart that drops focus and announces nothing,
 *           a logo strip that never stops with its pause button off screen, a cart link whose
 *           spoken name hides the count, a newsletter button named "Send Form", faint form boxes.
 *   good:   the same store with those problems fixed, so the tests can check for false alarms.
 *
 *   import { startWalkStore } from './tests/fixtures/walk-store/server.mjs';
 *   const store = await startWalkStore({ mode: 'broken' });  // store.url, store.close()
 */
import http from 'node:http';

const PRODUCTS = [
  { id: 1, handle: 'sold-out-tin', title: 'Sold Out Tin', variants: [{ id: 101, available: false, price: '9.00' }] },
  { id: 2, handle: 'provence-tin', title: 'Provence Tin', variants: [{ id: 201, available: true, price: '7.95' }] },
];

function page({ title, body, good, script = '' }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} – Practice Store</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; color: #1a1a1a; background: #fff; }
  a { color: #1a3d8f; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 12px 20px; border-bottom: 1px solid #ddd; }
  .desktop-nav a { margin-right: 16px; }
  #menu-toggle { display: none; }
  @media (max-width: 749px) { .desktop-nav { display: none; } #menu-toggle { display: inline-block; } }
  #menu-drawer { display: none; position: fixed; top: 0; left: 0; bottom: 0; width: 80%; background: #fff; border-right: 1px solid #333; padding: 20px; z-index: 50; }
  #menu-drawer.open { display: block; }
  main { padding: 20px; }
  .marquee { overflow: hidden; position: relative; border: 1px solid #ddd; padding: 10px 0; }
  .marquee-track { display: flex; gap: 40px; width: max-content; animation: slide 12s linear infinite; }
  .marquee-track a { white-space: nowrap; }
  @keyframes slide { from { transform: translateX(0); } to { transform: translateX(-50%); } }
  ${good ? '@media (prefers-reduced-motion: reduce) { .marquee-track { animation: none; } }' : ''}
  .press { position: relative; overflow: clip; }
  .pause { position: absolute; ${good ? 'right: 8px; top: 8px;' : 'left: calc(100vw + 60px); top: 8px;'} }
  .modal { display: none; position: fixed; inset: 10% 20%; background: #fff; border: 2px solid #333; padding: 20px; z-index: 60; }
  .modal.open { display: block; }
  .drawer { display: none; position: fixed; top: 0; right: 0; bottom: 0; width: 360px; background: #f6f1e7; border-left: 2px solid #333; padding: 20px; z-index: 70; }
  .drawer.open { display: block; }
  .qty button.disabled { opacity: .35; }
  .field { border: 1px solid ${good ? '#767676' : '#ececec'}; padding: 6px; }
  .icon-plus svg { stroke: ${good ? '#1a1a1a' : '#d6d0c4'}; }
  .visually-hidden { position: absolute !important; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .dawn-field { position: relative; display: inline-block; }
  .dawn-field input { border: 0; outline: 0; background: transparent; padding: 6px; }
  .dawn-field::after { content: ''; position: absolute; inset: 0; pointer-events: none; box-shadow: 0 0 0 1px rgba(18, 18, 18, 0.55); }
  .promo { background: linear-gradient(90deg, #12355b, #0e6ba8); color: #fff; padding: 16px; }
  .promo input { border: 1px solid rgba(255, 255, 255, 0.6); background: transparent; color: #fff; }
  .dawn-qty { position: relative; display: inline-flex; width: 140px; }
  .dawn-qty input { border: 0; width: 50px; text-align: center; }
  .dawn-qty button, .slide button { min-width: 32px; min-height: 32px; }
  .dawn-qty::after { content: ''; position: absolute; inset: 0; pointer-events: none; box-shadow: 0 0 0 1px rgba(18, 18, 18, 0.55); }
  .slide { background: #b12186; padding: 20px; }
  .slide ul { background: rgba(255, 255, 255, 0.8); list-style: none; margin: 0; padding: 6px; display: inline-block; }
  .slide svg { fill: #365b9b; }
  .title-wrapper { ${good ? '' : 'display: none;'} }
</style></head><body>
<a class="visually-hidden skip" href="#main">Skip to content</a>
<header>
  <a href="/">Practice Store</a>
  <nav class="desktop-nav" aria-label="Main"><a href="/">Home</a><a href="/products/provence-tin">Shop</a><a href="/cart">Cart page</a></nav>
  <button id="menu-toggle" aria-expanded="false" aria-controls="menu-drawer">Menu</button>
  <a href="/cart" id="cart-link" ${good ? '' : 'aria-label="View Cart"'}>Cart <span id="cart-count" class="visually-hidden"></span></a>
</header>
<div id="menu-drawer" ${good ? 'role="dialog" aria-modal="true" aria-label="Menu"' : ''}>
  <a href="/">Home</a><br><a href="/products/provence-tin">Shop</a><br><a href="/cart">Cart page</a><br>
  <button id="menu-close">Close menu</button>
</div>
<main id="main">${body}</main>
<div id="cart-drawer" class="drawer" role="dialog" aria-modal="true" aria-label="Your cart">
  <h2>Your cart</h2>
  <div id="drawer-items"></div>
  <p><a href="/cart">View cart page</a></p>
  <p class="icon-plus">You may also like <button aria-label="Add Sold Out Tin"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg></button></p>
  <button id="drawer-close">Close cart</button>
</div>
<p id="cart-status" ${good ? 'role="status"' : ''} class="visually-hidden"></p>
<div id="cookie-banner" style="position:fixed;left:0;right:0;bottom:0;background:#222;color:#fff;padding:24px;z-index:90">
  We use cookies. <button type="button" onclick="this.parentElement.remove()">Accept</button> <button type="button" onclick="this.parentElement.remove()">Decline</button>
</div>
<div class="flyout" role="dialog" aria-label="Join our list" style="position:fixed;left:12px;bottom:120px;width:220px;background:#fff;border:1px solid #333;padding:12px;z-index:80">
  <p>Join our list for news.</p><a href="/">Learn more</a>
</div>
<script>
const GOOD = ${good ? 'true' : 'false'};
const $ = (s, r = document) => r.querySelector(s);
const FOCUSABLE = 'a[href],button:not([disabled]),input,select,textarea,[tabindex]:not([tabindex="-1"])';
function trap(el) {
  if (!GOOD) return;
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...el.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  });
}
function opener(el, openFn, closeFn) {
  // Escape: the broken store only listens on the element itself, so it stops working once focus has left.
  (GOOD ? document : el).addEventListener('keydown', (e) => { if (e.key === 'Escape' && el.classList.contains('open')) closeFn(); });
}
// Menu
const menu = $('#menu-drawer'); const toggle = $('#menu-toggle');
function openMenu() { menu.classList.add('open'); toggle.setAttribute('aria-expanded', 'true'); if (GOOD) menu.querySelector('a').focus(); }
function closeMenu() { menu.classList.remove('open'); toggle.setAttribute('aria-expanded', 'false'); if (GOOD) toggle.focus(); }
toggle.addEventListener('click', () => (menu.classList.contains('open') ? closeMenu() : openMenu()));
$('#menu-close').addEventListener('click', closeMenu);
trap(menu); opener(menu, openMenu, closeMenu);
// Cart drawer
const drawer = $('#cart-drawer'); let drawerOpener = null;
function openDrawer(from) { drawerOpener = from; drawer.classList.add('open'); renderDrawer(); if (GOOD) $('#drawer-close').focus(); }
function closeDrawer() { drawer.classList.remove('open'); if (GOOD && drawerOpener) drawerOpener.focus(); }
$('#drawer-close').addEventListener('click', closeDrawer);
trap(drawer); opener(drawer, openDrawer, closeDrawer);
async function cart() { return (await fetch('/cart.js')).json(); }
async function setCount() { const c = await cart(); $('#cart-count').textContent = c.item_count ? c.item_count + ' item' + (c.item_count > 1 ? 's' : '') : ''; return c; }
function say(t) { $('#cart-status').textContent = ''; setTimeout(() => { $('#cart-status').textContent = t; }, 50); }
async function change(line, quantity, where) {
  const keep = document.activeElement && document.activeElement.dataset.action;
  if (!GOOD) document.activeElement.blur();
  await fetch('/cart/change.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ line, quantity }) });
  const c = await setCount();
  await where();
  if (GOOD) {
    say(quantity === 0 ? 'Item removed. Cart has ' + c.item_count + ' items.' : 'Quantity ' + quantity);
    const again = keep && document.querySelector('[data-action="' + keep + '"][data-line="' + line + '"]');
    (again || document.querySelector('[data-cart-heading]') || document.querySelector('h1,h2')).focus();
  }
}
function lineHtml(item, i) {
  return '<div class="line"><span>' + item.title + '</span> <span class="qty">'
    + '<button data-action="minus" data-line="' + (i + 1) + '" aria-label="Decrease quantity for ' + item.title + '">-</button>'
    + '<input aria-label="Quantity for ' + item.title + '" value="' + item.quantity + '" size="2">'
    + '<button data-action="plus" data-line="' + (i + 1) + '" aria-label="Increase quantity for ' + item.title + '">+</button>'
    + '<button data-action="remove" data-line="' + (i + 1) + '" aria-label="Remove ' + item.title + '">Remove</button></span></div>';
}
function wire(root, rerender) {
  root.querySelectorAll('[data-action]').forEach((b) => b.addEventListener('click', async () => {
    const line = Number(b.dataset.line); const c = await cart(); const q = c.items[line - 1].quantity;
    const next = b.dataset.action === 'plus' ? q + 1 : b.dataset.action === 'minus' ? Math.max(0, q - 1) : 0;
    change(line, next, rerender);
  }));
}
async function renderDrawer() {
  const c = await cart(); const box = $('#drawer-items');
  box.innerHTML = c.items.length ? c.items.map(lineHtml).join('') : '<p tabindex="-1" data-cart-heading>Your cart is empty.</p><p><a href="/products/provence-tin">Continue shopping</a></p>';
  wire(box, renderDrawer);
}
setCount();
</script>
${script}
</body></html>`;
}

function home(good) {
  return page({
    good, title: 'Home',
    body: `<h1>Practice Store</h1>
<p><a ${good ? '' : 'role="button"'} href="/products/provence-tin" id="btnshop">SHOP</a></p>
<div class="press"><section class="marquee" aria-label="As seen in"><div class="marquee-track">
  ${Array.from({ length: 6 }, (_, i) => `<a href="https://example.com/press${i}">Press logo ${i + 1}</a>`).join('')}
  ${Array.from({ length: 6 }, (_, i) => `<a href="https://example.com/press${i}" tabindex="-1" aria-hidden="true">Press logo ${i + 1}</a>`).join('')}
</div></section><button class="pause" type="button">Pause press logos</button></div>
<h2>Products</h2>
<ul><li><a href="/products/provence-tin">Provence Tin</a></li>
<li>Sold Out Tin ${good ? '<span>Sold out</span>' : '<span tabindex="0" class="sold">Sold out</span>'}</li></ul>
<div id="newsletter" class="modal" role="dialog" aria-modal="true" aria-labelledby="nl-title">
  <h2 id="nl-title">Save 10% off</h2>
  <label for="nl-email">Email</label> <input id="nl-email" type="email" class="field" ${good ? 'autocomplete="email"' : ''}>
  <button ${good ? '' : 'aria-label="Send Form"'}>Send my code</button>
  <button id="nl-close">No thank you</button>
</div>`,
    script: `<script>
(function () {
  const m = document.getElementById('newsletter'); let from = null;
  function close() { m.classList.remove('open'); if (GOOD && from) from.focus(); }
  setTimeout(() => { from = document.activeElement; m.classList.add('open'); if (GOOD) document.getElementById('nl-email').focus(); }, 1200);
  document.getElementById('nl-close').addEventListener('click', close);
  trap(m); opener(m, null, close);
  document.querySelector('.pause').addEventListener('click', () => { document.querySelector('.marquee-track').style.animationPlayState = 'paused'; });
})();
</script>`,
  });
}

function product(good) {
  return page({
    good, title: 'Provence Tin',
    body: `<h1>Provence Tin</h1>
<button id="open-media" aria-haspopup="dialog">Open media 1 in modal</button>
<div id="gallery" class="modal" role="dialog" aria-modal="true" aria-label="Media gallery">
  <p>Photo of the tin</p><button id="gallery-close">Close</button><button>Next image</button>
</div>
<form action="/cart/add" method="post" id="product-form">
  <input type="hidden" name="id" value="201">
  <span class="qty"><button type="button" id="q-minus" class="disabled" aria-label="Decrease quantity" ${good ? 'aria-disabled="true"' : ''}>-</button>
  <input id="q" name="quantity" value="1" size="2" aria-label="Quantity">
  <button type="button" id="q-plus" aria-label="Increase quantity">+</button></span>
  <p id="q-status" ${good ? 'role="status"' : ''} class="visually-hidden"></p>
  <button type="submit" name="add">Add to cart</button>
</form>
<div class="review-card" tabindex="0" aria-label="Review by Sam. Rating: 5 out of 5 stars.">Sam Verified Buyer Lovely tin, would buy again and again. Published 01/02/26</div>
<div class="photos" tabindex="0" style="display:flex;overflow-x:auto;width:220px;white-space:nowrap"><span style="flex:0 0 200px">Photo 1</span><span style="flex:0 0 200px">Photo 2</span></div>
<p><a href="/products/provence-tin" aria-label="Provence Tin photo"><noscript><img src="/x.png" alt="Provence Tin"></noscript><span style="display:inline-block;width:40px;height:40px;background:#ccc"></span></a></p>
<h2>Write a review</h2>
<label for="rv">Review *</label><textarea id="rv" class="field" aria-label="Review"></textarea>
<label for="rv-email">Email</label><input id="rv-email" type="email" class="field" autocomplete="email">
<p><label for="share">Share link</label> <span class="dawn-field"><input id="share" value="https://example.com/p"></span></p>
<div class="promo"><label for="promo-email">Get our newsletter</label> <input id="promo-email" type="email" autocomplete="email"></div>
<p>Gift tins: <span class="dawn-qty"><button type="button" aria-label="Fewer gift tins">-</button><input aria-label="Gift tins" value="1"><button type="button" aria-label="More gift tins">+</button></span></p>
<div class="slide"><ul><li><button type="button" aria-label="Play slideshow"><svg width="20" height="20" viewBox="0 0 20 20"><path d="M5 3l12 7-12 7z"/></svg></button></li></ul></div>`,
    script: `<script>
(function () {
  const g = document.getElementById('gallery'); const o = document.getElementById('open-media');
  o.addEventListener('click', () => { g.classList.add('open'); if (GOOD) document.getElementById('gallery-close').focus(); });
  function close() { g.classList.remove('open'); o.focus(); }
  document.getElementById('gallery-close').addEventListener('click', close);
  trap(g); opener(g, null, close);
  const q = document.getElementById('q'); const minus = document.getElementById('q-minus');
  function setQ(v) { q.value = v; minus.classList.toggle('disabled', v <= 1); if (GOOD) { minus.setAttribute('aria-disabled', String(v <= 1)); document.getElementById('q-status').textContent = 'Quantity ' + v; } }
  document.getElementById('q-plus').addEventListener('click', () => setQ(Number(q.value) + 1));
  minus.addEventListener('click', () => { if (Number(q.value) > 1) setQ(Number(q.value) - 1); });
  document.getElementById('product-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 201, quantity: Number(q.value) }) });
    await setCount(); openDrawer(e.submitter);
  });
})();
</script>`,
  });
}

function cartPage(good, items) {
  return page({
    good, title: 'Your cart',
    body: `<div class="title-wrapper"${items.length ? ' style="display:block"' : ''}><h1 data-cart-heading tabindex="-1">Your cart</h1></div>
<div id="page-items">${items.map((it, i) => `<div>${it.title}</div>`).join('')}</div>
${items.length ? '' : `<${good ? 'h1' : 'h2'}>Your cart is empty</${good ? 'h1' : 'h2'}><p><a href="/products/provence-tin">Continue shopping</a></p>`}`,
    script: `<script>
(async function () {
  async function render() {
    const c = await cart(); const box = document.getElementById('page-items');
    box.innerHTML = c.items.map(lineHtml).join(''); wire(box, render);
    if (!c.items.length && !GOOD) document.querySelector('.title-wrapper').style.display = 'none';
  }
  render();
})();
</script>`,
  });
}

export async function startWalkStore({ mode = 'broken' } = {}) {
  const good = mode === 'good';
  const items = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const html = (h) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(h); };
    const cartJson = () => ({ item_count: items.reduce((n, i) => n + i.quantity, 0), items });
    if (url.pathname === '/') return html(home(good));
    if (url.pathname === '/products.json') return json({ products: PRODUCTS });
    if (url.pathname === '/products/provence-tin') return html(product(good));
    const js = url.pathname.match(/^\/products\/([\w-]+)\.js$/);
    if (js) { const p = PRODUCTS.find((x) => x.handle === js[1]); if (p) return json(p); }
    if (url.pathname === '/cart') return html(cartPage(good, items));
    if (url.pathname === '/cart.js') return json(cartJson());
    if (url.pathname === '/cart/add.js') {
      await new Promise((r) => setTimeout(r, 1800)); // a real store takes a second or two
      const { id, quantity = 1 } = JSON.parse(body || '{}');
      const p = PRODUCTS.find((x) => x.variants.some((v) => v.id === Number(id)));
      if (!p || !p.variants[0].available) { res.writeHead(422, { 'Content-Type': 'application/json' }); return res.end('{"description":"Sold out"}'); }
      const line = items.find((i) => i.id === Number(id));
      if (line) line.quantity += Number(quantity); else items.push({ id: Number(id), title: p.title, quantity: Number(quantity) });
      return json(cartJson());
    }
    if (url.pathname === '/cart/change.js') {
      const { line, quantity } = JSON.parse(body || '{}');
      if (items[line - 1]) { if (quantity <= 0) items.splice(line - 1, 1); else items[line - 1].quantity = quantity; }
      return json(cartJson());
    }
    res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<h1>Not found</h1>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    cartItems: () => items.map((i) => ({ ...i })),
    close: () => new Promise((r) => server.close(r)),
  };
}
