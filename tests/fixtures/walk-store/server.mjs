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
 *           Since v0.2 it also plants the rest of that tester's findings that a script can catch: a section
 *           title and product cards with no text name, a title image with empty alt, alt text that only
 *           repeats its heading, faint "Sold out" text, an add-to-cart button with no border or fill,
 *           a name field without autofill, a mouse-only carousel and thumbnail, a hover-only tooltip,
 *           a star filter with no on/off state, a sort dropdown that reloads on an arrow key, review
 *           pages with look-alike names, a cancel button that drops focus, a status message announced
 *           on page load and a sold-out suggestion in the cart that fails silently.
 *           Since v0.5 also: a cookie banner that covers what Tab lands on, a form whose boxes are named only by
 *           faint hints, and a size table that pushes the page wider than a phone.
 *   good:   the same store with those problems fixed, so the tests can check for false alarms.
 *
 *   import { startWalkStore } from './tests/fixtures/walk-store/server.mjs';
 *   const store = await startWalkStore({ mode: 'broken' });  // store.url, store.close()
 */
import http from 'node:http';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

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
  .sec-title { font-size: 30px; font-weight: 700; margin: 24px 0 8px; }
  .grid { list-style: none; padding: 0; display: flex; gap: 20px; }
  .soldout { color: ${good ? '#b00020' : '#ff8a80'}; background: #fff; border: 1px solid #ccc; padding: 6px 10px; }
  .carousel { width: 420px; overflow: hidden; border: 1px solid #ddd; }
  .carousel .track { display: flex; }
  .carousel .slide-item { flex: 0 0 210px; }
  .add-btn { ${good ? 'background: #1a1a1a; color: #fff; border: 0; padding: 10px 18px;' : 'background: transparent; border: 0; padding: 10px 0; color: #1a1a1a;'} }
  .thumb { display: inline-block; width: 48px; height: 48px; background: #ddd; border: 1px solid #767676; cursor: pointer; }
  .sub-tooltip { position: relative; display: inline-block; }
  .sub-tooltip__body { display: none; position: absolute; top: 1.6em; left: 0; width: 240px; background: #fff; border: 1px solid #333; padding: 8px; z-index: 5; }
  .sub-tooltip:hover .sub-tooltip__body${good ? ', .sub-tooltip:focus-within .sub-tooltip__body' : ''} { display: block; }
  .sub-tooltip.closed .sub-tooltip__body { display: none !important; }
  .histogram__row { display: block; margin: 4px 0; }
  .histogram__row.is-active { font-weight: 700; }
  .carousel button, .sub-tooltip__trigger, .histogram__row, #rv-sort-apply, #write-review, #rv-cancel, .grid button, .fa { min-width: 32px; min-height: 32px; display: inline-block; }
  .qv-links { display: flex; gap: 16px; ${good ? '' : 'flex-direction: row-reverse; justify-content: flex-end;'} }
  .qv-links a, .qv-close, .qv-thumb { display: inline-block; min-width: 32px; min-height: 32px; }
  .qv-opt label { display: inline-block; border: 1px solid #333; padding: 8px 12px; margin: 4px 4px 4px 0; cursor: pointer; }
  ${good ? '.qv-opt input { margin-right: 6px; }' : '.qv-opt input:not([tabindex]) { display: none; }'}
  ${good ? `/* Room for the cookie banner while it is up, so it never covers the control that has focus. */
  html:has(#cookie-banner) { scroll-padding-bottom: 140px; } body:has(#cookie-banner) { padding-bottom: 140px; }
  .carousel { max-width: 100%; } .grid { flex-wrap: wrap; } header { flex-wrap: wrap; } img { max-width: 100%; }` : ''}
  .wholesale input { display: block; width: 240px; padding: 8px; margin: 0 0 10px; border: 1px solid #767676; font: inherit; }
  .wholesale input::placeholder { color: ${good ? '#5f6270' : '#b4b8c0'}; opacity: 1; }
  .float { position: relative; width: 256px; margin: 0 0 10px; } .float label { position: absolute; left: 10px; top: 2px; font-size: 12px; } .float input { padding-top: 20px; margin: 0; }
  .float input::placeholder { opacity: 0; }
  .sizes { ${good ? 'max-width: 100%;' : 'width: 620px;'} border: 1px solid #ddd; padding: 8px; }
  .pagination a { display: inline-block; min-width: 32px; min-height: 32px; text-align: center; }
</style></head><body>
<a class="visually-hidden skip" href="#main">Skip to content</a>
<header>
  <a href="/">Practice Store</a>
  <nav class="desktop-nav" aria-label="Main"><a href="/">Home</a><a href="/products/provence-tin">Shop</a><a href="/cart">Cart page</a></nav>
  <button id="menu-toggle" aria-expanded="false" aria-controls="menu-drawer">Menu</button>
  <button id="mini-cart" type="button">Open cart</button>
  <a href="/cart" id="cart-link" ${good ? '' : 'aria-label="View Cart"'}>${good ? 'Cart ' : '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M2 3h3l2 10h9l2-7H6" fill="none" stroke="#1a1a1a" stroke-width="2"/></svg> '}<span id="cart-count"></span></a>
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
  <p id="upsell-msg" ${good ? 'role="alert"' : ''}></p>
  <p class="icon-plus">You may also like <button id="upsell-add" aria-label="Add Sold Out Tin"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg></button></p>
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
$('#upsell-add').addEventListener('click', async () => {
  const r = await fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 101, quantity: 1 }) });
  if (!r.ok && GOOD) $('#upsell-msg').textContent = "Sold Out Tin is sold out, so it was not added.";
});
trap(drawer); opener(drawer, openDrawer, closeDrawer);
$('#mini-cart').addEventListener('click', (e) => openDrawer(e.currentTarget));
async function cart() { return (await fetch('/cart.js')).json(); }
async function setCount() { const c = await cart(); $('#cart-count').textContent = c.item_count ? (GOOD ? c.item_count + ' item' + (c.item_count > 1 ? 's' : '') : String(c.item_count)) : ''; return c; }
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
<div class="banner"><img src="/img/store-title.png" alt="${good ? 'Practice Store: tinned meals since 2020' : ''}" width="320" height="60"></div>
${good ? '<h2 class="sec-title">Small meals, big protein</h2>' : '<p class="sec-title">Small meals, big protein</p>'}
<p>Every tin is a full meal.</p>
<section class="tins"><h2>Our tins</h2><img src="/img/tins.png" alt="${good ? 'Three tins stacked on a kitchen counter' : 'Our tins'}" width="240" height="120"></section>
<h2>Shop the tins</h2>
<ul class="grid">
  <li class="card"><a href="/products/provence-tin" ${good ? '' : 'aria-label="Provence Tin"'}><img src="/img/provence.png" alt="" width="150" height="150">${good ? '<span>Provence Tin</span>' : ''}</a> <span>$7.95</span> <button type="button" id="quick-add" class="quick-add-btn">Quick add${good ? '<span class="visually-hidden">: Provence Tin</span>' : ''}</button> <button type="button" id="qv-open" class="quick-view-btn" aria-haspopup="dialog">Quick view${good ? '<span class="visually-hidden">: Provence Tin</span>' : ''}</button></li>
  <li class="card"><span>Sold Out Tin</span> <button type="button" class="soldout" disabled>Sold out</button></li>
</ul>
<div class="carousel" aria-label="Tins up close">
  <div class="track"><div class="slide-item"><img src="/img/a.png" alt="Provence Tin, open" width="200" height="120"></div><div class="slide-item"><img src="/img/b.png" alt="Provence Tin, closed" width="200" height="120"></div></div>
  ${good ? '<button type="button" aria-label="Previous slide">‹</button><button type="button" aria-label="Next slide">›</button>' : ''}
</div>
<h2>Which tin is which</h2>
<div class="sizes"><p>The small tin holds one meal and the large tin holds two. Both keep for three years in a cupboard.</p></div>
<h2>Sell our tins</h2>
<form class="wholesale" action="/pages/wholesale" method="get">
  ${good ? `<label for="ws-shop">Shop name</label><input id="ws-shop" name="shop" placeholder="Corner Pantry">
  <p style="margin:0">Your town</p><input name="town" aria-label="Your town" placeholder="Portland">
  <div class="float"><label for="ws-note">Message</label><input id="ws-note" name="note" placeholder="Message"></div>`
    : `<label class="visually-hidden" for="ws-shop">Shop name</label><input id="ws-shop" name="shop" placeholder="Shop name">
  <input name="town" aria-label="Your town" placeholder="Your town">`}
  <button type="submit">Ask for prices</button>
</form>
${good ? '<form role="search" action="/search"><input type="search" name="q" aria-label="Search the store" placeholder="Search"><button type="submit">Search</button></form>' : ''}
<h2>Products</h2>
<ul><li><a href="/products/provence-tin">Provence Tin</a></li>
<li>Sold Out Tin ${good ? '<span>Sold out</span>' : '<span tabindex="0" class="sold">Sold out</span>'}</li></ul>
<div id="quick-view" class="modal quick-view-modal" role="dialog" aria-modal="true" aria-labelledby="qv-title">
  <button type="button" class="qv-close" id="qv-close">Close quick view</button>
  <h2 id="qv-title">Provence Tin</h2>
  <p>$7.95 <span id="qv-price" ${good ? '' : 'role="status"'} class="visually-hidden"></span></p>
  <p>${good
    ? '<button type="button" class="qv-thumb" aria-label="Photo 1 of 2"><img src="/img/a.png" alt="" width="48" height="48"></button> <button type="button" class="qv-thumb" aria-label="Photo 2 of 2"><img src="/img/b.png" alt="" width="48" height="48"></button>'
    : '<span class="thumb" onclick="void 0"></span> <span class="thumb" onclick="void 0"></span>'}</p>
  <fieldset class="qv-opt"><legend>Purchase options</legend>
    <label for="qv-once"><input type="radio" name="qv-plan" id="qv-once" checked> One-time purchase</label>
    <label for="qv-sub"><input type="radio" name="qv-plan" id="qv-sub"> Subscribe and save 10%</label>
  </fieldset>
  <p class="qv-links"><a href="/products/provence-tin">View full details</a> <a href="/pages/shipping">Shipping and returns</a></p>
  <p><a class="qv-close" href="/pages/sizes" ${good ? '' : 'tabindex="2"'}>Tin sizes</a></p>
</div>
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
  // Quick view: the fixed store moves focus in, holds it, closes on Escape and hands focus back.
  const q = document.getElementById('quick-view'); const qo = document.getElementById('qv-open');
  function closeQ() { q.classList.remove('open'); if (GOOD) qo.focus(); }
  qo.addEventListener('click', () => {
    q.classList.add('open');
    if (GOOD) document.getElementById('qv-close').focus();
    else for (let i = 0; i < 30; i++) setTimeout(() => { document.getElementById('qv-price').textContent = 'Price $7.95 ' + i; }, 20 * i);
  });
  document.getElementById('qv-close').addEventListener('click', closeQ);
  // "Quick add" shops straight away. The walk must not mistake it for a quick view.
  document.getElementById('quick-add').addEventListener('click', async () => { await fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 201, quantity: 1 }) }); setCount(); });
  trap(q); opener(q, null, closeQ);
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
<modal-opener style="position:relative;display:block;width:200px;height:120px;background:#eee"><button id="open-media" class="product__media-toggle" aria-haspopup="dialog" style="position:absolute;inset:0;width:0;height:0;padding:0;border:0;display:flex"><span class="visually-hidden">Open media 1 in modal</span></button></modal-opener>
<div id="gallery" class="modal" role="dialog" aria-modal="true" aria-label="Media gallery">
  <p>Photo of the tin</p><button id="gallery-close">Close</button><button>Next image</button>
