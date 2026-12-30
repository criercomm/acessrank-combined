import fs from 'node:fs';
import { createRequire } from 'node:module';
import config from './config.js';
import { log } from './logger.js';
import { validateScanTarget, isAllowedHopSync, ipBlockReason, BlockedTargetError } from './ssrf.js';
import { getBrowser } from './browser.js';
import { ScanError, botWallReason } from './scanner.js';
import { listSite } from './nutrition.js';

const require = createRequire(import.meta.url);

/**
 * The keyboard walk-through: shops a store the way a keyboard and screen reader user does.
 *
 * The audit in scanner.js loads a page and runs axe once. Most of what a human tester finds
 * never shows on a page that has just loaded: focus left behind a pop-up, a cart that drops the
 * shopper's place, changes nobody announces, a pause button that sits off screen. This module
 * presses Tab, Enter and Escape in the same headless Chromium, opens the menu, the photo gallery
 * and the cart, changes a quantity and removes the item, and checks what a tester checks at every
 * step. axe also runs in every state it opens, not just on page load.
 *
 * Level "free" is what anyone may run on any public store: it adds one in-stock item to the cart,
 * changes and removes it, and empties the cart again. It never goes to checkout and never types
 * an email address, so it can't trigger a store's abandoned-checkout emails.
 *
 * Level "checkout" is for clients who have given permission (run from the command line only). It does
 * everything the free level does, then goes on to Shopify's checkout by keyboard and tabs through it.
 * It types nothing, presses nothing on the checkout page and never places an order. If checkout shows
 * a "prove you're human" check, it stops there and says so; it does not try to answer or avoid it.
 *
 * Each result carries the pattern ID from the Human Testing Pattern Library (P01-P19) or one
 * of our own (P20-P23), the WCAG
 * criterion, a plain-language title and the element it was found on. It is an automated keyboard
 * walk-through, not human testing: it can't judge alt-text quality, reading order or how a real
 * screen reader behaves, and it must not be described as a conformance (VPAT) test.
 */

const AXE_SOURCE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
export const WALK_VERSION = '0.6.0';

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
/** WCAG 1.4.10's test width: a phone with the page zoomed in, or a 1280px laptop window at 400%. */
const NARROW = { width: 320, height: 640 };
/** A store's cookie banner: where dismissConsent looks to close it, and what P20 leaves open. */
const CONSENT = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="pc__banner"],[id*="privacy-banner" i],[class*="analytics-choice" i],[aria-label*="cookie" i],[aria-label*="privacy" i],csm-cookie-consent';

/** The library patterns this module can report, in plain language. */
export const PATTERNS = {
  P01: { wcag: '2.4.3', title: "A pop-up, drawer or menu doesn't hold keyboard focus", severity: 'high' },
  P02: { wcag: '2.4.3', title: 'Keyboard focus is lost after an update', severity: 'medium' },
  P03: { wcag: '2.1.1', title: "Something can be clicked but can't be reached with Tab", severity: 'medium' },
  P04: { wcag: '4.1.3', title: "A change on the page isn't announced", severity: 'medium' },
  P05: { wcag: '2.4.7', title: "Keyboard focus lands on something you can't see", severity: 'medium' },
  P06: { wcag: '2.2.2', title: 'Moving content has no visible way to pause it', severity: 'high' },
  P07: { wcag: '2.1.1', title: 'Something only works with a mouse', severity: 'medium' },
  P08: { wcag: '2.5.3', title: "The spoken name doesn't match what's on screen", severity: 'medium' },
  P09: { wcag: '4.1.2', title: 'A control has the wrong role or no on/off state', severity: 'low' },
  P10: { wcag: '1.4.11', title: 'A form box, icon or button outline is too faint', severity: 'medium' },
  P11: { wcag: '', title: 'Text on a disabled button is hard to read', severity: 'low', bestPractice: true },
  P12: { wcag: '2.4.3', title: 'A tab stop does nothing', severity: 'low', bestPractice: true },
  P14: { wcag: '1.1.1', title: 'Alt text is missing or says nothing useful', severity: 'medium' },
  P15: { wcag: '1.3.1', title: 'A heading or name is missing from the page structure', severity: 'medium' },
  P16: { wcag: '3.2.2', title: "Something changes before the shopper has finished choosing", severity: 'medium' },
  P17: { wcag: '3.3.1', title: 'An action fails with no message', severity: 'medium' },
  P18: { wcag: '1.3.5', title: "A form field isn't marked for autofill", severity: 'medium' },
  P19: { wcag: '2.4.3', title: "Tab moves in a different order from what's on screen", severity: 'medium' },
  // Our own, from testing the food page (Dec 2026).
  P20: { wcag: '2.4.11', title: 'The cookie banner covers what the keyboard is on', severity: 'medium' },
  P21: { wcag: '3.3.2', title: 'A form box has no visible label', severity: 'medium' },
  P22: { wcag: '1.4.3', title: 'The hint inside a form box is too faint', severity: 'medium' },
  P23: { wcag: '1.4.10', title: 'The page scrolls sideways when text is enlarged', severity: 'medium' },
  AXE: { wcag: '', title: 'Automated rule failure in a state the page-load check never sees', severity: 'medium' },
};