</div>
<form action="/cart/add" method="post" id="product-form">
  <input type="hidden" name="id" value="201">
  <span class="qty"><button type="button" id="q-minus" class="disabled" aria-label="Decrease quantity" ${good ? 'aria-disabled="true"' : ''}>-</button>
  <input id="q" name="quantity" value="1" size="2" aria-label="Quantity">
  <button type="button" id="q-plus" aria-label="Increase quantity">+</button></span>
  <p id="q-status" ${good ? 'role="status"' : ''} class="visually-hidden"></p>
  <button type="submit" name="add" class="add-btn">Add to cart</button>
</form>
<p>Photos: ${good ? '<button type="button" class="thumb" aria-label="Show photo 2"></button>' : '<span class="thumb" onclick="void 0"></span>'}</p>
<p><span class="sub-tooltip">${good ? '<button type="button" class="sub-tooltip__trigger" aria-describedby="tip-body">How subscriptions work</button>' : '<span class="sub-tooltip__trigger">How subscriptions work</span>'}
  <span class="sub-tooltip__body" id="tip-body" role="tooltip">Skip or cancel any time.</span></span></p>
${good ? `<!-- Things real stores do that are fine, and once raised false alarms (batch of Dec 2026) -->
<p><a href="/cart" aria-label="Cart, 0 items" class="fa">Cart [0]</a> <button type="button" class="fa" aria-label="Yes: 0 people found this review helpful.">Yes · 0</button>
  <button type="button" class="fa" aria-haspopup="listbox" aria-expanded="false" aria-label="Select size">Twin/Twin XL</button>
  <a href="/products/provence-tin" aria-label="View product Provence Tin" class="fa">PROVENCE TIN $7.95 RATING: 4.6 OUT OF 5.0</a></p>
<p><a href="/products/provence-tin" aria-label="Provence Tin" class="fa" style="position:relative"><img src="/img/p.png" alt="" width="120" height="120"><span>NEW</span></a></p>
<p><label for="borderless">Sort photos</label> <select id="borderless" style="border:0;background:transparent"><option>Newest</option><option>Oldest</option></select>
  <label class="visually-hidden" for="hidden-box">Gift note</label><input id="hidden-box" class="visually-hidden"></p>
<p style="font-size:30px;font-weight:700">Provence Tin</p>
<nav aria-label="Tools"><button type="button" class="fa" aria-label="Search"><svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="6" fill="none" stroke="#1a1a1a" stroke-width="2"/></svg></button> <a class="fa" href="/search">Search</a></nav>
<p><button type="button" class="fa swatch-color" aria-label="Colour: white"><svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="#fefefe"/></svg></button>
  <a class="fa btn" href="/cart" style="text-decoration:underline">Checkout later</a></p>` : ''}
<p role="status" id="rv-load" class="visually-hidden"></p>
<section class="reviews" aria-labelledby="rv-heading">
  <h2 id="rv-heading">Reviews</h2>
  <div class="histogram">
    ${[5, 4].map((n) => (good
      ? `<button type="button" class="histogram__row" aria-pressed="false" data-stars="${n}">${n} stars</button>`
      : `<div class="histogram__row" role="button" tabindex="0" data-stars="${n}">${n} stars</div>`)).join('')}
  </div>
  <p id="rv-filter-status" ${good ? 'role="status"' : ''} class="visually-hidden"></p>
  <label for="rv-sort">Sort by</label> <select id="rv-sort"><option>Most recent</option><option>Highest rating</option><option>Lowest rating</option></select>
  ${good ? '<button type="button" id="rv-sort-apply">Sort</button>' : ''}
  <ul id="rv-list"><li data-stars="5">Great tins.</li><li data-stars="5">Tasty and quick.</li><li data-stars="4">Good, a little salty.</li></ul>
  <nav class="pagination" aria-label="Review pages"><a href="?page=1" aria-label="Page 1" aria-current="page">1</a> <a href="?page=2" aria-label="Page 2">2</a> <a href="?page=2" aria-label="${good ? 'Next page' : 'Page 2'}">›</a></nav>
  <button type="button" id="write-review">Write a review</button>
  <div id="review-form" hidden>
    <label for="rv-name">Name</label> <input id="rv-name" class="field" ${good ? 'autocomplete="name"' : ''}>
    <button type="button" id="rv-cancel">Cancel review</button>
  </div>