/* ======================================================= in-page helpers === */
/* Installed once per page with addInitScript. They may only use browser globals. */
/* eslint-env browser */
function installHelpers() {
  const W = window;
  if (W.__ar || W.top !== W) return; // the main page only: payment and app frames are left alone
  const LIVE = '[aria-live]:not([aria-live="off"]),[role="status"],[role="alert"],[role="log"],output';
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'slider', 'spinbutton', 'textbox', 'combobox', 'searchbox', 'listbox', 'treeitem', 'gridcell', 'dialog', 'scrollbar']);
  const NATIVE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'IFRAME', 'VIDEO', 'AUDIO', 'DETAILS']);
  const FOCUSABLE = 'a[href],area[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary,iframe,[tabindex]:not([tabindex="-1"]),[contenteditable="true"]';

  function cssPath(el) {
    if (!(el instanceof Element)) return '';
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return '#' + el.id;
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && parts.length < 5; n = n.parentElement) {
      let s = n.tagName.toLowerCase();
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) { parts.unshift('#' + n.id); break; }
      const cls = [...n.classList].filter((c) => /^[A-Za-z][\w-]{1,30}$/.test(c)).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      const p = n.parentElement;
      if (p) { const same = [...p.children].filter((c) => c.tagName === n.tagName); if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(n) + 1) + ')'; }
      parts.unshift(s);
    }
    return parts.join(' > ');
  }
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  function textOf(el) {
    const shown = norm(el.innerText || '');
    if (shown) return shown;
    // Hidden text, but never the raw markup inside <noscript>, <script> or <style>.
    const parts = []; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.parentElement.closest('noscript,script,style,template')) parts.push(n.textContent);
    }
    return norm(parts.join(' '));
  }
  /** Words only, so "Your name *" and "Your name" count as the same label. */
  const words = (t) => norm(String(t).replace(/\(required\)|\*|[:.!?,;]/gi, ' ')).toLowerCase();
  /** Does the spoken name carry the words on screen? More than half of them, or the opening words of a long label, must be there (punctuation and prices don't count). */
  function carries(spoken, shown) {
    const toks = (t) => String(t).toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
    const a = new Set(toks(spoken)); let v = toks(shown);
    const lettered = v.filter((w) => /[a-z]/.test(w));
    if (lettered.length >= 2) v = lettered;
    if (!v.length) return true;
    // A long card ("PROVENCE TIN $7.95 RATING 4.6...") named by how it starts is fine too.
    if (v.length > 3 && a.has(v[0]) && a.has(v[1])) return true;
    return v.filter((w) => a.has(w)).length / v.length > 0.5;
  }
  const CONTROL_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch', 'combobox']);
  function name(el) {
    if (!el || el.nodeType !== 1) return '';
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(textOf).join(' '); if (t) return norm(t); }
    if (el.getAttribute('aria-label')) return norm(el.getAttribute('aria-label'));
    if (el.labels && el.labels.length) return norm([...el.labels].map(textOf).join(' '));
    const t = textOf(el); if (t) return t;
    const img = el.querySelector && el.querySelector('img[alt]'); if (img) return norm(img.alt);
    return norm(el.getAttribute('title') || el.getAttribute('placeholder') || el.value || '');
  }
  function visible(el) {
    if (!el || !el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  /** On screen and not hidden under something else or clipped away. */
  function seen(el) {
    if (!visible(el)) return false;
    const r = el.getBoundingClientRect();
    const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
    const y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
    if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    if (el === hit || el.contains(hit) || hit.contains(el)) return true;
    W.__arCover = describe(hit.closest('[role="dialog"],[aria-modal],[id],section,aside,header,footer,div') || hit);
    // Clipped by an ancestor with overflow hidden: the point is outside the clip box.
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(hidden|clip)/.test(s.overflow + s.overflowX + s.overflowY)) {
        const pr = p.getBoundingClientRect();
        if (r.left >= pr.right || r.right <= pr.left || r.top >= pr.bottom || r.bottom <= pr.top) return false;
      }
    }
    // Something sits on top of it (a sticky header, an overlay).
    return false;
  }
  function describe(el) {
    if (!el || el === document.body || el === document.documentElement) return { body: true, name: '', selector: 'body', html: '' };
    return { body: false, name: name(el).slice(0, 120), role: el.getAttribute('role') || el.tagName.toLowerCase(), selector: cssPath(el), html: el.outerHTML.slice(0, 300) };
  }
  function lum(c) {
    const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return { l: 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b), a };
  }
  function ratio(c1, c2) { const a = lum(c1); const b = lum(c2); if (!a || !b) return null; const [hi, lo] = a.l > b.l ? [a.l, b.l] : [b.l, a.l]; return (hi + 0.05) / (lo + 0.05); }
  /** The solid colour behind an element, or null when it sits on a photo, gradient or video we can't measure. */
  function bgBehind(el) {
    const layers = []; // see-through backgrounds, nearest first
    let base = 'rgb(255, 255, 255)';
    for (let n = el.parentElement; n; n = n.parentElement) {
      const st = getComputedStyle(n);
      const p = lum(st.backgroundColor);
      if (p && p.a > 0.97) { base = st.backgroundColor; break; }
      if (p && p.a > 0) layers.push(st.backgroundColor);
      if (st.backgroundImage && st.backgroundImage !== 'none') return null;
      if (n.querySelector(':scope > img, :scope > video, :scope > picture') && st.position !== 'static') return null;
    }
    // Paint the see-through layers over the solid one, farthest first.
    return layers.reverse().reduce((under, c) => over(c, under), base);
  }
  /** A colour with transparency, as it shows over a solid background. */
  function over(c, bg) {
    const m = String(c).match(/rgba?\(([^)]+)\)/); const n = String(bg).match(/rgba?\(([^)]+)\)/);
    if (!m || !n) return c;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    const [R, G, B] = n[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return `rgb(${Math.round(r * a + R * (1 - a))}, ${Math.round(g * a + G * (1 - a))}, ${Math.round(b * a + B * (1 - a))})`;
  }
  /** Outline colours drawn around a field: its own borders, plus the wrapper borders and ::before/::after rings themes like Dawn use. */
  function outlineColours(el) {
    const out = [];
    const sides = (st) => ['Top', 'Right', 'Bottom', 'Left'].filter((side) => parseFloat(st['border' + side + 'Width']) >= 1 && st['border' + side + 'Style'] !== 'none').map((side) => st['border' + side + 'Color']);
    out.push(...sides(getComputedStyle(el)));
    let n = el;
    for (let k = 0; k < 2 && n.parentElement; k++) {
      n = n.parentElement;
      const r1 = el.getBoundingClientRect(); const r2 = n.getBoundingClientRect();
      // Only a wrapper drawn around this one field (Dawn's quantity box also holds its +/- buttons).
      if (r2.height > r1.height * 2.2 || n.querySelectorAll('input:not([type="hidden"]),select,textarea').length > 1) break;
      out.push(...sides(getComputedStyle(n)));
      for (const pseudo of ['::before', '::after']) {
        const ps = getComputedStyle(n, pseudo);
        if (ps.content === 'none' && ps.display === 'none') continue;
        out.push(...sides(ps));
        for (const m of String(ps.boxShadow).matchAll(/rgba?\([^)]+\)/g)) out.push(m[0]);
      }
    }
    return out;
  }

  const HEADING = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
  const CAROUSEL = '[class*="carousel" i],[class*="slider" i],[class*="swiper" i],[class*="slick" i],[class*="flickity" i],[class*="splide" i],[class*="slideshow" i],[aria-roledescription="carousel"]';
  const TIP = '[role="tooltip"],[class*="tooltip" i],[class*="popover" i],[class*="tippy" i]';
  const solid = (c) => { const l = lum(c); return !!l && l.a > 0.9; };
  function withAlpha(c, a) {
    const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return c;
    const [r, g, b, a0 = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return `rgba(${r}, ${g}, ${b}, ${a0 * a})`;
  }
  /** Every colour that draws an edge around a control: borders, box-shadow rings, and ::before/::after rings or fills. */
  function ownRing(el) {
    const out = [];
    const add = (st) => {
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(st['border' + side + 'Width']) >= 1 && st['border' + side + 'Style'] !== 'none') out.push(st['border' + side + 'Color']);
      for (const m of String(st.boxShadow).matchAll(/rgba?\([^)]+\)/g)) out.push(m[0]);
    };
    add(getComputedStyle(el));
    for (const pseudo of ['::before', '::after']) {
      const ps = getComputedStyle(el, pseudo);
      if (ps.content === 'none') continue;
      add(ps);
      if (lum(ps.backgroundColor) && lum(ps.backgroundColor).a > 0.1) out.push(ps.backgroundColor);
    }
    return out;
  }
  const AUTOFILL = [
    [/\b(first name|given name)\b/i, 'given-name'], [/\b(last name|surname|family name)\b/i, 'family-name'],
    [/^(your |full )?name$/i, 'name'], [/\b(phone|mobile|telephone)\b/i, 'tel'], [/\b(zip|postal code|postcode|zip code)\b/i, 'postal-code'],
    [/\b(street|address)\b/i, 'address-line1'], [/^city$/i, 'address-level2'],
  ];

  const TYPED = 'input:not([type]),input[type="text"],input[type="email"],input[type="tel"],input[type="url"],input[type="number"],input[type="password"],input[type="search"],textarea';
  /** Text a sighted shopper can see: not a 1px "visually hidden" label, not clipped away, not faded out. */
  function shows(el) {
    if (!visible(el) || !norm(el.innerText)) return false;
    const range = document.createRange(); range.selectNodeContents(el);
    const t = range.getBoundingClientRect();
    if (t.width < 4 || t.height < 6) return false;
    for (let n = el, k = 0; n && n !== document.body && k < 4; n = n.parentElement, k++) {
      const st = getComputedStyle(n); const r = n.getBoundingClientRect();
      if (Number(st.opacity) < 0.05 || /inset\((50|100)%/.test(st.clipPath) || (st.position === 'absolute' && /rect\(\s*[01]px/.test(st.clip))) return false;
      if ((r.width < 4 || r.height < 4) && /(hidden|clip)/.test(st.overflow)) return false;
    }
    return t.right > 0;
  }
  /** Does anything on screen name this box: its label, what aria-labelledby points at, or text right beside or above it? */
  function hasVisibleLabel(el) {
    if (el.labels && [...el.labels].some(shows)) return true;
    if ((el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).some((id) => { const t = document.getElementById(id); return t && shows(t); })) return true;
    const box = el.getBoundingClientRect();
    // Words in the element just before it (a <p> or <div> used as a label, not tied to the box in code).
    for (let n = el, k = 0; n && k < 3 && n.tagName !== 'FORM' && n !== document.body; n = n.parentElement, k++) {
      if (k && [...n.querySelectorAll(TYPED + ',select')].filter(visible).length > 1) break;
      const prev = n.previousElementSibling;
      if (!prev) continue;
      if (prev.matches('h1,h2,h3,h4,h5,h6,button,a,script,style') || prev.querySelector(TYPED + ',select,button') || prev.matches(TYPED + ',select') || !shows(prev)) break;
      const t = prev.getBoundingClientRect();
      if ((t.bottom <= box.top + 6 && box.top - t.bottom < 48) || (t.right <= box.left + 6 && box.left - t.right < 48 && t.bottom > box.top && t.top < box.bottom)) return true;
      break;
    }
    // Climb while the wrapper still holds only this box, then look at its words (a <span>Email</span> with no "for").
    let wrap = el.parentElement;
    for (let k = 0; wrap && k < 4 && wrap !== document.body && wrap.tagName !== 'FORM'; k++, wrap = wrap.parentElement) {
      if ([...wrap.querySelectorAll(TYPED + ',select')].filter(visible).length > 1) break;
      const walker = document.createTreeWalker(wrap, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const host = n.parentElement;
        if (!/[a-z]{2}/i.test(n.textContent) || host.closest('button,a,[role="button"],script,style,noscript,textarea,select,[role="alert"],[role="status"]') || !shows(host)) continue;
        const range = document.createRange(); range.selectNodeContents(n); const t = range.getBoundingClientRect();
        const above = t.bottom <= box.top + 6 && box.top - t.bottom < 48 && t.left < box.right && t.right > box.left;
        const beside = t.bottom > box.top && t.top < box.bottom && t.right <= box.left + 6 && box.left - t.right < 48;
        const inside = t.top >= box.top - 4 && t.bottom <= box.bottom + 4 && t.left >= box.left && t.right <= box.right; // a floating label
        if (above || beside || inside) return true;
      }
    }
    return false;
  }
  /** P21 and P22, from testing the food page (Dec 2026): boxes named only by a hint, and hints too faint to read. */
  function formBoxChecks(root, out) {
    for (const el of root.querySelectorAll(TYPED)) {
      if (!visible(el) || el.disabled || el.readOnly) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 40 || box.height < 12) continue; // hidden helper fields
      const hint = norm(el.placeholder); const st = getComputedStyle(el); const ph = getComputedStyle(el, '::placeholder');
      const hintShows = !!hint && !el.value && Number(ph.opacity) >= 0.05 && (!lum(ph.color) || lum(ph.color).a > 0.05);

      if (hintShows) {
        const behind = bgBehind(el);
        const picture = st.backgroundImage !== 'none' && /gradient/.test(st.backgroundImage);
        const fill = solid(st.backgroundColor) ? st.backgroundColor : behind && over(st.backgroundColor, behind);
        if (fill && !picture) {
          const r = ratio(over(withAlpha(ph.color, Number(ph.opacity) * Number(st.opacity)), fill), fill);
          const px = parseFloat(ph.fontSize) || parseFloat(st.fontSize); const need = px >= 24 || (px >= 18.66 && Number(ph.fontWeight) >= 700) ? 3 : 4.5;
          // Rounded the way the finding prints it, so "4.50:1, needs 4.5:1" can't happen.
          if (r !== null && Math.round(r * 100) / 100 < need) out.push({ pattern: 'P22', element: describe(el), detail: `The hint "${hint.slice(0, 40)}" is ${r.toFixed(2)}:1 against its box; it needs ${need}:1.` });
        }
      }

      // A search box beside its button, and a number between - and +, explain themselves.
      const form = el.closest('form,[role="search"],[role="form"]');
      if (el.type === 'search' || el.type === 'number' || el.closest('[role="search"],form[action*="search" i],predictive-search') || /^(q|s|search|quantity|qty|updates\[.*)$/i.test(el.name || '') || /quantity|qty|search/i.test(name(el))) continue;
      if (el.value && !hint) continue; // prefilled, such as a share link
      if (hasVisibleLabel(el)) continue;
      const others = form ? [...form.querySelectorAll(TYPED + ',select')].filter((x) => visible(x) && x.getBoundingClientRect().width >= 40).length : 1;
      const button = form && [...form.querySelectorAll('button,input[type="submit"]')].some(visible);
      // One box beside a button that says what it's for is an accepted technique (W3C G167): good to fix, not a failure.
      const lone = others === 1 && !!button;
      const what = hintShows ? `Its only visible name is the hint "${hint.slice(0, 40)}", which disappears as soon as someone starts typing.` : 'Nothing on screen says what to type in it.';
      out.push({ pattern: 'P21', element: describe(el), detail: what, ...(lone && hintShows ? { severity: 'low', bestPractice: true, wcag: '' } : {}) });
    }
  }

  /**
   * Checks added from the Freshé human test (Dec 2026): structure, alt text, disabled text, plain-text
   * buttons, more autofill, look-alike names, cart counts, mouse-only clicks and mouse-only carousels.
   * pageLevel: also judge the page as a whole (H1, section titles, product cards, carousels).
   */
  function extraChecks(root, pageLevel, all, out) {
    const main = document.querySelector('main') || document.body;
    if (pageLevel) {
      // P15: a main heading.
      const h1 = [...document.querySelectorAll('h1,[role="heading"][aria-level="1"]')].filter((h) => h.getClientRects().length && norm(h.textContent) && !h.closest('[aria-hidden="true"]'));
      if (!h1.length) out.push({ pattern: 'P15', element: null, detail: "This page has no main heading (H1), so screen reader users can't jump straight to its content." });
      // P15: big bold text that is clearly a section title but isn't marked as a heading.
      const base = parseFloat(getComputedStyle(document.body).fontSize) || 16;
      const seenT = new Set();
      const headingWords = new Set([...document.querySelectorAll(HEADING)].map((h) => words(h.textContent)));
      for (const el of main.querySelectorAll('p,span,div,strong,b,em')) {
        if (seenT.size >= 3) break;
        const t = norm([...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join(' '));
        if (t.length < 3 || t.length > 80 || !/[a-z]{3}/i.test(t) || /^[$€£\d]|\d[.,]\d\d\b|\bstars?\b|\breviews?\b/i.test(t)) continue;
        const st = getComputedStyle(el); const fs = parseFloat(st.fontSize);
        if (fs < Math.max(22, base * 1.35) || (parseInt(st.fontWeight, 10) < 500 && fs < 28)) continue;
        if (!visible(el) || el.closest(HEADING + ',a,button,label,legend,summary,nav,header,footer,[role="dialog"],[aria-hidden="true"],[class*="marquee" i],[class*="announcement" i],[class*="price" i]') || el.querySelector(HEADING)) continue;
        const tr = el.getBoundingClientRect();
        if (tr.width < 40 || tr.height < fs * 0.8) continue; // visually hidden helper text
        if (seenT.has(t) || headingWords.has(words(t))) continue; // a repeat of a real heading (sticky bars) is fine
        seenT.add(t);
        out.push({ pattern: 'P15', element: describe(el), detail: `"${t.slice(0, 60)}" looks like a section title but isn't marked as a heading, so screen reader users can't jump to it.` });
      }
      // P15: product cards whose only name is in a picture or a hidden label.
      const cards = new Set();
      for (const a of main.querySelectorAll('a[href*="/products/"]')) {
        if (!visible(a)) continue;
        const CARD = 'li,article,[class*="card" i],[class*="grid__item" i],[class*="product-item" i]';
        const paths = (box) => new Set([...box.querySelectorAll('a[href*="/products/"]')].map((x) => { try { return new URL(x.href).pathname; } catch { return x.href; } }));
        let card = a.closest(CARD);
        // Widen to the whole card: the largest box that still only links to this one product.
        for (let up = card && card.parentElement && card.parentElement.closest(CARD); up && paths(up).size === 1; up = up.parentElement && up.parentElement.closest(CARD)) card = up;
        if (!card || cards.has(card) || card.closest('nav,header,footer') || paths(card).size !== 1) continue;
        cards.add(card);
        const left = norm(card.innerText + ' ' + card.textContent).replace(/[$€£]\s?[\d.,]+|[\d.,]+/g, ' ')
          .replace(/\b(sold out|add to (cart|bag)|quick (add|view|shop)|choose options|select options|on sale|sale|new|from|regular|price|unit|per|each|save|off|view|add|reviews?|stars?|out of|rated|in stock|low stock|usd|eur|gbp)\b/gi, ' ')
          .replace(/[^a-z]+/gi, ' ').trim();
        if (!left) out.push({ pattern: 'P15', element: describe(card), detail: 'A product card shows no product name in text, so a screen reader user hears only a price or a picture.' });
      }
      // P07: a carousel with no buttons and nothing inside that Tab can reach.
      let carousels = 0;
      for (const c of document.querySelectorAll(CAROUSEL)) {
        if (carousels >= 3) break;
        if ((c.parentElement && c.parentElement.closest(CAROUSEL)) || c.closest('header,footer,nav') || !visible(c) || c.getBoundingClientRect().width < 300) continue;
        const slides = [...c.querySelectorAll('[class*="slide" i],li,[role="group"]')].filter((x) => !x.matches(CAROUSEL));
        if (slides.length < 2) continue;
        // Its own buttons: inside it, or right beside it (themes often put the arrows in a sibling).
        const cr = c.getBoundingClientRect();
        const beside = [...(c.parentElement ? c.parentElement.children : [])].filter((x) => x !== c && (() => { const r = x.getBoundingClientRect(); return r.bottom > cr.top - 60 && r.top < cr.bottom + 60; })());
        const buttons = [c, ...beside].flatMap((x) => [x, ...x.querySelectorAll('button,[role="button"],a[href^="#"],input[type="radio"]')]).filter((b) => b.matches('button,[role="button"],a[href^="#"],input[type="radio"]'))
          .some((b) => /prev|next|previous|slide|arrow|go to|page|left|right|dot|pause|play|show/i.test(name(b) + ' ' + b.className + ' ' + (b.getAttribute('aria-controls') || '')));
        const reach = c.querySelectorAll(FOCUSABLE).length > 0;
        const scroller = [c, ...c.querySelectorAll('*')].slice(0, 200).some((x) => { const st = getComputedStyle(x); return /(auto|scroll)/.test(st.overflowX) && x.scrollWidth > x.clientWidth + 4; });
        if (!buttons && !reach && !scroller) {
          carousels += 1;
          out.push({ pattern: 'P07', element: describe(c), detail: 'This carousel has no Previous or Next buttons and nothing in it can be reached with Tab, so it can only be turned with a mouse or a swipe.' });
        }
      }
    }

    // P14: empty alt on what looks like a title or logo image; alt text that only repeats the heading beside it.
    for (const img of root.querySelectorAll('img')) {
      if (!visible(img)) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 120 || r.height < 30 || img.closest('a,button')) continue;
      const alt = img.getAttribute('alt');
      if (alt === null) continue; // missing alt: the standard rules report it
      const file = (() => { try { return decodeURIComponent((img.currentSrc || img.src || '').split('?')[0].split('/').pop() || ''); } catch { return ''; } })();
      if (!alt.trim() && /(logo|title|heading|headline|wordmark|banner|lettering|typography)/i.test(file)) {
        out.push({ pattern: 'P14', element: describe(img), detail: `This image has empty alt text, but its file name (${file.slice(0, 60)}) suggests it shows a title or logo. If it has words in it, screen reader users miss them.` });
      }
      if (alt.trim().length >= 3) {
        const box = img.closest('section,article,li,figure,[class*="card" i]') || img.parentElement;
        if (box && [...box.querySelectorAll(HEADING)].some((h) => words(h.textContent) === words(alt))) {
          out.push({ pattern: 'P14', severity: 'low', element: describe(img), detail: 'Its alt text only repeats the heading next to it, so it says nothing about the picture.' });
        }
      }
    }

    // P11: text on disabled buttons ("Sold out") that is hard to read. WCAG exempts it; shoppers still need it.
    for (const el of root.querySelectorAll('button:disabled,input[type="submit"]:disabled,button[aria-disabled="true"],a[aria-disabled="true"]')) {
      if (!visible(el)) continue;
      const t = norm(el.innerText || el.value || '');
      if (!/[a-z]{2}/i.test(t)) continue;
      const st = getComputedStyle(el); const page = bgBehind(el);
      if (!page) continue;
      const own = solid(st.backgroundColor) ? st.backgroundColor : over(st.backgroundColor, page);
      const op = Number(st.opacity);
      const fgOn = over(st.color, own);
      const fg = op < 1 ? over(withAlpha(fgOn, op), page) : fgOn;
      const bg = op < 1 ? over(withAlpha(own, op), page) : own;
      const r = ratio(fg, bg);
      if (r !== null && r < 4.5) out.push({ pattern: 'P11', element: describe(el), detail: `"${t.slice(0, 40)}" on a disabled button is ${r.toFixed(2)}:1. WCAG exempts disabled controls, but shoppers still need to read it; aim for 4.5:1.` });
    }

    // P10 (best practice): a main action button with no border or fill, so it reads as plain text.
    for (const el of root.querySelectorAll('button,input[type="submit"],a[class*="button" i],a[class*="btn" i]')) {
      if (!visible(el) || el.disabled) continue;
      const t = norm(el.innerText || el.value || '');
      if (!/^(add to (cart|bag|basket)|buy( it)? now|check ?out|subscribe|sign up|place order)\b/i.test(t)) continue;
      const st = getComputedStyle(el); const page = bgBehind(el);
      if (/underline/.test(st.textDecorationLine || st.textDecoration)) continue; // a text link, and it looks like one
      if (!page) continue;
      const fill = lum(st.backgroundColor) && lum(st.backgroundColor).a > 0.05 ? (ratio(over(st.backgroundColor, page), page) || 1) : 1;
      const rings = ownRing(el).map((c) => ratio(over(c, page), page)).filter((x) => x !== null);
      if (fill < 1.2 && (rings.length ? Math.max(...rings) : 1) < 1.5) {
        out.push({ pattern: 'P10', severity: 'low', bestPractice: true, wcag: '', title: 'A button has no border or fill', element: describe(el), detail: `"${t.slice(0, 40)}" has no border or fill, so it reads as plain text rather than a button.` });
      }
    }

    // P18: name, phone and address fields, as well as email.
    for (const el of root.querySelectorAll('input:not([type]),input[type="text"],input[type="tel"]')) {
      if (!visible(el) || el.closest('[role="search"],form[action*="search"]')) continue;
      const label = el.labels && el.labels.length ? words([...el.labels].map((l) => l.innerText).join(' ')) : words(el.getAttribute('aria-label') || el.placeholder || '');
      const byName = words(String(el.name || el.id || '').replace(/[_\-[\]]+/g, ' '));
      const hit = el.type === 'tel' ? [null, 'tel'] : AUTOFILL.find(([re]) => re.test(label)) || (!label && AUTOFILL.find(([re]) => re.test(byName)));
      if (!hit) continue;
      const want = hit[1];
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
      const ok = ac.some((tok) => tok === want || (want === 'tel' && tok.startsWith('tel')) || (want === 'name' && /name$/.test(tok)) || (want === 'address-line1' && /^(street-address|address-line\d)$/.test(tok)));
      if (!ok) out.push({ pattern: 'P18', element: describe(el), detail: `It asks for "${(label || byName).slice(0, 40)}" but isn't marked for autofill (autocomplete="${want}").` });
    }

    formBoxChecks(root, out);

    // P08: two controls side by side with the same spoken name ("Page 2" on both the 2 and the › arrow).
    const groups = new Map();
    for (const el of all) {
      const g = el.closest('nav,[role="navigation"],[class*="paginat" i]');
      if (!g) continue;
      const n = words(name(el)); const shown = norm(el.innerText);
      if (!n || !/\d/.test(n) || ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) continue;
      if (!groups.has(g)) groups.set(g, new Map());
      const m = groups.get(g); const prev = m.get(n);
      if (!prev) { m.set(n, { el, shown }); continue; }
      if (prev.el !== el && prev.shown !== shown && !(el.getAttribute('href') && el.getAttribute('href') === prev.el.getAttribute('href') && /[a-z]{3}/i.test(shown + prev.shown))) {
        out.push({ pattern: 'P08', element: describe(el), detail: `Two controls side by side are both announced as "${name(el).slice(0, 40)}" (one shows "${prev.shown.slice(0, 20) || 'an icon'}", the other "${shown.slice(0, 20) || 'an icon'}"), so a screen reader user can't tell them apart.` });
      }
    }

    // P08: a cart icon that shows a count but doesn't say it.
    for (const el of root.querySelectorAll('a[href$="/cart"],a[href$="/cart/"],a[href*="/cart?"],a[href*="basket"],#cart-icon-bubble,button[aria-controls*="cart" i]')) {
      if (!visible(el)) continue;
      const shown = norm(el.innerText); const num = (shown.match(/\d+/) || [])[0];
      if (!num || /[a-z]{3}/i.test(shown)) continue;
      if (!name(el).includes(num)) out.push({ pattern: 'P08', element: describe(el), detail: `Shows ${num} on the cart icon but is announced as "${name(el).slice(0, 40) || 'nothing'}", without the number of items.` });
    }

    // P03: something the pointer says can be clicked, that Tab can never reach (a photo thumbnail made of a div).
    const FOC = FOCUSABLE + ',label,[role="button"],[role="link"],[role="tab"],[role="option"],[role="menuitem"],[role="radio"],[role="checkbox"],[role="switch"]';
    const pool = root === document ? main : root;
    const cand = pool.querySelectorAll('div,span,li,img,svg,p,td,i,figure');
    let clicks = 0;
    for (let i = 0; i < cand.length && i < 4000 && clicks < 8; i++) {
      const el = cand[i];
      const cur = getComputedStyle(el).cursor;
      if (cur !== 'pointer' && cur !== 'zoom-in') continue;
      if (el.parentElement && getComputedStyle(el.parentElement).cursor === cur) continue;
      if (el.closest(FOC) || el.querySelector(FOC) || el.closest('[aria-hidden="true"],[inert]')) continue;
      if (/overlay|backdrop|scrim|mask|close|bullet|dot|paginat|loading|spinner/i.test(String(el.className) + ' ' + el.id + ' ' + String(el.parentElement && el.parentElement.className))) continue;
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 16 || (r.width > innerWidth * 0.8 && r.height > innerHeight * 0.5)) continue;
      clicks += 1;
      out.push({ pattern: 'P03', element: describe(el), detail: cur === 'zoom-in' ? "This photo zooms when clicked, but Tab can't reach it, so keyboard users can't zoom." : "The pointer shows this can be clicked, but Tab can't reach it, so keyboard users can't use it." });
    }
  }

  /** The product page's own add-to-cart button, on any platform: known markup first, then a button that says so. */
  function findAddToCart() {
    const usable = (x) => visible(x) && !x.disabled && x.getAttribute('aria-disabled') !== 'true';
    const known = [...document.querySelectorAll([
      'form[action*="/cart/add"] button[type="submit"]', 'form[action*="/cart/add"] input[type="submit"]', 'button[name="add"]', // Shopify
      'button.single_add_to_cart_button', 'button[name="add-to-cart"]',                                                        // WooCommerce
      '[data-hook="add-to-cart"]', '.sqs-add-to-cart-button', '#form-action-addToCart', '[data-button-type="add-to-cart"]',     // Wix, Squarespace, BigCommerce
    ].join(','))].find(usable);
    if (known) return known;
    const scope = document.querySelector('main') || document.body;
    return [...scope.querySelectorAll('button, input[type="submit"], [role="button"], a[class*="button" i], a[class*="btn" i]')]
      .find((x) => usable(x) && /^add to (cart|bag|basket|trolley)\b/i.test((x.innerText || x.value || x.getAttribute('aria-label') || '').trim())
        && !x.closest('[class*="rebuy" i],[class*="recommend" i],[class*="upsell" i],[class*="related" i],[class*="card" i],[class*="quick" i],li')) || null;
  }

  W.__ar = {
    findAddToCart,
    describe, name, visible, seen, cssPath,
    active() {
      const a = document.activeElement; const d = describe(a); d.seen = d.body ? false : seen(a);
      d.inMotion = !d.body && (document.getAnimations ? document.getAnimations() : []).some((an) => an.playState === 'running' && an.effect && an.effect.target && an.effect.target.contains(a));
      return d;
    },
    focusables(root) { return [...(root || document).querySelectorAll(FOCUSABLE)].filter(visible); },
    /**
     * Tab order against screen position, inside one box or the page's main content. The order is worked out
     * the way the browser does (hand-set positions first, then page order). Two things are reported: a control
     * whose position was set by hand (tabindex above 0), and a step where Tab moves back to the left on the
     * same row or back up within the same column. Sticky and fixed bars are left out, as are moving carousels.
     */
    orderCheck(scopeSel) {
      const root = scopeSel ? document.querySelector(scopeSel) : (document.querySelector('main') || document.body);
      if (!root) return { jumps: [], positive: [] };
      const moving = (document.getAnimations ? document.getAnimations() : []).filter((an) => an.playState === 'running' && an.effect && an.effect.target).map((an) => an.effect.target);
      const pinned = (el) => { for (let n = el; n && n !== root && n !== document.documentElement; n = n.parentElement) { const pos = getComputedStyle(n).position; if (pos === 'fixed' || pos === 'sticky') return true; } return false; };
      const docW = Math.max(document.documentElement.scrollWidth, innerWidth);
      const all = [...root.querySelectorAll(FOCUSABLE)].filter((el) => visible(el) && el.tabIndex >= 0 && !el.closest('[inert],[aria-hidden="true"]'));
      // One stop per radio group, as Tab treats it.
      const radios = new Set();
      const stops = all.filter((el) => { if (el.type !== 'radio' || !el.name) return true; if (radios.has(el.name)) return false; radios.add(el.name); return true; });
      const positive = stops.filter((el) => el.tabIndex > 0);
      const seq = [...positive.slice().sort((x, y) => x.tabIndex - y.tabIndex), ...stops.filter((el) => el.tabIndex === 0)].map((el, i) => {
        const r = el.getBoundingClientRect();
        return { el, i, x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height,
          skip: r.width < 4 || r.height < 4 || r.right + scrollX < 0 || r.left + scrollX > docW || (!scopeSel && pinned(el)) || moving.some((t) => t.contains(el)) || !!el.closest('[class*="carousel" i],[class*="slider" i],[class*="slick" i],[class*="swiper" i],[class*="marquee" i]') };
      });
      const jumps = [];
      for (let k = 1; k < seq.length; k++) {
        const a = seq[k - 1]; const b = seq[k];
        if (a.skip || b.skip || a.el.tabIndex > 0 || b.el.tabIndex > 0) continue; // hand-set positions are reported on their own
        const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const rtl = getComputedStyle(b.el).direction === 'rtl';
        let dir = null;
        if (overlapY >= 0.5 * Math.min(a.h, b.h) && (rtl ? b.x >= a.x + a.w - 2 : b.x + b.w <= a.x + 2)) dir = 'side';
        else if (overlapX >= 0.5 * Math.min(a.w, b.w) && b.y + b.h <= a.y - 24) dir = 'up';
        if (dir) jumps.push({ from: describe(a.el), to: describe(b.el), dir });
      }
      return { jumps: jumps.slice(0, 12), total: jumps.length, positive: positive.slice(0, 5).map(describe), positiveTotal: positive.length };
    },
    /**
     * Choices a shopper makes before buying (size, flavour, one-time or subscribe): each group must be reachable
     * with Tab. Themes often hide the real radio button and style its label; hidden the wrong way
     * (display: none, visibility: hidden, tabindex -1) the label still works with a mouse and Tab skips it.
     */
    optionsCheck(scopeSel) {
      const root = scopeSel ? document.querySelector(scopeSel) : (document.querySelector('main') || document.body);
      if (!root) return [];
      const reachable = (inp) => {
        if (inp.disabled || inp.tabIndex < 0) return false;
        for (let n = inp; n && n !== document.documentElement; n = n.parentElement) { const st = getComputedStyle(n); if (st.display === 'none' || st.visibility === 'hidden') return false; }
        return true;
      };
      const labelOf = (inp) => (inp.id && root.querySelector('label[for="' + CSS.escape(inp.id) + '"]')) || inp.closest('label');
      const groups = new Map();
      for (const inp of root.querySelectorAll('input[type="radio"], input[type="checkbox"]')) {
        const label = labelOf(inp);
        if (!label || !visible(label) || inp.disabled) continue;
        const key = inp.type === 'radio' && inp.name ? 'r:' + inp.name : 'c:' + (inp.id || cssPath(inp));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ inp, label });
      }
      const out = [];
      for (const members of groups.values()) {
        if (members.some((m) => reachable(m.inp))) continue;
        // A styled replacement that takes focus itself (a button or role="radio" wrapping the label) is fine.
        if (members.some((m) => m.label.closest('button,[role="radio"],[role="checkbox"],[role="option"],[tabindex]:not([tabindex="-1"])') || m.label.querySelector('button,[tabindex]:not([tabindex="-1"])'))) continue;
        const box = members[0].inp.closest('fieldset,[role="radiogroup"],[role="group"]');
        const legend = box && (box.querySelector('legend') ? norm(box.querySelector('legend').innerText) : norm(box.getAttribute('aria-label') || ''));
        const names = members.map((m) => norm(m.label.innerText)).filter(Boolean).slice(0, 4);
        out.push({ legend: (legend || '').slice(0, 60), names, element: describe(members[0].label) });
      }
      return out.slice(0, 6);
    },
    isInside(sel) { const c = document.querySelector(sel); const a = document.activeElement; return !!(c && a && c.contains(a)); },
    isOpen(sel) {
      const c = document.querySelector(sel); if (!c) return false;
      if (c.tagName === 'DETAILS') return c.open;
      return visible(c) && !c.closest('[hidden],[inert]');
    },
    mark(el, key) { el.setAttribute('data-ar-walk', key); return '[data-ar-walk="' + key + '"]'; },
    /** Every visible dialog-like box that isn't part of the page's normal flow. */
    openDialogs() {
      return [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],dialog[open],cart-drawer,[class*="drawer" i],[class*="modal" i],[class*="popup" i],[class*="flyout" i]')]
        .filter((el) => visible(el) && el.getAttribute('aria-hidden') !== 'true' && (getComputedStyle(el).position === 'fixed' || el.matches('[aria-modal="true"],dialog[open]')))
        // Really on screen: something at its centre belongs to it (a closed review tab or an off-canvas drawer doesn't count).
        .filter((el) => { const r = el.getBoundingClientRect(); if (r.width < 40 || r.height < 40) return false; const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 2); const y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 2); const hit = document.elementFromPoint(x, y); return !!hit && el.contains(hit); })
        .filter((el, i, all) => !all.some((o) => o !== el && o.contains(el)))
        .map((el, i) => ({ selector: W.__ar.mark(el, 'dlg-' + Date.now() + '-' + i), path: cssPath(el), name: name(el).slice(0, 80), modal: el.matches('[aria-modal="true"]') || (el.tagName === 'DIALOG' && el.matches(':modal')) }));
    },
    /* --- live regions ---------------------------------------------------- */
    liveReset() { W.__arLive = { writes: 0, texts: [] }; },
    liveRead() { return W.__arLive || { writes: 0, texts: [] }; },
    /* --- static checks on whatever is on screen now ---------------------- */
    staticChecks(scopeSel, pageLevel = false) {
      const out = [];
      const root = (scopeSel && document.querySelector(scopeSel)) || document;
      const all = [...root.querySelectorAll('a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[tabindex]')].filter(visible);
      for (const el of all) {
        const aria = el.getAttribute('aria-label');
        // P08: a hidden label that leaves out the words on screen ("Send Form" on a "Send my code" button).
        const isControl = ['A', 'BUTTON', 'SUMMARY'].includes(el.tagName) || CONTROL_ROLES.has(el.getAttribute('role') || '');
        if (aria && isControl && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
          const shown = norm(el.innerText);
          // Not judged: picture links whose only text is a badge ("NEW"), and custom dropdowns that show their current value.
          const pictureLink = !!el.querySelector('img,picture,video');
          const showsValue = el.hasAttribute('aria-haspopup') || el.hasAttribute('aria-expanded') || el.getAttribute('role') === 'combobox';
          if (shown && shown.length <= 60 && /[a-z]{3}/i.test(shown) && !pictureLink && !showsValue && !carries(aria, shown)) {
            out.push({ pattern: 'P08', element: describe(el), detail: `Shows "${shown.slice(0, 60)}" but is announced as "${norm(aria).slice(0, 60)}".` });
          }
        }
        // P08: a form control named by a hidden label while different words label it on screen.
        if (aria && ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
          const vis = el.labels && el.labels.length ? norm([...el.labels].map((l) => l.innerText).join(' ')) : '';
          if (vis && !carries(aria, vis)) {
            out.push({ pattern: 'P08', element: describe(el), detail: `Labelled "${vis.slice(0, 60)}" on screen but announced as "${norm(aria).slice(0, 60)}".` });
          }
        }
        // P09: a link to another page announced as a button.
        if (el.tagName === 'A' && el.getAttribute('role') === 'button' && !el.hasAttribute('aria-haspopup') && !el.hasAttribute('aria-controls')) {
          const href = el.getAttribute('href') || '';
          if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) {
            out.push({ pattern: 'P09', element: describe(el), detail: `Goes to ${href.slice(0, 80)} but is announced as a button.` });
          }
        }
        // P12: something in the tab order that isn't a control.
        const ti = el.getAttribute('tabindex');
        const scrolls = el.scrollWidth > el.clientWidth + 4 || el.scrollHeight > el.clientHeight + 4;
        const arrowWidget = !!el.closest('[class*="carousel" i],[class*="slider" i],[class*="slideshow" i],[class*="flickity" i],[class*="swiper" i],[class*="slick" i],[class*="gallery" i],[class*="media" i]');
        const labelledRegion = arrowWidget || el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') || ['region', 'group', 'img', 'figure', 'tabpanel', 'article', 'application', 'listbox', 'grid'].includes(el.getAttribute('role') || '');
        if (ti !== null && Number(ti) >= 0 && !NATIVE.has(el.tagName) && !INTERACTIVE_ROLES.has(el.getAttribute('role') || '') && !el.isContentEditable && !scrolls && !labelledRegion) {
          out.push({ pattern: 'P12', element: describe(el), detail: 'It can be reached with Tab but is not a button, link or form field.' });
        }
        if (el.tagName === 'A' && el.getAttribute('aria-disabled') === 'true' && ti !== '-1') {
          out.push({ pattern: 'P12', element: describe(el), detail: 'A disabled link (such as "Sold out") is still a tab stop that does nothing.' });
        }
        // P09: looks disabled but isn't marked as disabled.
        if (el.tagName === 'BUTTON' && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
          && (el.classList.contains('disabled') || Number(getComputedStyle(el).opacity) < 0.5)) {
          out.push({ pattern: 'P09', element: describe(el), detail: "Looks disabled but isn't marked as disabled, so screen readers say it can be pressed." });
        }
      }
      // P18: email fields with no autofill purpose (checked on every email field in the page, shown or not).
      for (const el of root.querySelectorAll('input[type="email"], input[name*="email" i], input[id*="email" i]')) {
        if (el.type === 'hidden') continue;
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (!/\bemail\b/.test(ac)) out.push({ pattern: 'P18', element: describe(el), detail: ac ? `Its autocomplete is "${ac}", not "email".` : 'It has no autocomplete="email".' });
      }
      // P10: form boxes and icon-only buttons too faint against what's behind them.
      for (const el of root.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]),textarea,select')) {
        if (!visible(el)) continue;
        const fr = el.getBoundingClientRect();
        if (fr.width < 12 || fr.height < 12) continue; // visually hidden
        const s = getComputedStyle(el); const behind = bgBehind(el);
        if (!behind) continue; // on a photo or gradient: can't be measured reliably, so say nothing
        const own = ratio(s.backgroundColor, behind);
        const lumBg = lum(s.backgroundColor);
        const fill = lumBg && lumBg.a > 0.9 && own !== null && own >= 3;
        const borders = outlineColours(el).map((c) => ratio(over(c, behind), behind)).filter((r) => r !== null);
        const best = borders.length ? Math.max(...borders) : 1;
        // Under 1.05 there is no edge drawn at all (a borderless design), which 1.4.11 doesn't judge.
        if (!fill && best >= 1.05 && best < 3) out.push({ pattern: 'P10', element: describe(el), detail: `Its outline is ${best.toFixed(2)}:1 against the background; it needs 3:1.` });
      }
      for (const el of root.querySelectorAll('button, a[href], [role="button"]')) {
        if (!visible(el) || norm(el.innerText)) continue;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('[class*="disabled" i]') || /swatch|colou?r/i.test(String(el.className))) continue;
        const svg = el.querySelector('svg'); if (!svg) continue;
        const shape = svg.querySelector('path,line,polyline,circle,rect') || svg;
        const ss = getComputedStyle(shape); const es = getComputedStyle(el);
        const paint = [ss.stroke, ss.fill].map((c) => (c === 'currentcolor' || c === 'currentColor' ? es.color : c)).filter((c) => /rgb/.test(c) && lum(c) && lum(c).a > 0.5);
        if (!paint.length) continue;
        const bg = lum(es.backgroundColor) && lum(es.backgroundColor).a > 0.9 ? es.backgroundColor : bgBehind(el);
        if (!bg) continue;
        const best = Math.max(...paint.map((c) => ratio(over(c, bg), bg) || 21));
        if (best >= 1.05 && best < 3) out.push({ pattern: 'P10', element: describe(el), detail: `Its icon is ${best.toFixed(2)}:1 against the background; it needs 3:1.` });
      }
      try { extraChecks(root, pageLevel, all, out); } catch (e) { out.push({ pattern: 'NOTE', detail: String(e && e.message) }); }
      return out;
    },
    /* --- the cookie banner (P20) -------------------------------------------- */
    /** Mark the open cookie banner if it's pinned over the page, and say how much of the screen it takes. */
    pinnedBanner(sel) {
      for (const b of document.querySelectorAll(sel)) {
        const parts = [b, ...(b.shadowRoot ? b.shadowRoot.querySelectorAll('*') : b.querySelectorAll('*'))].slice(0, 80);
        const pinned = parts.find((n) => { if (!visible(n) || !/fixed|sticky/.test(getComputedStyle(n).position)) return false; const r = n.getBoundingClientRect(); return r.width > 80 && r.height > 30; });
        if (!pinned) continue;
        const r = pinned.getBoundingClientRect();
        const inView = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        if (inView < 2000) continue;
        const host = b.shadowRoot ? b : pinned;
        return { sel: W.__ar.mark(host, 'consent-banner'), share: inView / (innerWidth * innerHeight), element: describe(host) };
      }
      return null;
    },
    /** What has focus, and whether every part of it on screen is under the banner. */
    underBanner(sel) {
      const el = document.activeElement; const banner = document.querySelector(sel);
      if (!el || el === document.body || el === document.documentElement) return { body: true };
      if (!banner || !visible(banner) && !banner.shadowRoot) return { gone: true };
      if (banner.contains(el) || el === banner) return { inside: true };
      const r = el.getBoundingClientRect();
      const x0 = Math.max(r.left, 0); const x1 = Math.min(r.right, innerWidth); const y0 = Math.max(r.top, 0); const y1 = Math.min(r.bottom, innerHeight);
      let hidden = visible(el) && x1 - x0 > 2 && y1 - y0 > 2;
      for (const fx of [0.02, 0.5, 0.98]) for (const fy of [0.04, 0.5, 0.96]) {
        if (!hidden) break;
        const hit = document.elementFromPoint(Math.min(x0 + (x1 - x0) * fx, innerWidth - 1), Math.min(y0 + (y1 - y0) * fy, innerHeight - 1));
        hidden = !!hit && (hit === banner || banner.contains(hit));
      }
      return { hidden, element: describe(el) };
    },
    /* --- enlarged text (P23) ------------------------------------------------ */
    /** At 320px wide: how far the page scrolls sideways, what causes it, and words cut off at the edge. */
    reflow() {
      const wide = innerWidth; const doc = document.documentElement; const body = document.body;
      const clips = [doc, body].some((n) => /(hidden|clip)/.test(getComputedStyle(n).overflowX));
      const extra = Math.max(doc.scrollWidth, clips ? 0 : body.scrollWidth) - doc.clientWidth;
      const ALLOWED = 'table,pre,code,iframe,video,canvas,svg,map,[class*="map" i],[role="grid"],[role="toolbar"]'; // 1.4.10 allows these to need two directions
      const off = [];
      for (const el of body.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (r.right <= wide + 8 || r.left >= wide - 8 || r.width < 4 || r.height < 4 || !visible(el) || el.closest(ALLOWED + ',[aria-hidden="true"]')) continue;
        // Inside a carousel, a scrolling strip or anything else that clips or scrolls by itself: not the page's problem.
        let own = false;
        for (let n = el.parentElement; n && n !== body; n = n.parentElement) {
          const st = getComputedStyle(n);
          if (/(auto|scroll|hidden|clip)/.test(st.overflowX) && n.getBoundingClientRect().right <= wide + 8) { own = true; break; }
        }
        if (own || getComputedStyle(el).position === 'fixed') continue;
        off.push({ el, over: Math.round(r.right - wide) });
      }
      // The innermost things that stick out say most: drop anything whose child sticks out just as far.
      const deepest = off.filter((o) => !off.some((x) => x !== o && o.el.contains(x.el) && x.over >= o.over - 2)).sort((a, b) => b.over - a.over);
      const texts = clips ? deepest.filter((o) => {
        if (!norm(o.el.innerText)) return false;
        const range = document.createRange(); range.selectNodeContents(o.el);
        return [...range.getClientRects()].some((t) => t.left < wide && t.right > wide + 8 && t.width > 8);
      }) : [];
      return { extra: clips ? 0 : extra, culprit: deepest[0] ? describe(deepest[0].el) : null, cut: texts.slice(0, 3).map((o) => describe(o.el)), cutTotal: texts.length };
    },
    /* --- hover details (P07) ---------------------------------------------- */
    tipTriggers() {
      const scope = document.querySelector('main') || document.body;
      return [...scope.querySelectorAll('[class*="tooltip" i],[class*="popover" i],[data-tooltip],[aria-describedby],[class*="tippy" i]')]
        .filter((el) => visible(el) && el.getAttribute('role') !== 'tooltip' && el.getBoundingClientRect().width < 500 && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName))
        .slice(0, 6).map((el, i) => W.__ar.mark(el, 'tip-' + i));
    },
    visibleTips() {
      W.__arTipN = W.__arTipN || 0;
      return [...document.querySelectorAll(TIP)].filter(visible).map((el) => {
        let k = el.getAttribute('data-ar-tip');
        if (!k) { k = 't' + (W.__arTipN++); el.setAttribute('data-ar-tip', k); }
        return k;
      });
    },
    /** Focus what a keyboard user would land on for this trigger: itself, a control inside it, or the control around it. */
    focusTarget(sel) {
      const el = document.querySelector(sel); if (!el) return null;
      const f = el.matches(FOCUSABLE) ? el : (el.querySelector(FOCUSABLE) || el.closest(FOCUSABLE));
      if (!f || !visible(f)) return null;
      f.focus();
      return document.activeElement === f ? W.__ar.mark(f, 'tipfocus-' + Date.now()) : null;
    },
    /** Regions that keep moving on their own (with reduced motion on), and whether a pause button is in view. */
    movement() {
      const moving = new Set();
      for (const a of document.getAnimations ? document.getAnimations() : []) {
        const t = a.effect && a.effect.target; const timing = a.effect && a.effect.getComputedTiming && a.effect.getComputedTiming();
        if (!t || a.playState !== 'running' || !timing) continue;
        if (timing.iterations === Infinity || timing.duration >= 5000) {
          const box = t.closest('section,[class*="marquee"],[class*="slider"],[class*="carousel"],[class*="logo"]') || t.parentElement || t;
          if (visible(box) && box.getBoundingClientRect().width > 150) moving.add(box);
        }
      }
      return [...moving].map((box) => {
        let scope = box; for (let k = 0; k < 3 && scope.parentElement && scope.parentElement !== document.body; k++) scope = scope.parentElement;
        const controls = [...scope.querySelectorAll('button,[role="button"]')].filter((b) => /pause|stop|play/i.test(name(b)));
        return { element: describe(box), pauseFound: controls.length > 0, pauseSeen: controls.some((b) => { b.scrollIntoView({ block: 'nearest' }); return seen(b); }) };
      });
    },
  };

  // Count every write to a live region, so a change that's announced 30 times shows up too.
  const watch = () => {
    W.__arLive = W.__arLive || { writes: 0, texts: [] };
    new MutationObserver((muts) => {
      for (const m of muts) {
        const host = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        const region = host && host.closest && host.closest(LIVE);
        if (!region) continue;
        const t = norm(region.textContent);
        if (t) { W.__arLive.writes += 1; if (W.__arLive.texts.length < 20) W.__arLive.texts.push(t.slice(0, 120)); }
      }
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  if (document.documentElement) watch(); else document.addEventListener('DOMContentLoaded', watch);
}

/* ========================================================== the runner === */

/**
 * The walk-through's browser. On a server, the shared one (CHROMIUM_PATH). On a laptop, the real Google Chrome
 * if it's installed, then Playwright's full Chromium, then the shared browser.
 *
 * Why real Chrome first: some heavy Shopify product pages (Freshé, Dec 2026) crash Playwright's own Chromium
 * builds right after Add to cart, with nothing of ours switched on, while real Chrome opens the cart drawer
 * normally. `npm run walk:crash` shows this for any product page.
 */
let ownBrowser = null;
/** Which browser the last walk used, for the result ("Google Chrome" or "Chromium"). */
let browserName = 'Chromium';
let chromeMissing = false;
/**
 * Real Google Chrome when it is installed, on a laptop and on the server alike: Playwright's own Chromium
 * builds crash on at least one client store the moment an item is added to the cart, and Chrome does not.
 * Without Chrome it is the scanner's Chromium (CHROMIUM_PATH) or Playwright's.
 */
async function walkBrowser() {
  if (ownBrowser?.isConnected()) return ownBrowser;
  // playwright-core is what the server has; a laptop may have the full playwright package instead.
  const { chromium } = await import('playwright-core').catch(() => import('playwright'));
  const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--mute-audio'];
  for (const channel of chromeMissing ? [] : ['chrome']) {
    try {
      ownBrowser = await chromium.launch({ channel, args });
      browserName = 'Google Chrome';
      log.info('walk: using Google Chrome');
      return ownBrowser;
    } catch (err) {
      chromeMissing = true; // don't try again on every walk
      log.info('walk: Google Chrome is not installed, using Chromium', { err: err.message.split('\n')[0].slice(0, 120) });
    }
  }
  browserName = 'Chromium';
  if (config.scanner.executablePath) return getBrowser();
  try { ownBrowser = await chromium.launch({ channel: 'chromium', args }); return ownBrowser; } catch (err) { log.debug('walk: chromium channel not available', { err: err.message.split('\n')[0] }); }
  return getBrowser();
}
export async function closeWalkBrowser() {
  const b = ownBrowser; ownBrowser = null;
  if (b) await b.close().catch(() => {});
}

let active = 0;
const waiting = [];
async function acquire() {
  if (active < config.scanner.concurrency) { active += 1; return; }
  await new Promise((r) => waiting.push(r));
  active += 1;
}
function release() { active -= 1; const next = waiting.shift(); if (next) next(); }

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** A request that puts something in a cart, whatever the platform calls it. Only POSTs are judged against this. */
const CART_CALL = /\/cart\b|add[-_]to[-_]cart|basket|\/bag\b|shopping-cart|\/carts?\/|cart[-_]?items?/i;
const isCartCall = (req) => req.method() !== 'GET' && (CART_CALL.test(req.url()) || CART_CALL.test(req.postData() || '') || (req.isNavigationRequest() && req.resourceType() === 'document'));
const HEADER = 'header, #shopify-section-header, [class*="site-header" i], [role="banner"]';
/**
 * Whose code a finding sits in, judged from the element's address and markup. It decides what happens next:
 * the theme is ours to fix, an app's own widget is fixed in the app's settings or reported to its maker, and
 * the platform's parts (Shopify's captcha badge, Shop Pay) can only be recorded as a known limit.
 */
const OWNERS = [
  ['platform', 'Shopify', /shop-hcaptcha|shopify-payment-button|shop-pay|shopify-pay|shop-login|ShopifyChat|shopify-chat|shopify-pc__|preview-bar|shopify-accelerated|web-pixel/i],
  ['app', 'Judge.me reviews', /\bjdgm[-_]|judgeme/i],
  ['app', 'Seal Subscriptions', /sealsubs|\bsls-/i],
  ['app', 'Bold Subscriptions', /\bbsub-|bold-subscriptions|\bBOLD\.Bsub/],
  ['app', 'Recharge subscriptions', /\brc[-_](widget|container|template)|recharge/i],
  ['app', 'Klaviyo', /klaviyo|\bkl-private|needsclick/i],
  ['app', 'Yotpo reviews', /yotpo/i], ['app', 'Loox reviews', /\bloox/i], ['app', 'Stamped reviews', /stamped(-|io)/i], ['app', 'Okendo reviews', /okendo|\boke-/i],
  ['app', 'Rebuy', /\brebuy/i], ['app', 'Privy', /\bprivy/i], ['app', 'Justuno', /justuno/i], ['app', 'Attentive', /attentive/i], ['app', 'Postscript', /postscript|\bps-(popup|widget)/i],
  ['app', 'Gorgias chat', /gorgias/i], ['app', 'Tidio chat', /tidio/i], ['app', 'Zendesk', /zendesk|\bzE[-_]|web-widget/i], ['app', 'Intercom', /intercom/i],
  ['app', 'Afterpay', /afterpay/i], ['app', 'Klarna', /klarna/i], ['app', 'Affirm', /\baffirm/i],
  ['app', 'an accessibility overlay', /accessibe|acsb-|userway|\buwy\b|equalweb|audioeye/i],
];
export function ownerOf(element) {
  if (!element || element.body) return { kind: 'theme', name: '' };
  const where = `${element.selector || ''} ${(element.html || '').slice(0, 300)}`;
  for (const [kind, name, re] of OWNERS) if (re.test(where)) return { kind, name };
  return { kind: 'theme', name: '' };
}
/** A carousel's duplicate slides: the same control again, not another problem. */
const CLONE = /slick-cloned|swiper-slide-duplicate|flickity.*is-clone|owl-item\.cloned|\.cloned?\b|splide__slide--clone/i;

/** How to call a control in a sentence when it has no name. */
const called = (d) => (d.name ? `"${d.name.slice(0, 80)}"` : 'a control with no name');

class Walk {
  constructor(deadline) {
    this.deadline = deadline;
    this.findings = [];
    this.steps = [];
    this.axeStates = [];
    this.axeSeen = new Set();
    this.seenFindings = new Set();
  }

  left() { return this.deadline - Date.now(); }

  add(pattern, step, detail, element = null, extra = {}) {
    const key = `${pattern}|${element?.selector || element?.name || ''}|${detail}`;
    if (this.seenFindings.has(key)) return;
    this.seenFindings.add(key);
    // The same problem on many elements (12 "Sold out" buttons) is one finding with a count.
    const same = this.findings.find((f) => f.pattern === pattern && f.step === step && f.detail === detail);
    if (same) { if (element && CLONE.test(element.selector || '')) return; same.count += 1; if (element && same.alsoOn.length < 10) same.alsoOn.push(element.selector); return; }
    const p = PATTERNS[pattern];
    this.findings.push({ pattern, wcag: extra.wcag ?? p.wcag, severity: extra.severity ?? p.severity, bestPractice: extra.bestPractice ?? !!p.bestPractice, title: extra.title ?? p.title, step, detail, element, owner: ownerOf(element), count: 1, alsoOn: [] });
  }

  async step(label, fn) {
    if (this.left() < 4000) { this.steps.push({ label, status: 'skipped', note: 'Ran out of time.' }); return; }
    const started = Date.now();
    try {
      const note = await fn();
      this.steps.push({ label, status: note?.skipped ? 'skipped' : note?.partial ? 'note' : 'done', note: note?.note || '', ms: Date.now() - started });
    } catch (err) {
      log.debug('walk step failed', { label, err: err.message });
      this.steps.push({ label, status: 'skipped', note: `Couldn't finish this step (${err.message.split('\n')[0].slice(0, 120)}).`, ms: Date.now() - started });
    }
  }

  async newPage(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(15000, Math.max(3000, this.left())));
    return page;
  }

  async goto(page, url, { keepConsent = false } = {}) {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(config.scanner.navigationTimeoutMs, Math.max(3000, this.left())) });
    if (!res) throw new ScanError('no_response', 'That site did not respond.');
    if (!config.security.allowPrivateTargets) {
      const peer = await res.serverAddr().catch(() => null);
      if (peer?.ipAddress && ipBlockReason(peer.ipAddress)) throw new BlockedTargetError('That address cannot be checked.', 'private_address');
    }
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, Math.max(500, this.left() - 2000)) }).catch(() => {});
    const wall = botWallReason({ headers: res.headers(), ...(await page.evaluate(() => ({ title: document.title || '', marker: false })).catch(() => ({}))) });
    if (wall) throw new ScanError('bot_wall', 'The store is behind a bot check, so the walk-through could not shop it.', { status: 422 });
    if (res.status() >= 400) throw new ScanError('http_error', `That page returned HTTP ${res.status()}.`);
    if (!keepConsent) await this.dismissConsent(page);
    return res;
  }

  /**
   * Close the cookie banner the way a visitor would (declining where we can), so it isn't blamed for
   * covering everything behind it. The banner itself is judged separately, left open (bannerCheck).
   */
  async dismissConsent(page) {
    const done = await page.evaluate((sel) => {
      const boxes = [...document.querySelectorAll(sel)]
        .filter((b) => window.__ar.visible(b));
      for (const box of boxes) {
        const inside = box.shadowRoot || box;
        const buttons = [...inside.querySelectorAll('button,a,[role="button"]')].filter((b) => window.__ar.visible(b));
        const pick = buttons.find((b) => /decline|reject|deny|only (necessary|essential)|necessary only/i.test(window.__ar.name(b)))
          || buttons.find((b) => /^(accept|accept all|agree|i agree|got it|ok|okay|allow)$/i.test(window.__ar.name(b)));
        if (pick) { pick.click(); return window.__ar.name(pick); }
      }
      return null;
    }, CONSENT).catch(() => null);
    if (done) {
      await wait(500);
      if (!this.consentNoted) { this.consentNoted = true; this.steps.push({ label: 'Cookie banner', status: 'note', note: `Pressed "${done}" on the cookie banner, as a visitor would, so it isn't counted as covering the page.` }); }
    }
  }

  /** axe in the current state; reports only rules this walk hasn't already reported. */
  async axe(page, state, scope = null) {
    const result = await page.evaluate(async ({ tags, scope }) => {
      /* global axe */
      if (typeof axe === 'undefined') return null;
      const r = await axe.run(scope ? { include: [scope] } : document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] });
      return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, tags: v.tags, nodes: v.nodes.slice(0, 3).map((n) => ({ target: n.target.join(' '), html: (n.html || '').slice(0, 300) })), count: v.nodes.length }));
    }, { tags: AXE_TAGS, scope }).catch(() => null);
    if (!result) return;
    const fresh = [];
    for (const v of result) {
      const nodes = v.nodes.filter((n) => !this.axeSeen.has(`${v.id}|${n.target}`));
      v.nodes.forEach((n) => this.axeSeen.add(`${v.id}|${n.target}`));
      if (!nodes.length) continue;
      fresh.push(v.id);
      const wcag = (v.tags.find((t) => /^wcag\d{3,4}$/.test(t)) || '').replace(/^wcag(\d)(\d)(\d+)$/, '$1.$2.$3');
      this.add('AXE', state, `${v.help} (axe rule ${v.id}).`, { body: false, name: '', selector: nodes[0].target, html: nodes[0].html }, { wcag, severity: v.impact === 'critical' || v.impact === 'serious' ? 'high' : 'medium', title: `${v.help}` });
    }
    this.axeStates.push({ state, newRules: fresh });
  }

  /** pageLevel: also judge the page as a whole (main heading, section titles, product cards, carousels). */
  async static(page, step, scope = null, pageLevel = false) {
    const found = await page.evaluate(({ sc, pl }) => window.__ar.staticChecks(sc, pl), { sc: scope, pl: pageLevel }).catch(() => []);
    for (const f of found) {
      if (f.pattern === 'NOTE') { log.debug('walk: a page check failed', { step, err: f.detail }); continue; }
      this.add(f.pattern, step, f.detail, f.element, { severity: f.severity, bestPractice: f.bestPractice, title: f.title, wcag: f.wcag });
    }
  }

  /** A marked element's real address and markup, so a finding shows where it is and whose code it is in. */
  async whereIs(page, sel) {
    return (await page.evaluate((x) => { const e = document.querySelector(x); return e ? { selector: window.__ar.cssPath(e), html: e.outerHTML.slice(0, 300) } : null; }, sel).catch(() => null)) || { selector: sel, html: '' };
  }

  /**
   * P20: leave the cookie banner open, the way a shopper who ignores it does, and Tab through the page.
   * Only a control that is completely covered counts (WCAG 2.4.11, Level AA, asks no more than that).
   */
  async bannerCheck(page, url, size) {
    await this.goto(page, url, { keepConsent: true });
    await wait(1800); // banners usually slide in after the page
    // A newsletter pop-up would hold Tab inside itself. It has its own test, so just close it.
    const others = await page.evaluate((sel) => window.__ar.openDialogs().map((d) => d.selector).filter((d) => { const e = document.querySelector(d); return e && !e.closest(sel) && !e.querySelector(sel); }), CONSENT).catch(() => []);
    for (const d of others) await this.closeAny(page, d);
    const banner = await page.evaluate((sel) => window.__ar.pinnedBanner(sel), CONSENT);
    if (!banner) return 'none';
    if (banner.share > 0.6) return 'modal'; // it takes over the screen: a pop-up to answer, not a bar to shop around
    await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); });
    const hidden = []; let stops = 0; const until = Date.now() + 14_000;
    for (let i = 0; i < 90 && this.left() > 6000 && Date.now() < until; i++) {
      await this.press(page, 'Tab', 40);
      let a = await page.evaluate((sel) => window.__ar.underBanner(sel), banner.sel).catch(() => ({ gone: true }));
      if (a.gone) break;
      if (a.body) { if (i > 2) break; continue; }
      if (a.inside) continue;
      stops += 1;
      // Smooth scrolling may still be on its way: look again before counting it.
      if (a.hidden) { await wait(500); a = await page.evaluate((sel) => window.__ar.underBanner(sel), banner.sel).catch(() => ({})); }
      if (a.hidden) hidden.push(a.element);
    }
    if (hidden.length) {
      this.add('P20', `Cookie banner left open (${size})`, `Until someone answers it, the cookie banner completely covers ${hidden.length === 1 ? 'a control' : `${hidden.length} controls`} that Tab lands on at ${size} size, such as ${hidden.slice(0, 3).map(called).join(', ')}. A sighted keyboard user can't see where they are.`, banner.element);
    }
    return { stops, hidden: hidden.length };
  }

  /** P23: the page at 320px wide, which is what a shopper who enlarges the page four times sees. */
  async reflowCheck(page, url, step) {
    await this.goto(page, url);
    await wait(900);
    const r = await page.evaluate(() => window.__ar.reflow());
    if (r.extra > 8) this.add('P23', step, `Enlarged to 400% (the same as a screen 320 pixels wide), the page scrolls sideways by ${r.extra} pixels, so every line has to be chased across the screen.${r.culprit ? ` ${called(r.culprit)} sticks out furthest.` : ''}`, r.culprit);
    else if (r.cutTotal) this.add('P23', step, `Enlarged to 400% (the same as a screen 320 pixels wide), words are cut off at the edge of the screen and can't be scrolled to: ${r.cut.map(called).join(', ')}.`, r.cut[0], { title: 'Words are cut off when text is enlarged' });
  }

  /** P19: does Tab follow what's on screen? `where` finishes the sentence ("on the home page", "in the quick view"). */
  async order(page, step, scope = null, where = 'on this page') {
    const r = await page.evaluate((sc) => window.__ar.orderCheck(sc), scope).catch(() => null);
    if (!r) return;
    if (r.positiveTotal) {
      this.add('P19', step, `${r.positiveTotal === 1 ? `${called(r.positive[0])} has` : `${r.positiveTotal} controls ${where} (${r.positive.slice(0, 3).map(called).join(', ')}) have`} a tab position set by hand (tabindex above 0), so Tab goes there first instead of following the page.`, r.positive[0]);
    }
    if (r.total) {
      const eg = r.jumps.slice(0, 3).map((j) => `from ${called(j.from)} ${j.dir === 'up' ? 'back up' : 'backwards along the row'} to ${called(j.to)}`).join('; ');
      this.add('P19', step, `Tab doesn't follow what's on screen ${where}: it goes ${eg}${r.total > 3 ? `, and ${r.total - 3} more like it` : ''}. A sighted keyboard user can't tell where focus will go next.`, r.jumps[0].to, { severity: r.total >= 3 ? 'medium' : 'low' });
    }
  }

  /** P03: buying choices (size, flavour, subscribe) that a mouse can pick and Tab skips. */
  async options(page, step, scope = null) {
    const groups = await page.evaluate((sc) => window.__ar.optionsCheck(sc), scope).catch(() => []);
    for (const g of groups) {
      const what = g.legend ? `The "${g.legend}" choices` : g.names.length > 1 ? `The choices ${g.names.map((n) => `"${n.slice(0, 30)}"`).join(', ')}` : `The "${(g.names[0] || 'unnamed').slice(0, 40)}" choice`;
      this.add('P03', step, `${what} can be picked with a mouse, but Tab skips ${g.names.length > 1 || g.legend ? 'them' : 'it'}: the real form control behind the label is hidden from the keyboard.`, g.element, { severity: 'high' });
    }
  }

  /** P04 (best practice): something announced while the page loaded, before the shopper did anything. */
  async liveOnLoad(page, step) {
    const l = await page.evaluate(() => window.__ar.liveRead()).catch(() => null);
    if (l && l.writes > 0) {
      this.add('P04', step, `A status message was announced while the page loaded, before the shopper did anything ("${(l.texts[0] || '').slice(0, 80)}").`, null, { severity: 'low', bestPractice: true, title: 'Something is announced as the page loads' });
    }
  }

  /** P07: extra details that show on mouse hover. Can the keyboard reach them, and does Escape close them? */
  async hoverChecks(page, step) {
    const triggers = await page.evaluate(() => window.__ar.tipTriggers()).catch(() => []);
    const done = new Set(); let found = 0;
    for (const t of triggers) {
      if (this.left() < 20000) break;
      const before = await page.evaluate(() => window.__ar.visibleTips()).catch(() => []);
      const hovered = await page.hover(t, { timeout: 2500 }).then(() => true).catch(() => false);
      if (!hovered) continue;
      await wait(500);
      const after = await page.evaluate(() => window.__ar.visibleTips()).catch(() => []);
      const fresh = after.filter((k) => !before.includes(k) && !done.has(k));
      await page.mouse.move(1, 1); await wait(400);
      if (!fresh.length) continue;
      fresh.forEach((k) => done.add(k)); found += 1;
      const tip = `[data-ar-tip="${fresh[0]}"]`;
      const trig = await page.evaluate((s) => window.__ar.describe(document.querySelector(s)), t).catch(() => null);
      const label = (trig?.name || 'this').slice(0, 50);
      const focused = await page.evaluate((s) => window.__ar.focusTarget(s), t).catch(() => null);
      if (!focused) { this.add('P07', step, `Extra details appear when the mouse is over "${label}", but the keyboard can't reach them.`, trig); continue; }
      await wait(500);
      const shown = await page.evaluate((s) => { const el = document.querySelector(s); return !!el && window.__ar.visible(el); }, tip).catch(() => false);
      if (!shown) { this.add('P07', step, `Extra details appear when the mouse is over "${label}", but not when it's reached with the keyboard.`, trig); continue; }
      await this.press(page, 'Escape', 400);
      const still = await page.evaluate((s) => { const el = document.querySelector(s); return !!el && window.__ar.visible(el); }, tip).catch(() => false);
      if (still) this.add('P07', step, `The extra details for "${label}" don't close with Escape.`, trig, { wcag: '1.4.13' });
      await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur()).catch(() => {});
    }
    return found;
  }

  /** P09, P04: a review star filter. Does it say it's switched on, and is the new list announced? */
  async filterChecks(page, step) {
    const f = await page.evaluate(() => {
      const re = /^\s*[1-5]\s*(stars?|★)|\b[1-5]\s*stars?\b/i;
      const c = [...document.querySelectorAll('button,[role="button"],a[href="#"],[tabindex="0"]')].find((x) => window.__ar.visible(x)
        && x.closest('[class*="review" i],[class*="histogram" i],[id*="review" i]') && !x.closest('[class*="review-card" i]') && re.test(window.__ar.name(x)));
      if (!c) return null;
      const area = c.closest('[class*="review" i],[id*="review" i]') || document.body;
      return { f: window.__ar.mark(c, 'filter'), area: window.__ar.mark(area, 'filter-area') };
    }).catch(() => null);
    if (!f) return false;
    const read = () => page.evaluate(({ s, b }) => {
      const el = document.querySelector(s); const box = document.querySelector(b);
      return {
        len: box ? box.innerText.length : 0, cls: el ? String(el.className) : '', name: el ? window.__ar.name(el) : '',
        state: !!el && ['aria-pressed', 'aria-selected', 'aria-current', 'aria-checked', 'aria-expanded'].some((a) => el.hasAttribute(a)),
        live: window.__ar.liveRead().writes,
      };
    }, { s: f.f, b: f.area });
    const before = await read();
    await page.evaluate(() => window.__ar.liveReset());
    await page.focus(f.f).catch(() => {});
    await this.press(page, 'Enter', 1800);
    const after = await read().catch(() => null);
    if (!after) return true;
    const el = { body: false, name: before.name, ...(await this.whereIs(page, f.f)) };
    if (after.len !== before.len || after.cls !== before.cls) {
      if (!after.state) this.add('P09', step, `The "${before.name.slice(0, 40)}" filter changes which reviews show but doesn't tell a screen reader it's switched on.`, el);
      if (!after.live) this.add('P04', step, `After filtering by "${before.name.slice(0, 40)}", nothing tells a screen reader user how many reviews now show.`, el);
    }
    await page.focus(f.f).catch(() => {});
    await this.press(page, 'Enter', 1200); // switch it off again
    return true;
  }

  /** P04: choosing a subscription option shouldn't repeat the price announcement over and over. */
  async subscriptionCheck(page, step) {
    const r = await page.evaluate(() => {
      const labelOf = (i) => `${i.labels && i.labels[0] ? i.labels[0].innerText : ''} ${i.closest('label') ? i.closest('label').innerText : ''}`;
      const sub = [...document.querySelectorAll('input[type="radio"]')].find((i) => /subscri/i.test(labelOf(i)));
      if (!sub) return null;
      const other = sub.name ? [...document.querySelectorAll('input[type="radio"]')].find((x) => x !== sub && x.name === sub.name) : null;
      return { sub: window.__ar.mark(sub, 'sub'), one: other ? window.__ar.mark(other, 'one-time') : null };
    }).catch(() => null);
    if (!r) return false;
    await page.evaluate(() => window.__ar.liveReset());
    await page.focus(r.sub).catch(() => {});
    await this.press(page, 'Space', 2000);
    const live = await page.evaluate(() => window.__ar.liveRead()).catch(() => ({ writes: 0 }));
    if (live.writes > 6) this.add('P04', step, `Choosing the subscription option writes the status message ${live.writes} times, so a screen reader repeats itself.`, null, { severity: 'low', bestPractice: true });
    if (r.one) { await page.focus(r.one).catch(() => {}); await this.press(page, 'Space', 800); }
    return true;
  }

  /** P16: a dropdown that reloads, scrolls or steals focus as soon as an arrow key moves through it. */
  async dropdownChecks(page, step, pageUrl) {
    const sels = await page.evaluate(() => [...document.querySelectorAll('main select, [class*="review" i] select')]
      .filter((s) => window.__ar.visible(s) && !s.disabled && s.options.length > 1 && !s.closest('form[action*="/cart/add"],product-form,variant-selects,variant-radios,[class*="variant" i],[class*="quantity" i]'))
      .slice(0, 3).map((s, i) => window.__ar.mark(s, 'dd-' + i))).catch(() => []);
    for (const s of sels) {
      if (this.left() < 15000) break;
      await page.focus(s).catch(() => {});
      const before = await page.evaluate((sel) => { window.__arStay = 1; const el = document.querySelector(sel); return { y: scrollY, v: el.value, name: window.__ar.name(el) }; }, s).catch(() => null);
      if (!before) continue;
      await this.press(page, 'ArrowDown', 1500);
      await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      const after = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return { stayed: window.__arStay === 1, y: scrollY, v: el ? el.value : null, focused: !!el && document.activeElement === el };
      }, s).catch(() => ({ stayed: false }));
      const el = { body: false, name: before.name, ...(await this.whereIs(page, s)) };
      const label = (before.name || 'unnamed').slice(0, 40);
      if (!after.stayed) {
        this.add('P16', step, `Pressing an arrow key in the "${label}" dropdown loads a new page straight away, before the shopper has chosen.`, el);
        await this.goto(page, pageUrl).catch(() => {}); await wait(800);
        break; // the page is fresh: its other dropdowns would have new marks
      }
      if (after.v === before.v) continue; // the arrow key opened the list instead: nothing to judge
      if (!after.focused) this.add('P16', step, `Pressing an arrow key in the "${label}" dropdown moves keyboard focus away before the shopper has chosen.`, el);
      else if (Math.abs(after.y - before.y) > 150) this.add('P16', step, `Pressing an arrow key in the "${label}" dropdown scrolls the page, so it jumps out of view before the shopper has chosen.`, el);
      if (after.focused) await this.press(page, 'ArrowUp', 1000);
    }
    return sels.length;
  }

  /** P17: a suggested item in the cart that can't be added should say so. */
  async upsellCheck(page, sel) {
    const step = 'Cart drawer: suggested item';
    const name = await page.evaluate((s) => { window.__arTextBefore = document.body.innerText; return window.__ar.name(document.querySelector(s)); }, sel).catch(() => '');
    await page.evaluate(() => window.__ar.liveReset()).catch(() => {});
    const resp = page.waitForResponse((r) => isCartCall(r.request()), { timeout: 5000 }).catch(() => null);
    await page.focus(sel).catch(() => {});
    await this.press(page, 'Enter', 200);
    const r = await resp;
    await wait(1200);
    if (!r || r.status() < 400) return;
    const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 80);
    const after = await page.evaluate(() => {
      const before = new Set(String(window.__arTextBefore || '').split('\n').map((x) => x.trim()));
      const fresh = document.body.innerText.split('\n').map((x) => x.trim()).filter((x) => x && !before.has(x)).join(' ');
      return { live: window.__ar.liveRead().writes, msg: /sold out|unavailable|not available|out of stock|couldn'?t|can'?t be added|cannot|error|try again|only \d+ left/i.test(fresh) };
    }).catch(() => ({ live: 1, msg: true }));
    if (!after.live && !after.msg) {
      this.add('P17', step, `Pressing "${name.slice(0, 40)}" in the cart's suggestions fails (the store answered ${r.status()}${body ? `: ${body}` : ''}), and nothing on screen or for a screen reader says so.`, { body: false, name, selector: sel, html: '' });
    }
  }

  async press(page, key, settle = 120) { await page.keyboard.press(key); await wait(settle); }

  /**
   * Bring keyboard focus to a control the way a shopper would: Tab until it's reached. A control
   * Tab can't reach is itself a finding (P03-style) and is focused directly so the walk can go on.
   */
  async tabTo(page, selector, step, max = 150) {
    await page.evaluate(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.scrollTo(0, 0); });
    for (let i = 0; i < max; i++) {
      await this.press(page, 'Tab', 40);
      if (await page.evaluate((s) => { const t = document.querySelector(s); return !!t && (document.activeElement === t || t.contains(document.activeElement)); }, selector)) return true;
    }
    await page.focus(selector).catch(() => {});
    this.steps.push({ label: `${step}: reached by Tab`, status: 'note', note: `It's more than ${max} Tab presses down the page, so we focused it directly to carry on.` });
    return false;
  }

  /** Dismiss pop-ups the store opened on its own (newsletter, cookie banners), testing each first. */
  async handleSurprises(page, step, known = []) {
    const dialogs = await page.evaluate(() => window.__ar.openDialogs()).catch(() => []);
    this.testedSurprises = this.testedSurprises || new Set();
    for (const d of dialogs) {
      if (known.includes(d.selector)) continue;
      const label = `${step}: pop-up that opened on its own`;
      const first = !this.testedSurprises.has(d.path);
      this.testedSurprises.add(d.path);
      if (first) {
        await this.axe(page, `${label} (open)`, d.selector);
        await this.static(page, label, d.selector);
        // Only a pop-up that blocks the page (marked modal) must take focus; a slide-in that leaves the page usable needn't.
        if (d.modal) await this.testOpenDialog(page, { name: d.name ? `the "${d.name.slice(0, 40)}" pop-up` : 'a pop-up', container: d.selector, display: d.path, opener: null, modal: true, step: label });
      }
      if (await page.evaluate((s) => window.__ar.isOpen(s), d.selector).catch(() => false)) {
        await this.closeAny(page, d.selector);
      }
    }
  }

  async closeAny(page, container) {
    await this.press(page, 'Escape', 300);
    if (!(await page.evaluate((s) => window.__ar.isOpen(s), container).catch(() => false))) return;
    const closed = await page.evaluate((s) => {
      const c = document.querySelector(s); if (!c) return true;
      const b = [...c.querySelectorAll('button,a,[role="button"]')].find((x) => /close|no thank|dismiss|×|^x$/i.test(window.__ar.name(x)));
      if (b) { b.click(); return true; }
      return false;
    }, container).catch(() => false);
    await wait(300);
    if (!closed) await page.evaluate((s) => { const c = document.querySelector(s); if (c) { c.style.display = 'none'; c.removeAttribute('open'); } }, container).catch(() => {});
  }

  /**
   * The P01 test for something that is open now: is focus inside, does Tab stay inside, does
   * Escape close it, does focus go back to what opened it.
   */
  async testOpenDialog(page, { name, container, display, opener, step, modal, during = null, closeAfter = true }) {
    const el = { body: false, name, selector: display || container, html: '' };
    if (modal === undefined) {
      modal = await page.evaluate((s) => { const c = document.querySelector(s); return !!c && (c.matches('[aria-modal="true"],[role="dialog"],dialog') || getComputedStyle(c).position === 'fixed'); }, container);
    }
    const inside = await page.evaluate((s) => window.__ar.isInside(s), container);
    const onOpener = opener ? await page.evaluate((s) => { const o = document.querySelector(s); return !!o && document.activeElement === o; }, opener) : false;
    // A menu button may keep focus while its list opens below it; a pop-up that covers the page may not.
    if (!inside && (modal || !onOpener)) {
      const where = await page.evaluate(() => window.__ar.active());
      this.add('P01', step, `When ${name} opens, keyboard focus stays behind it${where.body ? '' : ` on ${called(where)}`}, so a keyboard user can't reach it without tabbing through the page.`, el);
    }
    const tabLoop = async (label) => {
      const count = Math.min(25, (await page.evaluate((s) => window.__ar.focusables(document.querySelector(s)).length, container)) + 3);
      let leaked = null;
      for (let i = 0; i < count && !leaked; i++) {
        await this.press(page, 'Tab', 60);
        const state = await page.evaluate(({ c, o }) => {
          const box = document.querySelector(c); const a = document.activeElement;
          const open = window.__ar.isOpen(c);
          // A cookie banner that is still open may take focus too: that's the banner's business, not this box's.
          const consent = !!a && !!a.closest && !!a.closest('[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[class*="cmp" i],[id*="onetrust" i],csm-cookie-consent');
          const ok = !!box && (box.contains(a) || (o && document.querySelector(o) === a) || consent);
          return { open, ok, where: window.__ar.active() };
        }, { c: container, o: opener });
        if (!state.open) break;
        if (!state.ok) {
          await wait(400);
          const again = await page.evaluate(({ c, o }) => { const box = document.querySelector(c); const a = document.activeElement; return !!box && (box.contains(a) || (o && document.querySelector(o) === a)); }, { c: container, o: opener });
          if (!again) leaked = state.where;
        }
      }
      if (leaked) {
        this.add('P01', step, leaked.body ? `While ${label} is open, Tab moves out of it to the page behind.` : `While ${label} is open, Tab moves out of it to ${called(leaked)} on the page behind.`, el);
      }
      return leaked;
    };
    // Start from inside, as a shopper would once they'd found it, so a leak is the trap's fault.
    if (!inside) await page.evaluate((s) => { const f = window.__ar.focusables(document.querySelector(s)); if (f[0]) f[0].focus(); }, container);
    let leaked = await tabLoop(name);
    if (during && (await page.evaluate((s) => window.__ar.isOpen(s), container))) {
      const label = await during();
      if (label && (await page.evaluate((s) => window.__ar.isOpen(s), container))) {
        await page.evaluate((s) => { const f = window.__ar.focusables(document.querySelector(s)); if (f[0]) f[0].focus(); }, container);
        leaked = (await tabLoop(label)) || leaked;
      }
    }
    // Escape closes it, and focus goes back to the control that opened it.
    if (!(await page.evaluate((s) => window.__ar.isOpen(s), container))) return;
    await this.press(page, 'Escape', 400);
    const stillOpen = await page.evaluate((s) => window.__ar.isOpen(s), container);
    if (stillOpen) {
      this.add('P01', step, `Pressing Escape doesn't close ${name}${leaked ? ' once focus has left it' : ''}.`, el);
      if (closeAfter) await this.closeAny(page, container);
    } else if (opener) {
      const back = await page.evaluate((s) => { const o = document.querySelector(s); return !!o && (document.activeElement === o || o.contains(document.activeElement)); }, opener);
      if (!back) {
        const where = await page.evaluate(() => window.__ar.active());
        this.add('P02', step, `After ${name} closes, keyboard focus doesn't go back to the control that opened it${where.body ? ' (it drops to the top of the page)' : ` (it lands on ${called(where)})`}.`, { body: false, name, selector: opener, html: '' });
      }
    }
  }

  /** Open something with the keyboard and run the P01 test on it. Returns the container selector. */
  async openAndTest(page, { name, opener, find, step, axeState, during = null, waitMs = 1500 }) {
    const before = await page.evaluate(() => window.__ar.openDialogs().map((d) => d.selector));
    await this.tabTo(page, opener, step);
    this.lastPressedOn = await page.evaluate(() => window.__ar.active()).catch(() => null);
    await this.press(page, 'Enter', 300);
    // Some things open only after a round trip to the store (add to cart): keep looking for a while.
    let container = null;
    const until = Date.now() + Math.min(waitMs, Math.max(1000, this.left() - 5000));
    while (!container && Date.now() < until) {
      container = find ? await page.evaluate(find).catch(() => null) : null;
      if (!container) {
        const now = await page.evaluate(() => window.__ar.openDialogs()).catch(() => []);
        container = (now.find((d) => !before.includes(d.selector)) || {}).selector || null;
      }
      if (container && !(await page.evaluate((s) => window.__ar.isOpen(s), container).catch(() => false))) container = null;
      if (!container) await wait(300);
    }
    if (!container) return null;
    await wait(400); // let an opening animation finish before judging focus
    if (axeState) { await this.axe(page, axeState, container); await this.static(page, axeState, container); }
    const display = await page.evaluate((s) => window.__ar.cssPath(document.querySelector(s)), container).catch(() => container);
    await this.testOpenDialog(page, { name, container, display, opener, step, during: during ? () => during(container) : null });
    return container;
  }

  /** Press a control and check focus and announcements afterwards (P02, P04). */
  async pressAndCheck(page, { selector, step, what, expectAnnounce = true, settle = 2000 }) {
    await page.evaluate(() => { window.__ar.liveReset(); window.__arSamePage = true; });
    await page.focus(selector);
    await this.press(page, 'Enter', settle);
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    const after = await page.evaluate(() => ({ active: window.__ar.active(), live: window.__ar.liveRead(), same: window.__arSamePage === true })).catch(() => null);
    // The store reloaded the whole page to make the change (no script): starting again at the top is how a
    // reload works, and the new page's own content says what happened. Nothing to judge here.
    if (!after || !after.same) return { reloaded: true };
    if (after.active.body) {
      this.add('P02', step, `After ${what}, keyboard focus drops to the top of the page, so the shopper loses their place.`, null);
    }
    if (expectAnnounce && after.live.writes === 0) {
      this.add('P04', step, `Nothing tells a screen reader user what happened after ${what}.`, null);
    }
    if (after.live.writes > 6) {
      this.add('P04', step, `After ${what}, the status message is written ${after.live.writes} times, so a screen reader repeats itself.`, null, { severity: 'low' });
    }
    return after;
  }
}