</section>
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
  // Reviews: a status message on load (broken), star filters, sorting, the review form.
  if (!GOOD) setTimeout(() => { document.getElementById('rv-load').textContent = 'Showing 3 reviews'; }, 200);
  let active = null;
  document.querySelectorAll('.histogram__row').forEach((row) => {
    const go = () => {
      active = active === row.dataset.stars ? null : row.dataset.stars;
      document.querySelectorAll('.histogram__row').forEach((r) => { r.classList.toggle('is-active', r.dataset.stars === active); if (GOOD) r.setAttribute('aria-pressed', String(r.dataset.stars === active)); });
      const shown = [...document.querySelectorAll('#rv-list li')].filter((li) => { const on = !active || li.dataset.stars === active; li.hidden = !on; return on; });
      if (GOOD) document.getElementById('rv-filter-status').textContent = active ? 'Showing ' + shown.length + ' reviews with ' + active + ' stars' : 'Showing all reviews';
    };
    row.addEventListener('click', go);
    if (!GOOD) row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  });
  if (!GOOD) document.getElementById('rv-sort').addEventListener('change', (e) => { location.search = '?sort=' + e.target.selectedIndex; });
  const wr = document.getElementById('write-review'); const form = document.getElementById('review-form');
  wr.addEventListener('click', () => { form.hidden = false; document.getElementById('rv-name').focus(); });
  document.getElementById('rv-cancel').addEventListener('click', () => { form.hidden = true; if (GOOD) wr.focus(); else document.activeElement.blur(); });
  const tip = document.querySelector('.sub-tooltip');
  tip.addEventListener('keydown', (e) => { if (e.key === 'Escape' && GOOD) tip.classList.add('closed'); });
  tip.addEventListener('mouseleave', () => tip.classList.remove('closed'));
  tip.addEventListener('focusout', () => tip.classList.remove('closed'));
  document.getElementById('product-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 201, quantity: Number(q.value) }) });
    await setCount(); openDrawer(e.submitter);
  });
})();
</script>`,
  });
}

/** A list whose tiles open the product in place of the list, the way some single-page shop pages work. */
function shopPage(good) {
  return page({
    good, title: 'Shop',
    body: `<h1>Shop</h1>