/**
 * @param {string} rawUrl the store's home page
 * @param {{ level?: 'free', budgetMs?: number, product?: string }} options  product: a product page on the same
 *   store to shop (for example "/products/accessibility-test-product"), instead of picking one
 */
/**
 * Is the page asking the visitor to prove they're human? Only a check someone can see counts: Shopify
 * carries an invisible hCaptcha on most pages, which asks nothing of the shopper.
 */
async function humanCheck(page) {
  const address = new URL(page.url()).pathname;
  if (/\/(checkpoint|challenge)\b/i.test(address)) return true;
  return page.evaluate(() => {
    if (/just a moment|verify(ing)? you|are you (a )?human|access denied|captcha/i.test(document.title)) return true;
    const frames = [...document.querySelectorAll('iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"],iframe[src*="challenges.cloudflare.com"],iframe[title*="captcha" i],iframe[title*="challenge" i]')];
    if (frames.some((f) => { const r = f.getBoundingClientRect(); return r.width > 120 && r.height > 60 && r.bottom > 0 && r.top < innerHeight && window.__ar.visible(f) && getComputedStyle(f).visibility !== 'hidden'; })) return true;
    const main = document.querySelector('main') || document.body;
    return !main.querySelector('input:not([type="hidden"])') && /verify (that )?you('| a)re (a )?human|prove you('| a)re human|complete the (captcha|security check)/i.test(main.innerText || '');
  }).catch(() => false);
}

/**
 * The checkout level: add one item, open the cart, reach "Check out" with Tab, then tab through
 * checkout. A new browser context, so it has its own cart. Nothing is typed or submitted.
 */
async function walkCheckout({ walk, makeContext, origin, productUrl, result }) {
  const context = await makeContext(DESKTOP, { checkout: true });
  const page = await walk.newPage(context);
  const stop = (note) => { result.note = note; return { skipped: true, note }; };

  await walk.goto(page, productUrl); await wait(1000);
  await walk.handleSurprises(page, 'Product page');
  const button = await page.evaluate(() => { const x = window.__ar.findAddToCart(); return x ? window.__ar.mark(x, 'checkout-add') : null; }).catch(() => null);
  if (!button) return stop('No add-to-cart button was found, so checkout was not tried.');
  const added = page.waitForResponse((r) => isCartCall(r.request()), { timeout: 10_000 }).catch(() => null);
  await page.focus(button);
  await walk.press(page, 'Enter', 800);
  await added;
  await wait(1200);

  try {
    await walk.goto(page, new URL('/cart', origin).href);
    await wait(800);
    await walk.handleSurprises(page, 'Checkout: cart page');
    const go = await page.evaluate(() => {
      const main = document.querySelector('main') || document;
      const all = [...main.querySelectorAll('[name="checkout"],[name="goto_pp"],a[href*="/checkout"],button,input[type="submit"]')];
      const x = all.find((e) => window.__ar.visible(e) && (e.getAttribute('name') === 'checkout' || /^\s*(proceed to |secure )?check ?out\b/i.test(window.__ar.name(e))));
      return x ? window.__ar.mark(x, 'checkout-go') : null;
    }).catch(() => null);
    if (!go) return stop('No "Check out" button was found on the cart page (the item may not have been added).');

    await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); });
    let reached = false;
    for (let i = 0; i < 120 && walk.left() > 20_000 && !reached; i++) {
      await walk.press(page, 'Tab', 30);
      reached = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), go).catch(() => false);
    }
    if (!reached) {
      walk.add('P03', 'Checkout: cart page', 'Tab never reaches the "Check out" button on the cart page, so a keyboard shopper can\'t get to checkout from there.', { body: false, name: 'Check out', ...(await walk.whereIs(page, go)) }, { severity: 'high' });
      return stop('Tab never reached the "Check out" button on the cart page.');
    }

    const moved = page.waitForURL(/\/(checkouts?|checkpoint|challenge)\b/i, { timeout: 20_000, waitUntil: 'domcontentloaded' }).then(() => true).catch(() => false);
    await walk.press(page, 'Enter', 500);
    if (!(await moved)) return stop('Pressing Enter on "Check out" did not open checkout.');
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await wait(2500);
    const blocked = 'Checkout showed a "prove you\'re human" check, so the walk-through stopped there. It did not try to answer it or get around it. A person needs to do this step, or the store owner needs to set up a permitted way in.';
    if (await humanCheck(page)) { result.humanCheck = true; return stop(blocked); }
    if (!/\/checkouts?\b/i.test(new URL(page.url()).pathname)) return stop(`Pressing "Check out" led somewhere else (${new URL(page.url()).pathname}).`);
    result.reached = true;

    await walk.axe(page, 'Checkout');
    await walk.static(page, 'Checkout');
    await walk.order(page, 'Checkout', null, 'in checkout');

    // Mark every control a shopper needs, then see which of them Tab gets to.
    const wanted = await page.evaluate(() => [...document.querySelectorAll('input:not([type="hidden"]),select,textarea,button')]
      .filter((e) => window.__ar.visible(e) && !e.disabled && !e.closest('[aria-hidden="true"],[inert]') && e.tabIndex !== undefined && !(e.type === 'radio' && !e.checked))
      .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 8 && r.height > 8; })
      .slice(0, 60)
      .map((e, i) => { e.setAttribute('data-ar-need', String(i)); return { i, name: window.__ar.name(e), selector: window.__ar.cssPath(e), html: e.outerHTML.slice(0, 300) }; }));
    await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); });
    const got = new Set(); const names = []; const hidden = []; let first = null; let finished = false;
    for (let i = 0; i < 150 && walk.left() > 8000; i++) {
      await walk.press(page, 'Tab', 40);
      const a = await page.evaluate(() => ({ ...window.__ar.active(), need: document.activeElement?.getAttribute('data-ar-need') ?? null })).catch(() => null);
      if (!a) break;
      if (a.body) { if (i > 2) { finished = true; break; } continue; }
      if (first === null) first = a.selector; else if (a.selector === first && i > 3) { finished = true; break; }
      if (a.need !== null) got.add(Number(a.need));
      if (a.name && names[names.length - 1] !== a.name) names.push(a.name.slice(0, 80));
      if (!a.seen && !a.inMotion && !/skip/i.test(a.name)) hidden.push(a);
    }
    result.stops = names;
    if (await humanCheck(page)) { result.humanCheck = true; return stop(blocked); }
    for (const a of hidden.slice(0, 4)) walk.add('P05', 'Checkout', `Tab lands on ${called(a)} in checkout, but a keyboard user can't see it.`, a);
    // Only say something can't be reached if Tab got all the way round.
    if (finished) {
      for (const n of wanted.filter((w) => !got.has(w.i)).slice(0, 6)) walk.add('P03', 'Checkout', `Tab never reaches ${called(n)} in checkout.`, { body: false, name: n.name, selector: n.selector, html: n.html }, { severity: 'high' });
    }
    result.note = `Reached checkout by keyboard and tabbed through it${finished ? '' : ' (not all the way: it ran out of time or steps)'}. Nothing was typed or submitted.`;
    return { note: result.note, partial: !finished };
  } finally {
    // Leave no item behind in this visit's cart.
    await page.evaluate(async () => { try { await fetch('/cart/clear.js', { method: 'POST' }); } catch { /* ignore */ } }).catch(() => {});
  }
}