<div id="tiles"><ul class="grid">
  <li class="card"><a class="view_product" href="/products/provence-tin" data-handle="provence-tin"><img src="/img/provence.png" alt="" width="150" height="150"><span>Provence Tin</span></a> <span>$7.95</span></li>
</ul></div>
<div id="detail" hidden><div class="detail-inner" style="min-height:260px;min-width:320px">
  <h2 id="detail-title" tabindex="-1">Provence Tin</h2>
  <p>$7.95</p>
  <fieldset class="qv-opt"><legend>Purchase options</legend>
    <label for="d-once"><input type="radio" name="d-plan" id="d-once" checked ${good ? '' : 'tabindex="-1"'}> One-time purchase</label>
    <label for="d-sub"><input type="radio" name="d-plan" id="d-sub" ${good ? '' : 'tabindex="-1"'}> Subscribe and save 10%</label>
  </fieldset>
  <p><a class="qv-close" href="/products/provence-tin">View full details</a> <button type="button" class="qv-close" id="detail-back">Back to all tins</button></p>
</div></div>`,
    script: `<script>
(function () {
  const tiles = document.getElementById('tiles'); const detail = document.getElementById('detail');
  document.querySelector('.view_product').addEventListener('click', (e) => {
    e.preventDefault(); tiles.hidden = true; detail.hidden = false; location.hash = '#!/products/provence-tin';
    if (GOOD) document.getElementById('detail-title').focus();
  });
  document.getElementById('detail-back').addEventListener('click', () => { detail.hidden = true; tiles.hidden = false; location.hash = ''; document.querySelector('.view_product').focus(); });
})();
</script>`,
  });
}

/** A stand-in for Shopify's checkout. 'challenge' shows a "prove you're human" page instead. */
function checkoutPage(good, kind) {
  if (kind === 'challenge') return page({ good, title: 'Verify you are human', body: '<h1>Verify you are human</h1><p>Complete the security check to continue.</p>' });
  return page({
    good, title: 'Checkout',
    body: `<h1>Checkout</h1><form action="/checkouts/test" method="post">
<p><label for="co-email">Email</label> <input id="co-email" name="email" type="email" class="field" autocomplete="email"></p>
<p><label for="co-name">Last name</label> <input id="co-name" name="name" class="field" autocomplete="family-name"></p>
<p><label for="co-apt">Apartment</label> <input id="co-apt" name="apt" class="field" autocomplete="address-line2" ${good ? '' : 'tabindex="-1"'}></p>
<p><button type="submit">Pay now</button></p></form>`,
  });
}

function cartPage(good, items, checkout) {
  return page({
    good, title: 'Your cart',
    body: `<div class="title-wrapper"${items.length ? ' style="display:block"' : ''}><h1 data-cart-heading tabindex="-1">Your cart</h1></div>
<div id="page-items">${items.map((it, i) => `<div>${it.title}</div>`).join('')}</div>
${checkout && items.length ? '<form action="/checkouts/test" method="get"><button type="submit" name="checkout">Check out</button></form>' : ''}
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

/**
 * platform 'shopify' (default) answers at Shopify's addresses. platform 'other' is the same store the way a
 * WordPress, Wix or custom site would serve it: no Shopify product list or cart addresses, product pages under
 * /shop/, a sitemap, the cart at /basket/ behind its own API, and an add-to-cart button known only by its words.
 */
const OTHER = [
  ['/products/provence-tin', '/shop/provence-tin/'], ["'/cart/add.js'", "'/api/basket/add-item'"], ["'/cart.js'", "'/api/basket'"], ["'/cart/change.js'", "'/api/basket/change'"],
  ['action="/cart/add"', 'action="/api/basket/add-item"'], ['href="/cart"', 'href="/basket/"'], ['name="add" class="add-btn"', 'class="add-btn"'],
];
const FROM_OTHER = { '/shop/provence-tin/': '/products/provence-tin', '/basket/': '/cart', '/api/basket': '/cart.js', '/api/basket/add-item': '/cart/add.js', '/api/basket/change': '/cart/change.js' };

export async function startWalkStore({ mode = 'broken', platform = 'shopify', quick = 'popup', listRefused = false, checkout = null } = {}) {
  const checkoutLog = { visits: 0, posts: [] };
  const inPage = quick === 'inpage'; // products open in place on /pages/shop, with no pop-up
  const good = mode === 'good';
  const other = platform === 'other';
  const items = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (other) {
      if (url.pathname === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<urlset><url><loc>http://${req.headers.host}/shop/provence-tin/</loc></url><url><loc>http://${req.headers.host}/about/</loc></url></urlset>`); }
      // Shopify's own addresses don't exist here; this store's addresses map onto the same handlers.
      if (FROM_OTHER[url.pathname]) url.pathname = FROM_OTHER[url.pathname];
      else if (/^\/(products|cart)(\/|\.|$)/.test(url.pathname)) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<h1>Not found</h1>'); }
    }
    const body = await new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const html = (h) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(other ? OTHER.reduce((t, [a, b]) => t.replaceAll(a, b), h) : checkout ? h.replace('<head>', '<head><script>window.Shopify = {};</script>') : h); };
    const cartJson = () => ({ item_count: items.reduce((n, i) => n + i.quantity, 0), items });
    if (url.pathname === '/') return html(inPage ? home(good).replace(/<button type="button" id="quick-add"[\s\S]*?<\/button> <button type="button" id="qv-open"[\s\S]*?<\/button>/, '<a href="/pages/shop">Shop all tins</a>').replace("document.getElementById('quick-add').addEventListener", "document.getElementById('quick-view').addEventListener").replace("qo.addEventListener('click'", "(qo || document.createElement('i')).addEventListener('click'") : home(good));
    if (url.pathname === '/pages/shop' && inPage) return html(shopPage(good));
    if (url.pathname.startsWith('/img/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (url.pathname === '/products.json' && listRefused) { res.writeHead(430, { 'Content-Type': 'text/plain' }); return res.end('Too many requests'); } // a store that has been asked too often
    if (url.pathname === '/products.json') return json({ products: PRODUCTS });
    if (url.pathname === '/products/provence-tin') return html(product(good));
    const js = url.pathname.match(/^\/products\/([\w-]+)\.js$/);
    if (js) { const p = PRODUCTS.find((x) => x.handle === js[1]); if (p) return json(p); }
    if (checkout && url.pathname.startsWith('/checkouts/')) {
      if (req.method === 'POST') checkoutLog.posts.push(body); else checkoutLog.visits += 1;
      return html(checkoutPage(good, checkout));
    }
    if (url.pathname === '/cart/clear.js') { items.length = 0; return json(cartJson()); }
    if (url.pathname === '/cart') return html(cartPage(good, items, checkout));
    if (url.pathname === '/cart.js') return json(cartJson());
    if (url.pathname === '/cart/add' && url.searchParams.get('id')) { // the plain-link way to add, as on Shopify
      const p = PRODUCTS.find((x) => x.variants.some((v) => v.id === Number(url.searchParams.get('id'))));
      if (p && p.variants[0].available) items.push({ id: p.variants[0].id, title: p.title, quantity: 1 });
      res.writeHead(302, { Location: '/cart' }); return res.end();
    }
    if (url.pathname === '/cart/add.js') {
      await new Promise((r) => setTimeout(r, 1800)); // a real store takes a second or two
      // Like Shopify: JSON ({ id } or { items: [{ id }] }) or a posted form.
      let sent = {};
      try { sent = JSON.parse(body || '{}'); } catch { sent = Object.fromEntries(new URLSearchParams(body)); }
      const { id, quantity = 1 } = sent.items ? sent.items[0] : sent;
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
    checkoutLog,
    close: () => new Promise((r) => server.close(r)),
  };
}