export async function runWalkthrough(rawUrl, { level = 'free', budgetMs = level === 'checkout' ? 270_000 : 180_000, product = null, permission = '' } = {}) {
  if (!['free', 'checkout'].includes(level)) throw new ScanError('bad_level', 'The walk-through level is "free" or "checkout".');
  const permittedBy = String(permission || '').trim().slice(0, 200);
  if (level === 'checkout' && !permittedBy) throw new ScanError('permission_required', 'The checkout walk-through needs the store\'s permission. Say who gave it and when.');
  const started = Date.now();
  const walk = new Walk(started + budgetMs);
  const { url } = await validateScanTarget(rawUrl);
  const origin = url.origin;

  await acquire();
  const contexts = [];
  try {
    const browser = await walkBrowser();
    const makeContext = async (viewport, { checkout = false, ...extra } = {}) => {
      const ident = { 'X-Accessrank-Scanner': `walk ${WALK_VERSION}; +https://accessrank.ai/bot` };
      const ctx = await browser.newContext({
        userAgent: config.scanner.userAgent,
        // In checkout the header goes to the store only (below): other hosts' scripts refuse to load with it.
        ...(checkout ? {} : { extraHTTPHeaders: ident }),
        viewport, serviceWorkers: 'block', locale: 'en-US', reducedMotion: 'reduce', ...extra,
      });
      // axe in the main page only. Loading it into every Shop Pay or app frame as well is heavy enough to crash the tab.
      await ctx.addInitScript({ content: `if (window.top === window) {\n${AXE_SOURCE}\n}` });
      await ctx.addInitScript(installHelpers);
      await ctx.route('**/*', (route) => {
        const req = route.request();
        // Media is allowed (unlike the quick check): aborting a video inside an opening drawer can crash the tab.
        if (['websocket', 'eventsource'].includes(req.resourceType())) return route.abort();
        if (!isAllowedHopSync(req.url())) return route.abort();
        if (checkout) return new URL(req.url()).origin === origin ? route.continue({ headers: { ...req.headers(), ...ident } }) : route.continue();
        // Checkout's own code is not needed: the walk never goes there, and stores that preload it the moment an
        // item is added have crashed the test browser's tab right as the cart drawer opens.
        if (/\/cdn\/shopifycloud\/checkout-web\//i.test(req.url())) return route.abort();
        // Free level: never reach checkout.
        if (/\/checkouts?\b|\/checkout\b/i.test(new URL(req.url()).pathname) && req.isNavigationRequest()) return route.abort();
        return route.continue();
      });
      contexts.push(ctx);
      return ctx;
    };

    /* --- desktop: home page ------------------------------------------- */
    const desk = await makeContext(DESKTOP);
    const home = await walk.newPage(desk);
    await walk.goto(home, url.href);
    // What the store runs on, so results can be compared across themes and apps.
    const site = await home.evaluate(() => {
      const S = window.Shopify || null;
      const srcs = [...document.scripts].map((x) => x.src).concat([...document.querySelectorAll('link[href]')].map((x) => x.href)).join(' ');
      const APPS = { 'Judge.me': /judge\.me|jdgm/i, Yotpo: /yotpo/i, Okendo: /okendo/i, 'Stamped': /stamped\.io/i, 'Loox': /loox\.io/i, 'Klaviyo': /klaviyo/i,
        'Seal Subscriptions': /sealsubscriptions/i, 'Recharge': /rechargecdn|rechargepayments/i, 'Skio': /skio/i, 'Rebuy': /rebuyengine/i, 'Gorgias': /gorgias/i,
        'accessiBe': /acsbapp|accessibe/i, 'UserWay': /userway/i, 'AudioEye': /audioeye/i, 'EqualWeb': /equalweb/i };
      return {
        platform: S ? 'Shopify'
          : document.querySelector('body.woocommerce, body.woocommerce-page, link[href*="/plugins/woocommerce/"], script[src*="/plugins/woocommerce/"]') ? 'WooCommerce (WordPress)'
          : /wixstatic\.com|parastorage\.com/.test(srcs) || document.querySelector('meta[name="generator"][content*="Wix" i]') ? 'Wix'
          : window.Static && window.Static.SQUARESPACE_CONTEXT ? 'Squarespace'
          : /bigcommerce/.test(srcs) ? 'BigCommerce'
          : document.documentElement.hasAttribute('data-wf-site') ? 'Webflow'
          : /\/wp-content\/|\/wp-includes\//.test(srcs) ? 'WordPress' : 'unknown',
        theme: S && S.theme ? (S.theme.schema_name || S.theme.name || '') : '',
        themeVersion: S && S.theme ? (S.theme.schema_version || '') : '',
        apps: Object.keys(APPS).filter((k) => APPS[k].test(srcs)),
      };
    }).catch(() => ({ platform: 'unknown', theme: '', apps: [] }));

    await walk.step('Home page: tab through the page', async () => {
      await wait(1500); // pop-ups that open on their own usually do so in the first seconds
      await walk.liveOnLoad(home, 'Home page');
      await walk.handleSurprises(home, 'Home page');
      await walk.axe(home, 'Home page');
      await walk.static(home, 'Home page', null, true);
      await walk.order(home, 'Home page', null, 'on the home page');
      await home.evaluate(() => window.scrollTo(0, 0));
      const hidden = [];
      for (let i = 0; i < 120 && walk.left() > 8000; i++) {
        await walk.press(home, 'Tab', 30);
        const a = await home.evaluate(() => window.__ar.active());
        if (a.body && i > 2) break;
        if (!a.body && !a.seen && !a.inMotion && !/skip/i.test(a.name) && !/cookie|consent|cmp-|onetrust/i.test(a.selector)) hidden.push(a);
        if (i % 20 === 19) await walk.handleSurprises(home, 'Home page');
      }
      // Stores that scroll smoothly are still on their way when we first look: look again once settled.
      const confirmed = [];
      for (const a of hidden.slice(0, 12)) {
        const still = await home.evaluate(async (sel) => {
          const el = document.querySelector(sel); if (!el) return false;
          el.focus(); await new Promise((r) => setTimeout(r, 900));
          window.__arCover = null;
          if (window.__ar.seen(el)) return false;
          const cover = window.__arCover;
          // Hidden only if no part of it shows: check near its top, middle and bottom.
          const r = el.getBoundingClientRect();
          // What's on top must actually paint something: an invisible click-catcher doesn't hide anything.
          const paints = (hit) => {
            if (!hit) return false;
            if (/^(IMG|SVG|VIDEO|CANVAS|PICTURE|IFRAME)$/i.test(hit.tagName) || (hit.innerText || '').trim()) return true;
            for (let n = hit; n && n !== document.body; n = n.parentElement) {
              const st = getComputedStyle(n);
              if (Number(st.opacity) === 0) return false;
              const m = st.backgroundColor.match(/rgba?\(([^)]+)\)/); const al = m ? Number(m[1].split(/[ ,/]+/).filter(Boolean)[3] ?? 1) : 0;
              if (al > 0.05 || st.backgroundImage !== 'none') return true;
            }
            return false;
          };
          if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) {
            const cx = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 2); const cy = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 2);
            const top = document.elementFromPoint(cx, cy);
            if (top && (!paints(top) || top.closest('[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[class*="cmp" i],csm-cookie-consent'))) return false;
          }
          if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) {
            const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 2);
            for (const y of [r.top + 2, r.top + r.height / 2, r.bottom - 2]) {
              if (y < 0 || y >= innerHeight) continue;
              const hit = document.elementFromPoint(x, y);
              if (hit && (hit === el || el.contains(hit) || hit.contains(el))) return false; // partly visible: passes 2.4.11 (minimum)
            }
          }
          return { cover };
        }, a.selector).catch(() => false);
        if (still) confirmed.push({ ...a, cover: still.cover });
      }
      for (const a of confirmed.slice(0, 6)) {
        const by = a.cover && !a.cover.body ? ` It's completely hidden behind ${a.cover.name ? `"${a.cover.name.slice(0, 50)}"` : a.cover.selector} (often a sticky header or announcement bar; WCAG 2.4.11).` : " It's off screen.";
        walk.add('P05', 'Home page', `Tab lands on ${called(a)}, but a keyboard user can't see it.${by}`, a);
      }
    });

    await walk.step('Home page: moving content', async () => {
      await home.evaluate(() => window.scrollTo(0, 0));
      const moving = await home.evaluate(() => window.__ar.movement());
      for (const m of moving) {
        if (m.pauseSeen) continue;
        walk.add('P06', 'Home page', m.pauseFound
          ? 'This keeps moving even with "reduce motion" turned on, and its pause button is off screen.'
          : 'This keeps moving even with "reduce motion" turned on, and there is no pause button.', m.element);
      }
    });

    /* --- phone: the menu ---------------------------------------------- */
    await walk.step('Phone: open and close the menu', async () => {
      const phone = await makeContext(PHONE, { isMobile: true, hasTouch: true });
      const p = await walk.newPage(phone);
      await walk.goto(p, url.href);
      await wait(1500);
      await walk.handleSurprises(p, 'Phone menu');
      const opener = await p.evaluate(() => {
        const cands = [...document.querySelectorAll('header button, header summary, header [role="button"], header a[aria-controls], [aria-controls], [data-drawer-id], summary, nav button, [class*="header" i] button, button[aria-label*="menu" i], button[aria-label*="navigation" i], button[class*="hamburger" i], button[class*="menu" i]')]
          .filter((el) => window.__ar.visible(el) && /menu|navigation|nav\b|hamburger/i.test(window.__ar.name(el) + ' ' + (el.getAttribute('aria-controls') || '') + ' ' + (el.getAttribute('data-drawer-id') || '') + ' ' + el.className));
        // A real toggle says so (aria-expanded or a target); prefer it over any other "menu" button.
        cands.sort((a, b) => (b.hasAttribute('aria-expanded') || b.hasAttribute('aria-controls')) - (a.hasAttribute('aria-expanded') || a.hasAttribute('aria-controls')));
        return cands[0] ? window.__ar.mark(cands[0], 'menu-opener') : null;
      });
      if (!opener) return { skipped: true, note: 'No menu button found at phone size.' };
      const find = () => {
        const o = document.querySelector('[data-ar-walk="menu-opener"]');
        for (const id of [o.getAttribute('aria-controls'), o.getAttribute('data-drawer-id')].filter(Boolean)) {
          const t = document.getElementById(id);
          if (t && t.getAttribute('aria-hidden') !== 'true' && window.__ar.visible(t)) return window.__ar.mark(t, 'menu');
        }
        const det = o.closest('details');
        if (o.tagName === 'SUMMARY' && det && det.open) return window.__ar.mark(det, 'menu');
        return null;
      };
      const box = await walk.openAndTest(p, { name: 'the menu', opener, find, step: 'Phone menu', axeState: 'Phone menu (open)' });
      if (!box) return { skipped: true, note: "The menu button didn't open a menu we could find." };
      return {};
    });

    /* --- product page --------------------------------------------------- */
    let productUrl = null; let variantId = null; let soldOut = false;
    await walk.step('Find a product to shop', async () => {
      const shopifyFound = await home.evaluate(async (wanted) => {
        if (wanted) {
          const path = new URL(wanted, location.origin);
          if (path.origin !== location.origin) return null;
          try {
            const r = await fetch(path.pathname.replace(/\/$/, '') + '.js', { credentials: 'omit' });
            if (r.ok) { const p = await r.json(); const v = (p.variants || []).find((x) => x.available); return { url: path.pathname, variant: v ? v.id : null, soldOut: !v }; }
          } catch { /* not Shopify: just visit it */ }
          return { url: path.pathname + path.search, variant: null };
        }
        try {
          // A store that has been asked a lot in a short time answers "too many requests" for a moment: ask again.
          let r = await fetch('/products.json?limit=60', { credentials: 'omit' });
          for (let i = 0; i < 2 && (r.status === 429 || r.status === 430 || r.status >= 500); i++) { await new Promise((res) => setTimeout(res, 2500 * (i + 1))); r = await fetch('/products.json?limit=60', { credentials: 'omit' }); }
          if (!r.ok) return { failed: `the store's product list answered ${r.status}` };
          if (r.ok) {
            const { products = [] } = await r.json();
            const inStock = products.filter((x) => (x.variants || []).some((v) => v.available));
            const p = inStock.sort((a, b) => ((b.images || []).length > 1) - ((a.images || []).length > 1))[0];
            if (p) return { url: '/products/' + p.handle, variant: p.variants.find((v) => v.available).id };
            if (products.length) return { url: '/products/' + products[0].handle, variant: null, soldOut: true };
          }
        } catch { /* not a Shopify store */ }
        return null;
      }, product);
      let found = shopifyFound && !shopifyFound.failed ? shopifyFound : null;
      const listFailed = shopifyFound && shopifyFound.failed ? shopifyFound.failed : '';
      if (!found) {
        // Not a Shopify store: the store's own product list (WooCommerce), its sitemap, or product links on the home page.
        const candidates = [];
        const listed = await listSite(url.origin).catch(() => null);
        if (listed && listed.platform !== 'page') for (const p of listed.products.slice(0, 6)) candidates.push(p.url);
        const links = await home.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href)
          .filter((h) => h.startsWith(location.origin) && /\/(products?|product-page|shop|store|item|p)\/[^/?#]+\/?$/i.test(new URL(h).pathname))).catch(() => []);
        for (const l of links) if (!candidates.includes(l) && candidates.length < 10) candidates.push(l);
        // On Shopify each product says whether it is in stock without loading its page: pick the first that is.
        if (site.platform === 'Shopify' && candidates.length) {
          found = await home.evaluate(async (list) => {
            for (const c of list) {
              try {
                const path = new URL(c).pathname.replace(/\/$/, '');
                const r = await fetch(path + '.js', { credentials: 'omit' });
                if (!r.ok) continue;
                const p = await r.json(); const v = (p.variants || []).find((x) => x.available);
                if (v) return { url: path, variant: v.id };
              } catch { /* try the next one */ }
            }
            return null;
          }, candidates.slice(0, 20)).catch(() => null);
        }
        // Take the first one that can actually be bought (a button to press); else the first, for the product page checks.
        const probe = candidates.length ? await walk.newPage(desk) : null;
        for (const c of found ? [] : candidates.slice(0, 4)) {
          if (walk.left() < 60000) break;
          try {
            await walk.goto(probe, c);
            await wait(800);
            if (await probe.evaluate(() => !!window.__ar.findAddToCart())) { found = { url: c, variant: null }; break; }
          } catch { /* try the next one */ }
        }
        if (probe) await probe.close().catch(() => {});
        if (!found && candidates.length) found = { url: candidates[0], variant: null, soldOut: true, noButton: true };
      }
      if (!found) return { skipped: true, note: "No product page found. If this site isn't a store, that's expected: the product and cart steps are skipped." };
      if (found.noButton) { productUrl = new URL(found.url, origin).href; soldOut = true; return { note: "Found product pages, but none of the first few had an add-to-cart button that could be pressed (sold out, or options have to be chosen first), so the cart steps will be skipped." + (listFailed ? ` Products were looked for one by one because ${listFailed}.` : '') + (/ 4(29|30)$/.test(listFailed) ? ' That answer means the store is limiting how often we ask, usually after several runs close together. This run is incomplete: wait an hour or more and run it again.' : '') }; }
      productUrl = new URL(found.url, origin).href; variantId = found.variant; soldOut = !!found.soldOut;
      return { note: soldOut ? 'Every product is sold out, so the cart steps will be skipped.' : listFailed ? `Found a product another way, because ${listFailed}.` : '' };
    });

    const prod = productUrl ? await walk.newPage(desk) : null;
    if (prod) {
      await walk.step('Product page: photo gallery', async () => {
        await walk.goto(prod, productUrl);
        await wait(1000);
        await walk.liveOnLoad(prod, 'Product page');
        await walk.handleSurprises(prod, 'Product page');
        await walk.axe(prod, 'Product page');
        await walk.static(prod, 'Product page', null, true);
        await walk.order(prod, 'Product page', null, 'on the product page');
        await walk.options(prod, 'Product page');
        const opener = await prod.evaluate(() => {
          const c = [...document.querySelectorAll('modal-opener button, [aria-haspopup="dialog"], button, a[href^="#"], [data-fancybox], [data-pswp], [data-zoom], [data-action*="zoom" i], [class*="product" i] a[href*="/cdn/shop/"]')]
            .find((el) => (window.__ar.visible(el) || (el.matches('modal-opener button, button.product__media-toggle') && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && window.__ar.visible(el.parentElement)))
              && !el.closest('header,footer,nav') && (el.matches('[data-fancybox],[data-pswp],[data-zoom],[data-action*="zoom" i],a[href*="/cdn/shop/"]')
              || /open media|zoom|enlarge|gallery|view image|full ?screen|lightbox|magnif|expand image/i.test(window.__ar.name(el) + ' ' + el.className)));
          return c ? window.__ar.mark(c, 'gallery-opener') : null;
        });
        if (!opener) return { skipped: true, note: 'No photo gallery button found.' };
        const box = await walk.openAndTest(prod, { name: 'the photo gallery', opener, step: 'Product page: photo gallery', axeState: 'Photo gallery (open)' });
        if (!box) return { skipped: true, note: "The gallery button didn't open a gallery we could find." };
        return {};
      });

      await walk.step('Product page: open the review form', async () => {
        const opener = await prod.evaluate(() => {
          const b = [...document.querySelectorAll('button,a,[role="button"]')].find((x) => window.__ar.visible(x) && /write a review|leave a review|add a review/i.test(window.__ar.name(x)));
          return b ? window.__ar.mark(b, 'review-opener') : null;
        });
        if (!opener) return { skipped: true, note: 'No "Write a review" button found.' };
        await prod.focus(opener);
        await walk.press(prod, 'Enter', 1200);
        await walk.static(prod, 'Product page: review form');
        await walk.axe(prod, 'Product page: review form');
        // Cancelling the form should leave focus somewhere sensible, not at the top of the page.
        const cancel = await prod.evaluate(() => {
          const b = [...document.querySelectorAll('button,a,[role="button"]')].find((x) => window.__ar.visible(x) && /^cancel/i.test(window.__ar.name(x)));
          return b ? window.__ar.mark(b, 'review-cancel') : null;
        });
        if (cancel) await walk.pressAndCheck(prod, { selector: cancel, step: 'Product page: cancel the review form', what: 'cancelling the review form', expectAnnounce: false, settle: 800 });
        return {};
      });

      await walk.step('Product page: hover details, review filters, subscriptions and dropdowns', async () => {
        const step = 'Product page';
        const tips = await walk.hoverChecks(prod, `${step}: hover details`);
        const filter = await walk.filterChecks(prod, `${step}: review filter`);
        const sub = await walk.subscriptionCheck(prod, `${step}: subscription option`);
        const drops = await walk.dropdownChecks(prod, `${step}: dropdowns`, productUrl);
        const tried = [tips && 'hover details', filter && 'a review filter', sub && 'a subscription option', drops && 'dropdowns'].filter(Boolean);
        if (!tried.length) return { skipped: true, note: 'No hover details, review filters, subscription options or dropdowns found.' };
        return { note: `Tried ${tried.join(', ')}.` };
      });

      await walk.step('Product page: quantity', async () => {
        const plus = await prod.evaluate(() => {
          const scope = document.querySelector('main') || document;
          const b = [...scope.querySelectorAll('quantity-input button, form[action*="/cart/add"] button, .product-form__quantity button, button[name="plus"]')]
            .find((x) => window.__ar.visible(x) && (x.name === 'plus' || /increase|plus|^\+$/i.test(window.__ar.name(x))));
          if (b) return window.__ar.mark(b, 'qty-plus');
          // Other themes: the buttons sit beside the quantity box, wherever that is.
          const box = [...scope.querySelectorAll('input[name="quantity"], input[id*="quantity" i], input[class*="quantity" i], input[class*="qty" i]')].find((x) => x.type !== 'hidden' && window.__ar.visible(x));
          let wrap = box; let near = [];
          for (let k = 0; box && k < 3 && wrap.parentElement && !near.length; k++) { wrap = wrap.parentElement; near = [...wrap.querySelectorAll('button,[role="button"]')].filter((x) => window.__ar.visible(x)); }
          const plus2 = near.find((x) => /increase|plus|increment|add one|more|^\+$/i.test(window.__ar.name(x) + ' ' + x.className + ' ' + (x.getAttribute('data-action') || ''))) || (near.length === 2 ? near[1] : null);
          return plus2 ? window.__ar.mark(plus2, 'qty-plus') : null;
        });
        if (!plus) return { skipped: true, note: 'No quantity buttons found.' };
        await walk.static(prod, 'Product page: quantity');
        await walk.pressAndCheck(prod, { selector: plus, step: 'Product page: quantity', what: 'changing the quantity', settle: 700 });
        return {};
      });
    }

    let addedToCart = false;
    /* --- cart drawer ------------------------------------------------------ */
    const findDrawer = () => {
      // Dawn's <cart-drawer> is the box; it counts as open once it has its "active" class or shows its panel.
      const all = [...document.querySelectorAll('cart-drawer, #CartDrawer, #sidebar-cart, [id*="cart-drawer" i], [class*="cart-drawer" i], [class*="cartdrawer" i], .gs__drawer, [class*="drawer" i][class*="cart" i], [id*="cart" i][class*="drawer" i], .drawer, [class*="drawer" i][role="dialog"]')];
      for (const d of all) {
        if (d.getAttribute('aria-hidden') === 'true') continue;
        const panel = d.querySelector('.drawer__inner, [role="dialog"]') || d;
        const open = d.classList.contains('active') || d.classList.contains('is-open') || d.hasAttribute('open') || d.getAttribute('aria-hidden') === 'false'
          || (window.__ar.visible(panel) && getComputedStyle(d).visibility !== 'hidden' && window.__ar.seen(panel));
        if (open) return window.__ar.mark(d, 'drawer');
      }
      return null;
    };
    // The cart opened from the header before anything is in it. An empty drawer has few controls, and some
    // themes switch their focus handling off when there is nothing in the cart.
    /** The control in the header that opens the cart: a button first, a link to the cart as a second choice. */
    const findCartIcon = () => {
      const ok = (el) => el && window.__ar.visible(el);
      const sure = [...document.querySelectorAll('#cart-icon-bubble, header [aria-controls*="cart" i], header button[class*="cart" i], header button[id*="cart" i], header button[aria-label*="cart" i], header button[aria-label*="bag" i], header a[href*="cart"][aria-haspopup], header a[href*="cart"][role="button"], header [class*="cart" i] button')].find(ok);
      const maybe = sure || [...document.querySelectorAll('header a[href$="/cart"], header a[href*="/cart"], header a[href*="basket"]')].find(ok);
      return maybe ? window.__ar.mark(maybe, 'cart-icon-empty') : null;
    };
    await walk.step('Cart drawer when the cart is empty', async () => {
      const page = await walk.newPage(desk);
      try {
        await walk.goto(page, productUrl || url.href); await wait(1200);
        await walk.handleSurprises(page, 'Empty cart drawer');
        const icon = await page.evaluate(findCartIcon).catch(() => null);
        if (!icon) return { note: 'No cart button found in the header.' };
        const startPath = new URL(page.url()).pathname;
        const container = await walk.openAndTest(page, { name: 'the empty cart drawer', opener: icon, step: 'Empty cart drawer', axeState: 'Cart drawer (opened empty)', waitMs: 4000, find: findDrawer });
        if (new URL(page.url()).pathname !== startPath) return { note: 'The cart button in the header goes to the cart page, so there is no drawer to open empty.' };
        if (!container) return { note: 'Pressing the cart button in the header opened nothing we could test. Some stores only open the drawer once something is in the cart.' };
        return {};
      } finally { await page.close().catch(() => {}); }
    });

    /* --- product list: quick view ---------------------------------------- */
    // Many stores let a shopper open a product from a list without leaving the page. It is a second product
    // page in a pop-up, usually built by a different app or section, and it gets its own keyboard test.
    await walk.step('Product list: open a product in quick view', async () => {
      const findOpener = (wanted) => {
        const cardOf = (el) => el.closest('li,article,[class*="card" i],[class*="product-item" i],[class*="grid__item" i],[class*="product" i]');
        const all = [...document.querySelectorAll('main button, main a, main [role="button"], [class*="collection" i] button, [class*="collection" i] a')].filter((el) => window.__ar.visible(el) && !el.disabled && !el.closest('header,footer,nav'));
        const pops = (el) => el.tagName !== 'A' || el.matches('[aria-haspopup],[role="button"]') || /^(#|javascript:)/i.test(el.getAttribute('href') || '') || /#!?\/products?\//i.test(el.getAttribute('href') || '');
        const text = (el) => window.__ar.name(el) + ' ' + el.className + ' ' + (el.getAttribute('data-action') || '');
        // "Quick add" and "Quick buy" usually put the item straight in the cart. They count only when the button
        // says it opens a pop-up; pressing one that doesn't would shop, not look.
        const opensPopup = (el) => el.matches('[aria-haspopup="dialog"],[aria-haspopup="true"]') || !!el.closest('modal-opener,[data-modal-opener]');
        const named = all.find((el) => pops(el) && /quick[\s-]?(view|shop|look)|choose options|select options/i.test(text(el)))
          || all.find((el) => pops(el) && opensPopup(el) && /quick[\s-]?(add|buy)/i.test(text(el)));
        // A product card whose link opens an overlay on the same page (a "#!/products/..." address).
        const hashed = all.find((el) => el.tagName === 'A' && /#!?\/products?\//i.test(el.getAttribute('href') || '') && cardOf(el));
        // A product tile the store's own script opens in place (it carries the product's data with it).
        const tiles = all.filter((el) => el.tagName === 'A' && /\/products?\//i.test(el.getAttribute('href') || '') && el.matches('[data-product],[data-handle],[data-product-handle],[data-product-id],[class*="view_product" i],[class*="quick" i]'));
        // The product the walk is shopping if it's listed, else one that isn't sold out: a sold-out product often shows no buying choices.
        const soldOut = (el) => { const card = el.parentElement && el.parentElement.closest('li,article,div'); return !!card && (/sold[\s_-]?out|unavailable/i.test(card.innerText || '') || !!card.querySelector('[class*="sold" i]')); };
        const inPage = tiles.find((el) => wanted && new URL(el.href, location.href).pathname.replace(/\/$/, '') === wanted) || tiles.find((el) => !soldOut(el)) || tiles[0];
        const pick = named || hashed || inPage;
        return pick ? { sel: window.__ar.mark(pick, 'quick-opener'), inPage: !named } : null;
      };
      // Where product lists usually are: this page, then the store's own list pages.
      const places = [url.href];
      const linked = await home.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href)
        .filter((h) => h.startsWith(location.origin) && /\/(collections\/[^/?#]+|shop|store|products|product-category\/[^/?#]+|pages\/shop)\/?$/i.test(new URL(h).pathname))).catch(() => []);
      for (const l of linked) if (!places.includes(l) && places.length < 3) places.push(l);
      if (site.platform === 'Shopify' && places.length < 4) places.push(`${origin}/collections/all`);
      const list = await walk.newPage(desk);
      try {
        let opener = null; let where = ''; let inPage = false;
        for (const place of places) {
          if (walk.left() < 45000) break;
          try { await walk.goto(list, place); } catch { continue; }
          await wait(place === url.href ? 1500 : 800);
          await walk.handleSurprises(list, 'Product list');
          const got = await list.evaluate(findOpener, productUrl ? new URL(productUrl).pathname.replace(/\/$/, '') : '').catch(() => null);
          if (got) { opener = got.sel; inPage = got.inPage; where = new URL(place).pathname; break; }
        }
        if (!opener) return { note: `No quick view found on ${places.length === 1 ? 'the home page' : `the home page or ${places.length - 1} product list${places.length === 2 ? '' : 's'}`}. If products only open on their own pages, there is nothing to test here.` };
        const openerName = await list.evaluate((sel) => window.__ar.name(document.querySelector(sel)), opener).catch(() => '');
        const startPath = new URL(list.url()).pathname;
        let added = false;
        list.on('request', (r) => { if (isCartCall(r)) added = true; });
        await list.evaluate(() => window.__ar.liveReset());
        const during = async (container) => {
          const live = await list.evaluate(() => window.__ar.liveRead()).catch(() => null);
          if (live && live.writes > 6) walk.add('P04', 'Quick view', `When the quick view opens, a status message is written ${live.writes} times ("${(live.texts[0] || '').slice(0, 60)}"), so a screen reader repeats itself.`, null, { severity: 'medium' });
          await walk.order(list, 'Quick view', container, 'in the quick view');
          await walk.options(list, 'Quick view', container);
          return null;
        };
        if (inPage) {
          // Some stores swap the product in where the list was, with no pop-up. Press the tile and see what appears.
          await list.evaluate(() => {
            window.__arHidden = [...document.querySelectorAll('main *, #MainContent *')].filter((e) => e.children.length && !(e.offsetWidth > 0 && e.offsetHeight > 0));
          });
          await walk.tabTo(list, opener, 'Quick view');
          await walk.press(list, 'Enter', 400);
          let region = null;
          for (let i = 0; i < 12 && !region; i++) {
            await wait(400);
            if (new URL(list.url()).pathname !== startPath) break;
            region = await list.evaluate(() => {
              const shown = (window.__arHidden || []).filter((e) => e.isConnected && e.offsetWidth > 200 && e.offsetHeight > 200 && window.__ar.visible(e));
              const outer = shown.filter((e) => !shown.some((o) => o !== e && o.contains(e))).sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0];
              return outer ? window.__ar.mark(outer, 'quick-region') : null;
            }).catch(() => null);
          }
          if (added) { addedToCart = true; if (!region) return { note: `"${openerName.slice(0, 40)}" on ${where} puts the item straight in the cart, so it is not a quick view. The cart is emptied at the end.` }; }
          if (new URL(list.url()).pathname !== startPath) return { note: `Product tiles on ${where} go to the product's own page, so there is no quick view to test.` };
          if (!region) return { partial: true, note: `Pressed "${openerName.slice(0, 40)}" on ${where}, but nothing opened that we could test.` };
          await wait(600);
          const at = await list.evaluate((sel) => { const box = document.querySelector(sel); const a = document.activeElement; return { inside: !!box && box.contains(a), where: window.__ar.active() }; }, region).catch(() => null);
          if (at && !at.inside && (at.where.body || !at.where.seen)) {
            walk.add('P02', 'Quick view', `After a product is opened from the list, keyboard focus is left ${at.where.body ? 'at the top of the page' : `on ${called(at.where)}, which is no longer on screen`}, so a keyboard user has to hunt for the product that just opened.`, await walk.whereIs(list, region).then((w) => ({ body: false, name: 'the product view', ...w })));
          }
          await walk.axe(list, 'Quick view (open)', region);
          await walk.static(list, 'Quick view (open)', region);
          await during(region);
          return { note: `Opened in the page with "${openerName.slice(0, 40)}" on ${where}.` };
        }
        const container = await walk.openAndTest(list, {
          name: 'the quick view', opener, step: 'Quick view', axeState: 'Quick view (open)', during, waitMs: 6000,
          find: () => {
            const boxes = [...document.querySelectorAll('quick-add-modal, quick-view, [class*="quick" i][class*="modal" i], [class*="quick" i][class*="view" i], [id*="quick" i][class*="modal" i], [class*="quickview" i], [id*="quickview" i], [class*="quick-add" i]')]
              .filter((el) => window.__ar.visible(el) && el.getAttribute('aria-hidden') !== 'true' && el.getBoundingClientRect().height > 120 && !el.matches('button,a'));
            const outer = boxes.find((el) => !boxes.some((o) => o !== el && o.contains(el)));
            return outer ? window.__ar.mark(outer, 'quick-box') : null;
          },
        });
        if (added) { addedToCart = true; if (!container) return { note: `"${openerName.slice(0, 40)}" on ${where} puts the item straight in the cart, so it is not a quick view. The cart is emptied at the end.` }; }
        if (new URL(list.url()).pathname !== startPath) return { note: `"${openerName.slice(0, 40)}" on ${where} goes to the product's own page, so there is no quick view to test.` };
        if (!container) return { partial: true, note: `Pressed "${openerName.slice(0, 40)}" on ${where}, but nothing opened that we could test.` };
        return { note: `Opened with "${openerName.slice(0, 40)}" on ${where}.` };
      } finally { await list.close().catch(() => {}); }
    });

    if (prod && !soldOut) {
      await walk.step('Add to cart and use the cart drawer', async () => {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try { return await addToCartStep(); } catch (err) {
            if (attempt === 2 || !/crash|closed|detached/i.test(err.message)) throw err;
            log.debug('walk: page crashed, retrying add to cart on a fresh page');
          }
        }
        return {};
      });
      async function addToCartStep() {
        const prod = await walk.newPage(desk); // a fresh tab: heavy product pages can crash a reused one
        await walk.goto(prod, productUrl); await wait(1000);
        await walk.handleSurprises(prod, 'Product page');
        const add = await prod.evaluate(() => { const b = window.__ar.findAddToCart(); return b ? window.__ar.mark(b, 'add-to-cart') : null; });
        if (!add) return { skipped: true, note: 'No add-to-cart button that could be pressed (sold out, or options have to be chosen first).' };
        // Record what reaching the store looked like, so a failed add can say why.
        const cartCalls = [];
        const lastLoads = []; const pageErrors = []; let crashed = false;
        prod.on('request', (r) => { lastLoads.push(`${r.resourceType()} ${new URL(r.url()).hostname}${new URL(r.url()).pathname.slice(0, 40)}`); if (lastLoads.length > 6) lastLoads.shift(); });
        prod.on('pageerror', (e) => { if (pageErrors.length < 3) pageErrors.push(String(e.message).slice(0, 100)); });
        prod.on('console', (m) => { if (m.type() === 'error' && pageErrors.length < 3) pageErrors.push(m.text().slice(0, 100)); });
        prod.on('crash', () => { crashed = true; });
        prod.on('requestfailed', (r) => { if (isCartCall(r)) cartCalls.push(`request failed (${r.failure()?.errorText || 'unknown'})`); });
        prod.on('response', async (r) => {
          if (!isCartCall(r.request())) return;
          let body = '';
          if (r.status() >= 400) body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
          cartCalls.push(`${r.request().method()} ${new URL(r.url()).pathname} answered ${r.status()}${body ? `: ${body}` : ''}`);
        });
        const addInfo = await prod.evaluate((sel) => {
          const b = document.querySelector(sel); const f = b && (b.form || b.closest('form'));
          return { name: window.__ar.name(b), form: f ? (f.getAttribute('action') || '') : 'no form', variant: f && f.querySelector('[name="id"]') ? f.querySelector('[name="id"]').value : 'none' };
        }, add).catch(() => ({}));
        // Inside the open drawer: change the quantity, remove the item, then check the empty drawer.
        const duringOn = (pg) => async (container) => {
          await walk.static(pg, 'Header with an item in the cart', HEADER); // e.g. a cart link whose hidden label leaves out the count
          const btn = (re) => pg.evaluate(({ c, src }) => {
            const r = new RegExp(src, 'i');
            const b = [...document.querySelector(c).querySelectorAll('button,a,[role="button"]')].find((x) => window.__ar.visible(x) && (r.test(window.__ar.name(x)) || r.test(x.name || '')));
            return b ? window.__ar.mark(b, 'drawer-' + src.slice(0, 6) + Date.now()) : null;
          }, { c: container, src: re });
          const plus = await btn('increase|^plus$|^\\+$');
          if (plus) await walk.pressAndCheck(pg, { selector: plus, step: 'Cart drawer: change quantity', what: 'changing the quantity in the cart' });
          // A suggested item ("You may also like"): if the store refuses it, the shopper must be told.
          const up = await pg.evaluate((c) => {
            const box = document.querySelector(c);
            const b = [...box.querySelectorAll('button,[role="button"]')].find((x) => window.__ar.visible(x) && !x.dataset.action
              && !/quantity|increase|decrease|remove|delete|close|check ?out|view cart|continue/i.test(window.__ar.name(x))
              && (x.closest('[class*="upsell" i],[class*="recommend" i],[class*="complementary" i],[class*="also" i],[class*="cross-sell" i],[class*="suggest" i]') || /^(add|\+)(\s|$)/i.test(window.__ar.name(x))));
            return b ? window.__ar.mark(b, 'upsell') : null;
          }, container).catch(() => null);
          if (up) await walk.upsellCheck(pg, up);
          const remove = await btn('remove|delete');
          if (!remove) return null;
          await walk.pressAndCheck(pg, { selector: remove, step: 'Cart drawer: remove item', what: 'removing an item from the cart' });
          if (await pg.evaluate((s) => window.__ar.isOpen(s), container)) await walk.axe(pg, 'Cart drawer (empty)', container);
          return 'the empty cart drawer';
        };
        const during = duringOn(prod);
        // Tests only: behave as if the tab crashed on the add, to exercise the fall-back below.
        const forced = config.security.allowPrivateTargets && process.env.WALK_FORCE_DRAWER_FALLBACK === '1'; // never in production
        if (forced) { await prod.evaluate(async (id) => { await fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, quantity: 1 }) }); }, variantId).catch(() => {}); await wait(300); crashed = true; await prod.close().catch(() => {}); }
        let container = forced ? null : await walk.openAndTest(prod, {
          name: 'the cart drawer', opener: add, step: 'Cart drawer', axeState: 'Cart drawer (open)', during, waitMs: 8000, find: findDrawer,
        });
        // The add counts if the store said OK to the request; on Shopify, reading the cart back is a fallback;
        // anywhere, a cart that opened is proof enough.
        const accepted = cartCalls.some((c) => / answered [23]\d\d/.test(c)) || !!container;
        let count = 0;
        if (!accepted && site.platform === 'Shopify') {
          for (let i = 0; i < 6 && !count; i++) {
            count = await prod.evaluate(async () => { try { return (await (await fetch('/cart.js', { cache: 'no-store' })).json()).item_count; } catch { return 0; } }).catch(() => 0);
            if (!count) await wait(500);
          }
        }
        addedToCart = true; // the cart page step and the clean-up empty it either way
        if (!accepted && !count) {
          const on = walk.lastPressedOn;
          const where = !on ? 'unknown' : on.body ? 'nothing (the page itself)' : `"${on.name || on.selector}"`;
          const calls = cartCalls.length ? cartCalls.join('; ') : 'no add-to-cart request was sent';
          return { skipped: true, note: `Pressing add to cart didn't add anything we could see. Enter was pressed with focus on ${where}; button "${addInfo.name || ''}" in form ${addInfo.form || '?'} (variant ${addInfo.variant || '?'}); ${calls}.` };
        }
        if (!container) {
          // The item went in but no drawer showed: open the cart from the header with the keyboard, as a shopper would.
          const icon = await prod.evaluate(() => {
            const i = document.querySelector('#cart-icon-bubble, a[href$="/cart"][aria-haspopup], header a[href$="/cart"], header a[href*="/cart"], header a[href*="basket"], header [class*="cart" i] button, header button[aria-label*="cart" i], header button[aria-label*="basket" i]');
            return i && window.__ar.visible(i) ? window.__ar.mark(i, 'cart-icon') : null;
          }).catch(() => null);
          if (icon && !/\/(cart|basket|bag)\/?$/.test(new URL(prod.url()).pathname)) {
            container = await walk.openAndTest(prod, {
              name: 'the cart drawer', opener: icon, step: 'Cart drawer', axeState: 'Cart drawer (open)', during, waitMs: 5000, find: findDrawer,
            });
          }
        }
        if (!container) {
          const state = await prod.evaluate(() => {
            const d = document.querySelector('cart-drawer, #CartDrawer, .drawer');
            if (!d) return 'no cart drawer on the page';
            const st = getComputedStyle(d); const r = d.getBoundingClientRect();
            return `cart drawer classes "${String(d.className).slice(0, 60)}", visibility ${st.visibility}, ${Math.round(r.width)}x${Math.round(r.height)}`;
          }).catch((e) => `couldn't read the page (${e.message.split('\n')[0].slice(0, 60)})`);
          await walk.static(prod, 'Header with an item in the cart', HEADER).catch(() => {});
          if (crashed) {
            // The item is in the cart. Open the cart from the header on a fresh page and test the drawer there:
            // everything but the moment right after pressing "Add to cart" is still covered.
            const again = await walk.newPage(desk);
            try {
              await walk.goto(again, productUrl); await wait(1000);
              await walk.handleSurprises(again, 'Product page');
              const icon2 = await again.evaluate(findCartIcon).catch(() => null);
              const startPath = new URL(again.url()).pathname;
              const c2 = icon2 ? await walk.openAndTest(again, { name: 'the cart drawer', opener: icon2, step: 'Cart drawer', axeState: 'Cart drawer (open)', during: duringOn(again), waitMs: 5000, find: findDrawer }) : null;
              if (c2 && new URL(again.url()).pathname === startPath) {
                return { partial: true, note: 'Pressing "Add to cart" added the item and then crashed the test browser\'s tab. The drawer was opened from the cart button in the header instead and tested there with the item in it. Not tested: where keyboard focus goes right after "Add to cart" is pressed.' };
              }
            } catch (err) { log.debug('walk: drawer fallback failed', { err: err.message }); } finally { await again.close().catch(() => {}); }
            return { partial: true, note: `The item was added, then the store's page crashed the test browser, so the cart drawer wasn't tested. Last things the page loaded: ${lastLoads.join(', ') || 'none'}${pageErrors.length ? `. Page errors: ${pageErrors.join(' | ')}` : ''}.` };
          }
          return { partial: true, note: `The item was added, but no cart drawer opened that we could test. Now on ${new URL(prod.url()).pathname}; ${state}.` };
        }
        await prod.close().catch(() => {});
        return {};
      }

      /* --- cart page ------------------------------------------------------ */
      await walk.step('Cart page: change and remove', async () => {
        const cartPage = await walk.newPage(desk);
        let put = { ok: false, why: '' };
        if (site.platform === 'Shopify') {
          await cartPage.goto(new URL('/', origin).href, { waitUntil: 'domcontentloaded' });
          put = await cartPage.evaluate(async (id) => {
            const count = async () => (await (await fetch('/cart.js', { cache: 'no-store' })).json()).item_count;
            const tried = [];
            try {
              if (await count() > 0) return { ok: true };
              if (!id) return { ok: false, why: 'no product variant to add' };
              // The way a script adds, then the way the theme's own form does; some stores accept only one.
              const ways = [
                () => fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ items: [{ id, quantity: 1 }] }) }),
                () => fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' }, body: `id=${id}&quantity=1` }),
              ];
              for (const way of ways) {
                const r = await way();
                tried.push(`the store answered ${r.status}${r.ok ? '' : `: ${(await r.text()).replace(/\s+/g, ' ').slice(0, 100)}`}`);
                for (let k = 0; k < 4; k++) { if (await count() > 0) return { ok: true }; await new Promise((res) => setTimeout(res, 400)); }
              }
              return { ok: false, why: tried.join('; then ') };
            } catch (e) { return { ok: false, why: `${tried.join('; ')} ${String(e.message).slice(0, 80)}`.trim() }; }
          }, variantId);
          if (put.ok) await walk.goto(cartPage, new URL('/cart', origin).href);
          else if (variantId) {
            // The store wouldn't talk to a script (some answer with a web page instead of data). Add the way a plain link does.
            await walk.goto(cartPage, new URL(`/cart/add?id=${variantId}&quantity=1`, origin).href);
            if (!/\/cart\/?$/.test(new URL(cartPage.url()).pathname)) await walk.goto(cartPage, new URL('/cart', origin).href);
          }
        } else {
          // Any other platform: put the item in the way a shopper does (the product page's own button), then open the cart page.
          await walk.goto(cartPage, productUrl); await wait(800);
          const button = await cartPage.evaluate(() => { const x = window.__ar.findAddToCart(); return x ? window.__ar.mark(x, 'add-again') : null; }).catch(() => null);
          if (!button) put.why = 'no add-to-cart button on the product page';
          else {
            const answered = cartPage.waitForResponse((r) => isCartCall(r.request()), { timeout: 9000 }).then((r) => r.status()).catch(() => null);
            await cartPage.click(button).catch(() => {});
            const status = await answered;
            await cartPage.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
            await wait(700);
            put = status !== null && status < 400 ? { ok: true } : { ok: false, why: status === null ? 'pressing add to cart sent nothing to the store that we recognised' : `the store answered ${status}` };
          }
          // The cart page's address: the store's own cart link if there is one, else the usual /cart.
          const link = await cartPage.evaluate(() => {
            const a = [...document.querySelectorAll('a[href]')].find((x) => x.href.startsWith(location.origin) && /\/(cart|basket|bag|cart-page|shopping-cart)\/?$/i.test(new URL(x.href).pathname));
            return a ? a.href : null;
          }).catch(() => null);
          if (!/\/(cart|basket|bag|cart-page|shopping-cart)\/?$/i.test(new URL(cartPage.url()).pathname)) await walk.goto(cartPage, link || new URL('/cart', origin).href);
        }
        await wait(800);
        const state = await cartPage.evaluate(() => {
          const main = document.querySelector('main') || document.body;
          const item = !!main.querySelector('[name="updates[]"], input[name^="updates"], a[href*="/cart/change"], cart-remove-button, [class*="cart-item" i], [class*="cart__item" i], [class*="cart_item" i], [class*="line-item" i], [data-line], [data-hook*="cart-item" i]')
            || [...main.querySelectorAll('button,a,[role="button"]')].some((x) => window.__ar.visible(x) && /\b(remove|delete)\b/i.test(window.__ar.name(x)));
          return { item, title: document.title.slice(0, 80), challenge: /captcha|challenge|verif|are you (a )?human|robot/i.test(document.title + ' ' + (document.body.innerText || '').slice(0, 400)) };
        }).catch(() => ({ item: false, title: '' }));
        if (!state.item) {
          return { skipped: true, note: state.challenge
            ? `The store showed a "prove you're human" check instead of the cart ("${state.title}"), which usually means it has seen too many automated visits today. Try again later.`
            : `Couldn't put an item in the cart for the cart page (${put.why || 'unknown'}; the cart page is titled "${state.title}").` };
        }
        await walk.handleSurprises(cartPage, 'Cart page');
        await walk.axe(cartPage, 'Cart page');
        await walk.static(cartPage, 'Cart page', null, true);
        const find = (re) => cartPage.evaluate((src) => {
          const r = new RegExp(src, 'i'); const main = document.querySelector('main') || document;
          const b = [...main.querySelectorAll('button,a,[role="button"]')].find((x) => window.__ar.visible(x) && (r.test(window.__ar.name(x)) || r.test(x.name || '')));
          return b ? window.__ar.mark(b, 'page-' + src.slice(0, 6) + Date.now()) : null;
        }, re);
        const plus = await find('increase|^plus$|^\\+$');
        if (plus) await walk.pressAndCheck(cartPage, { selector: plus, step: 'Cart page: change quantity', what: 'changing the quantity on the cart page' });
        const remove = await find('remove|delete');
        if (remove) await walk.pressAndCheck(cartPage, { selector: remove, step: 'Cart page: remove item', what: 'removing an item on the cart page' });
        await wait(500);
        await walk.axe(cartPage, 'Cart page (empty)');
        await walk.static(cartPage, 'Cart page (empty)', null, true);
        return {};
      });
    }

    /* --- checkout, only with the client's permission ------------------------ */
    let checkout = null;
    if (level === 'checkout') {
      checkout = { permission: permittedBy, reached: false, humanCheck: false, stops: [], note: '' };
      await walk.step('Checkout: reach it by keyboard and tab through it', async () => {
        if (site.platform !== 'Shopify') return { skipped: true, note: 'The checkout walk-through only handles Shopify stores for now.' };
        if (!productUrl || soldOut) return { skipped: true, note: 'No product in stock was found to take to checkout.' };
        return walkCheckout({ walk, makeContext, origin, productUrl, result: checkout });
      });
      // Shopify's own pages: the store can't edit most of them.
      for (const f of walk.findings) if (f.step === 'Checkout') f.owner = { ...f.owner, kind: 'platform', name: 'Shopify' };
    }

    /* --- leave the cart as we found it -------------------------------------- */
    if (addedToCart) {
      // Shopify has an address that empties the cart. Elsewhere the cart belongs to this test browser's session,
      // which is thrown away when the walk ends, so nothing is left in anyone's cart.
      if (site.platform === 'Shopify') await home.evaluate(async () => { try { await fetch('/cart/clear.js', { method: 'POST' }); } catch { /* ignore */ } }).catch(() => {});
    }

    /* --- last, so a slow store never loses its cart tests to them ------------ */
    await walk.step('Cookie banner: leave it open and tab through the page', async () => {
      const seen = [];
      for (const [size, viewport] of [['phone', PHONE], ['computer', DESKTOP]]) {
        const p = await walk.newPage(await makeContext(viewport)); // a new visitor, who has not answered it yet
        seen.push([size, await walk.bannerCheck(p, url.href, size)]);
        await p.close().catch(() => {});
      }
      if (seen.every(([, r]) => r === 'none')) return { note: 'No cookie banner appeared, so there was nothing to cover the page. Some stores only show one to visitors from certain places.' };
      return { note: seen.map(([size, r]) => (r === 'none' ? `${size}: no banner` : r === 'modal' ? `${size}: the banner fills the screen, so it has to be answered first` : `${size}: ${r.hidden} of ${r.stops} controls covered`)).join('; ') + '.' };
    });

    await walk.step('Enlarged text: does the page still fit?', async () => {
      const p = await walk.newPage(await makeContext(NARROW));
      await walk.reflowCheck(p, url.href, 'Home page (enlarged)');
      if (productUrl && walk.left() > 8000) await walk.reflowCheck(p, productUrl, 'Product page (enlarged)');
      return {};
    });

    // The drawer is tested empty and with an item. A fault it has both ways is one fault, reported once.
    const same = (d) => d.replace(/the empty cart drawer/g, 'the cart drawer').replace(/stays behind it on "[^"]*"/, 'stays behind it').replace(/ once focus has left it/, '');
    const sameAs = (f) => walk.findings.some((o) => o !== f && o.pattern === f.pattern && o.step !== 'Empty cart drawer' && /^Cart drawer/.test(o.step) && same(o.detail) === same(f.detail));
    walk.findings = walk.findings.filter((f) => f.step !== 'Empty cart drawer' || !sameAs(f));
    const counts = { high: 0, medium: 0, low: 0 };
    for (const f of walk.findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
    return {
      ok: true,
      kind: 'keyboard-walkthrough',
      level,
      checkout,
      version: WALK_VERSION,
      url: url.href,
      browser: browserName,
      site,
      durationMs: Date.now() - started,
      steps: walk.steps,
      findings: walk.findings,
      counts,
      owners: { theme: walk.findings.filter((f) => f.owner.kind === 'theme').length, app: walk.findings.filter((f) => f.owner.kind === 'app').length, platform: walk.findings.filter((f) => f.owner.kind === 'platform').length },
      axeStates: walk.axeStates,
      notes: [
        'This is an automated keyboard walk-through, not human testing. It cannot judge alt text, reading order or how a real screen reader behaves, and it is not a conformance (VPAT) test.',
        addedToCart ? `It added one item to the cart, changed and removed it${site.platform === 'Shopify' ? ', and emptied the cart' : ". The cart belonged to the test browser's own visit, which has been thrown away"}. ${checkout ? '' : ' It did not go to checkout.'}` : `It did not add anything to the cart${checkout ? ' in the cart tests' : ' and did not go to checkout'}.`,
        ...(checkout ? [`Checkout was walked with permission: ${permittedBy}. Nothing was typed or submitted and no order was placed.`] : []),
      ],
    };
  } finally {
    for (const ctx of contexts) await ctx.close().catch(() => {});
    release();
  }
}

export default { runWalkthrough, closeWalkBrowser, PATTERNS, WALK_VERSION };
