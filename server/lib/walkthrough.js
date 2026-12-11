import fs from 'node:fs';
import { createRequire } from 'node:module';
import config from './config.js';
import { log } from './logger.js';
import { validateScanTarget, isAllowedHopSync, ipBlockReason, BlockedTargetError } from './ssrf.js';
import { getBrowser } from './browser.js';
import { ScanError, botWallReason } from './scanner.js';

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
 * an email address, so it can't trigger a store's abandoned-checkout emails. (A "client" level
 * that walks checkout needs the store's permission and is not built yet.)
 *
 * Each result carries the pattern ID from the Human Testing Pattern Library (P01-P18), the WCAG
 * criterion, a plain-language title and the element it was found on. It is an automated keyboard
 * walk-through, not human testing: it can't judge alt-text quality, reading order or how a real
 * screen reader behaves, and it must not be described as a conformance (VPAT) test.
 */

const AXE_SOURCE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
export const WALK_VERSION = '0.1.0';

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

/** The library patterns this module can report, in plain language. */
export const PATTERNS = {
  P01: { wcag: '2.4.3', title: "A pop-up, drawer or menu doesn't hold keyboard focus", severity: 'high' },
  P02: { wcag: '2.4.3', title: 'Keyboard focus is lost after an update', severity: 'medium' },
  P04: { wcag: '4.1.3', title: "A change on the page isn't announced", severity: 'medium' },
  P05: { wcag: '2.4.7', title: "Keyboard focus lands on something you can't see", severity: 'medium' },
  P06: { wcag: '2.2.2', title: 'Moving content has no visible way to pause it', severity: 'high' },
  P08: { wcag: '2.5.3', title: "The spoken name doesn't match what's on screen", severity: 'medium' },
  P09: { wcag: '4.1.2', title: 'A control has the wrong role or no on/off state', severity: 'low' },
  P10: { wcag: '1.4.11', title: 'A form box, icon or button outline is too faint', severity: 'medium' },
  P12: { wcag: '2.4.3', title: 'A tab stop does nothing', severity: 'low', bestPractice: true },
  P18: { wcag: '1.3.5', title: "An email field isn't marked for autofill", severity: 'medium' },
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

  W.__ar = {
    describe, name, visible, seen, cssPath,
    active() {
      const a = document.activeElement; const d = describe(a); d.seen = d.body ? false : seen(a);
      d.inMotion = !d.body && (document.getAnimations ? document.getAnimations() : []).some((an) => an.playState === 'running' && an.effect && an.effect.target && an.effect.target.contains(a));
      return d;
    },
    focusables(root) { return [...(root || document).querySelectorAll(FOCUSABLE)].filter(visible); },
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
    staticChecks(scopeSel) {
      const out = [];
      const root = (scopeSel && document.querySelector(scopeSel)) || document;
      const all = [...root.querySelectorAll('a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[tabindex]')].filter(visible);
      for (const el of all) {
        const aria = el.getAttribute('aria-label');
        // P08: a hidden label that leaves out the words on screen ("Send Form" on a "Send my code" button).
        const isControl = ['A', 'BUTTON', 'SUMMARY'].includes(el.tagName) || CONTROL_ROLES.has(el.getAttribute('role') || '');
        if (aria && isControl && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
          const shown = norm(el.innerText);
          if (shown && shown.length <= 60 && /[a-z]{3}/i.test(shown) && !words(aria).includes(words(shown))) {
            out.push({ pattern: 'P08', element: describe(el), detail: `Shows "${shown.slice(0, 60)}" but is announced as "${norm(aria).slice(0, 60)}".` });
          }
        }
        // P08: a form control named by a hidden label while different words label it on screen.
        if (aria && ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
          const vis = el.labels && el.labels.length ? norm([...el.labels].map((l) => l.innerText).join(' ')) : '';
          if (vis && !words(aria).includes(words(vis))) {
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
        const s = getComputedStyle(el); const behind = bgBehind(el);
        if (!behind) continue; // on a photo or gradient: can't be measured reliably, so say nothing
        const own = ratio(s.backgroundColor, behind);
        const lumBg = lum(s.backgroundColor);
        const fill = lumBg && lumBg.a > 0.9 && own !== null && own >= 3;
        const borders = outlineColours(el).map((c) => ratio(over(c, behind), behind)).filter((r) => r !== null);
        const best = borders.length ? Math.max(...borders) : 1;
        if (!fill && best < 3) out.push({ pattern: 'P10', element: describe(el), detail: `Its outline is ${best.toFixed(2)}:1 against the background; it needs 3:1.` });
      }
      for (const el of root.querySelectorAll('button, a[href], [role="button"]')) {
        if (!visible(el) || norm(el.innerText)) continue;
        const svg = el.querySelector('svg'); if (!svg) continue;
        const shape = svg.querySelector('path,line,polyline,circle,rect') || svg;
        const ss = getComputedStyle(shape); const es = getComputedStyle(el);
        const paint = [ss.stroke, ss.fill].map((c) => (c === 'currentcolor' || c === 'currentColor' ? es.color : c)).filter((c) => /rgb/.test(c) && lum(c) && lum(c).a > 0.5);
        if (!paint.length) continue;
        const bg = lum(es.backgroundColor) && lum(es.backgroundColor).a > 0.9 ? es.backgroundColor : bgBehind(el);
        if (!bg) continue;
        const best = Math.max(...paint.map((c) => ratio(over(c, bg), bg) || 21));
        if (best < 3) out.push({ pattern: 'P10', element: describe(el), detail: `Its icon is ${best.toFixed(2)}:1 against the background; it needs 3:1.` });
      }
      return out;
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
 * The walk-through's browser. On a server, the shared one (CHROMIUM_PATH). On a laptop, Playwright's full
 * Chromium rather than its slimmed-down headless shell, which crashes on some heavy Shopify product pages
 * once the cart opens. Falls back to the shared browser if the full one isn't installed.
 */
let ownBrowser = null;
async function walkBrowser() {
  if (config.scanner.executablePath) return getBrowser();
  if (ownBrowser?.isConnected()) return ownBrowser;
  try {
    const { chromium } = await import('playwright');
    ownBrowser = await chromium.launch({ channel: 'chromium', args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--mute-audio'] });
    return ownBrowser;
  } catch (err) {
    log.debug('walk: full Chromium not available, using the shared browser', { err: err.message.split('\n')[0] });
    return getBrowser();
  }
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
    if (same) { same.count += 1; if (element && same.alsoOn.length < 10) same.alsoOn.push(element.selector); return; }
    const p = PATTERNS[pattern];
    this.findings.push({ pattern, wcag: extra.wcag ?? p.wcag, severity: extra.severity ?? p.severity, bestPractice: !!p.bestPractice, title: extra.title ?? p.title, step, detail, element, count: 1, alsoOn: [] });
  }

  async step(label, fn) {
    if (this.left() < 4000) { this.steps.push({ label, status: 'skipped', note: 'Ran out of time.' }); return; }
    const started = Date.now();
    try {
      const note = await fn();
      this.steps.push({ label, status: note?.skipped ? 'skipped' : 'done', note: note?.note || '', ms: Date.now() - started });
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

  async goto(page, url) {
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
    await this.dismissConsent(page);
    return res;
  }

  /**
   * Close the cookie banner the way a visitor would (declining where we can), so it isn't blamed for
   * covering everything behind it. The banner itself is the store's consent app, judged separately.
   */
  async dismissConsent(page) {
    const done = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="pc__banner"],[id*="privacy-banner" i],[aria-label*="cookie" i],[aria-label*="privacy" i]')]
        .filter((b) => window.__ar.visible(b));
      for (const box of boxes) {
        const buttons = [...box.querySelectorAll('button,a,[role="button"]')].filter((b) => window.__ar.visible(b));
        const pick = buttons.find((b) => /decline|reject|deny|only (necessary|essential)|necessary only/i.test(window.__ar.name(b)))
          || buttons.find((b) => /^(accept|accept all|agree|i agree|got it|ok|okay|allow)$/i.test(window.__ar.name(b)));
        if (pick) { pick.click(); return window.__ar.name(pick); }
      }
      return null;
    }).catch(() => null);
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

  async static(page, step, scope = null) {
    const found = await page.evaluate((sc) => window.__ar.staticChecks(sc), scope).catch(() => []);
    for (const f of found) this.add(f.pattern, step, f.detail, f.element);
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
      this.add('P01', step, `When ${name} opens, keyboard focus stays behind it${where.body ? '' : ` on "${where.name || where.selector}"`}, so a keyboard user can't reach it without tabbing through the page.`, el);
    }
    const tabLoop = async (label) => {
      const count = Math.min(25, (await page.evaluate((s) => window.__ar.focusables(document.querySelector(s)).length, container)) + 3);
      let leaked = null;
      for (let i = 0; i < count && !leaked; i++) {
        await this.press(page, 'Tab', 60);
        const state = await page.evaluate(({ c, o }) => {
          const box = document.querySelector(c); const a = document.activeElement;
          const open = window.__ar.isOpen(c);
          const ok = !!box && (box.contains(a) || (o && document.querySelector(o) === a));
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
        this.add('P01', step, leaked.body ? `While ${label} is open, Tab moves out of it to the page behind.` : `While ${label} is open, Tab moves out of it to "${leaked.name || leaked.selector}" on the page behind.`, el);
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
        this.add('P02', step, `After ${name} closes, keyboard focus doesn't go back to the control that opened it${where.body ? ' (it drops to the top of the page)' : ` (it lands on "${where.name || where.selector}")`}.`, { body: false, name, selector: opener, html: '' });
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
    await page.evaluate(() => window.__ar.liveReset());
    await page.focus(selector);
    await this.press(page, 'Enter', settle);
    const after = await page.evaluate(() => ({ active: window.__ar.active(), live: window.__ar.liveRead() }));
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
export async function runWalkthrough(rawUrl, { level = 'free', budgetMs = 120_000, product = null } = {}) {
  if (level !== 'free') throw new ScanError('bad_level', 'Only the free walk-through is available.');
  const started = Date.now();
  const walk = new Walk(started + budgetMs);
  const { url } = await validateScanTarget(rawUrl);
  const origin = url.origin;

  await acquire();
  const contexts = [];
  try {
    const browser = await walkBrowser();
    const makeContext = async (viewport, extra = {}) => {
      const ctx = await browser.newContext({
        userAgent: config.scanner.userAgent,
        extraHTTPHeaders: { 'X-Accessrank-Scanner': `walk ${WALK_VERSION}; +https://accessrank.ai/bot` },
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

    await walk.step('Home page: tab through the page', async () => {
      await wait(1500); // pop-ups that open on their own usually do so in the first seconds
      await walk.handleSurprises(home, 'Home page');
      await walk.axe(home, 'Home page');
      await walk.static(home, 'Home page');
      await home.evaluate(() => window.scrollTo(0, 0));
      const hidden = [];
      for (let i = 0; i < 120 && walk.left() > 8000; i++) {
        await walk.press(home, 'Tab', 30);
        const a = await home.evaluate(() => window.__ar.active());
        if (a.body && i > 2) break;
        if (!a.body && !a.seen && !a.inMotion && !/skip/i.test(a.name)) hidden.push(a);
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
        walk.add('P05', 'Home page', `Tab lands on "${(a.name || a.selector).slice(0, 80)}", but a keyboard user can't see it.${by}`, a);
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
        const cands = [...document.querySelectorAll('header button, header summary, header [role="button"], header a[aria-controls], [aria-controls], [data-drawer-id], summary')]
          .filter((el) => window.__ar.visible(el) && /menu|navigation|nav\b/i.test(window.__ar.name(el) + ' ' + (el.getAttribute('aria-controls') || '') + ' ' + (el.getAttribute('data-drawer-id') || '') + ' ' + el.className));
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
    await walk.step('Find an in-stock product', async () => {
      const found = await home.evaluate(async (wanted) => {
        if (wanted) {
          const path = new URL(wanted, location.origin);
          if (path.origin !== location.origin) return null;
          try {
            const r = await fetch(path.pathname.replace(/\/$/, '') + '.js', { credentials: 'omit' });
            if (r.ok) { const p = await r.json(); const v = (p.variants || []).find((x) => x.available); return { url: path.pathname, variant: v ? v.id : null, soldOut: !v }; }
          } catch { /* not Shopify: just visit it */ }
          return { url: path.pathname, variant: null };
        }
        try {
          const r = await fetch('/products.json?limit=60', { credentials: 'omit' });
          if (r.ok) {
            const { products = [] } = await r.json();
            const inStock = products.filter((x) => (x.variants || []).some((v) => v.available));
            const p = inStock.sort((a, b) => ((b.images || []).length > 1) - ((a.images || []).length > 1))[0];
            if (p) return { url: '/products/' + p.handle, variant: p.variants.find((v) => v.available).id };
            if (products.length) return { url: '/products/' + products[0].handle, variant: null, soldOut: true };
          }
        } catch { /* not a Shopify store */ }
        const a = [...document.querySelectorAll('a[href*="/product"]')].find((x) => x.href.startsWith(location.origin));
        return a ? { url: new URL(a.href).pathname, variant: null } : null;
      }, product);
      if (!found) return { skipped: true, note: 'No product page found.' };
      productUrl = new URL(found.url, origin).href; variantId = found.variant; soldOut = !!found.soldOut;
      return { note: soldOut ? 'Every product is sold out, so the cart steps will be skipped.' : '' };
    });

    const prod = productUrl ? await walk.newPage(desk) : null;
    if (prod) {
      await walk.step('Product page: photo gallery', async () => {
        await walk.goto(prod, productUrl);
        await wait(1000);
        await walk.handleSurprises(prod, 'Product page');
        await walk.axe(prod, 'Product page');
        await walk.static(prod, 'Product page');
        const opener = await prod.evaluate(() => {
          const c = [...document.querySelectorAll('modal-opener button, [aria-haspopup="dialog"], button, a[href^="#"]')]
            .find((el) => window.__ar.visible(el) && /open media|zoom|enlarge|gallery|view image|full ?screen/i.test(window.__ar.name(el) + ' ' + el.className));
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
        return {};
      });

      await walk.step('Product page: quantity', async () => {
        const plus = await prod.evaluate(() => {
          const scope = document.querySelector('main') || document;
          const b = [...scope.querySelectorAll('quantity-input button, form[action*="/cart/add"] button, .product-form__quantity button, button[name="plus"]')]
            .find((x) => window.__ar.visible(x) && (x.name === 'plus' || /increase|plus|^\+$/i.test(window.__ar.name(x))));
          return b ? window.__ar.mark(b, 'qty-plus') : null;
        });
        if (!plus) return { skipped: true, note: 'No quantity buttons found.' };
        await walk.static(prod, 'Product page: quantity');
        await walk.pressAndCheck(prod, { selector: plus, step: 'Product page: quantity', what: 'changing the quantity', settle: 700 });
        return {};
      });
    }

    /* --- cart drawer ------------------------------------------------------ */
    let addedToCart = false;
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
        const add = await prod.evaluate(() => {
          const b = [...document.querySelectorAll('form[action*="/cart/add"] button[type="submit"], form[action*="/cart/add"] input[type="submit"], button[name="add"]')]
            .find((x) => window.__ar.visible(x) && !x.disabled);
          return b ? window.__ar.mark(b, 'add-to-cart') : null;
        });
        if (!add) return { skipped: true, note: 'No add-to-cart button that could be pressed.' };
        // Record what reaching the store looked like, so a failed add can say why.
        const cartCalls = [];
        const lastLoads = []; const pageErrors = []; let crashed = false;
        prod.on('request', (r) => { lastLoads.push(`${r.resourceType()} ${new URL(r.url()).hostname}${new URL(r.url()).pathname.slice(0, 40)}`); if (lastLoads.length > 6) lastLoads.shift(); });
        prod.on('pageerror', (e) => { if (pageErrors.length < 3) pageErrors.push(String(e.message).slice(0, 100)); });
        prod.on('console', (m) => { if (m.type() === 'error' && pageErrors.length < 3) pageErrors.push(m.text().slice(0, 100)); });
        prod.on('crash', () => { crashed = true; });
        prod.on('requestfailed', (r) => { if (/\/cart\/add/.test(r.url())) cartCalls.push(`request failed (${r.failure()?.errorText || 'unknown'})`); });
        prod.on('response', async (r) => {
          if (!/\/cart\/add/.test(r.url())) return;
          let body = '';
          if (r.status() >= 400) body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
          cartCalls.push(`${r.request().method()} ${new URL(r.url()).pathname} answered ${r.status()}${body ? `: ${body}` : ''}`);
        });
        const addInfo = await prod.evaluate((sel) => {
          const b = document.querySelector(sel); const f = b && (b.form || b.closest('form'));
          return { name: window.__ar.name(b), form: f ? (f.getAttribute('action') || '') : 'no form', variant: f && f.querySelector('[name="id"]') ? f.querySelector('[name="id"]').value : 'none' };
        }, add).catch(() => ({}));
        // Inside the open drawer: change the quantity, remove the item, then check the empty drawer.
        const during = async (container) => {
          await walk.static(prod, 'Header with an item in the cart'); // e.g. a cart link whose hidden label leaves out the count
          const btn = (re) => prod.evaluate(({ c, src }) => {
            const r = new RegExp(src, 'i');
            const b = [...document.querySelector(c).querySelectorAll('button,a,[role="button"]')].find((x) => window.__ar.visible(x) && (r.test(window.__ar.name(x)) || r.test(x.name || '')));
            return b ? window.__ar.mark(b, 'drawer-' + src.slice(0, 6) + Date.now()) : null;
          }, { c: container, src: re });
          const plus = await btn('increase|^plus$|^\\+$');
          if (plus) await walk.pressAndCheck(prod, { selector: plus, step: 'Cart drawer: change quantity', what: 'changing the quantity in the cart' });
          const remove = await btn('remove|delete');
          if (!remove) return null;
          await walk.pressAndCheck(prod, { selector: remove, step: 'Cart drawer: remove item', what: 'removing an item from the cart' });
          if (await prod.evaluate((s) => window.__ar.isOpen(s), container)) await walk.axe(prod, 'Cart drawer (empty)', container);
          return 'the empty cart drawer';
        };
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
        let container = await walk.openAndTest(prod, {
          name: 'the cart drawer', opener: add, step: 'Cart drawer', axeState: 'Cart drawer (open)', during, waitMs: 8000, find: findDrawer,
        });
        // The add counts if Shopify said OK; reading the cart back is only a fallback.
        const accepted = cartCalls.some((c) => / answered 2\d\d/.test(c));
        let count = 0;
        if (!accepted) {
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
            const i = document.querySelector('#cart-icon-bubble, a[href$="/cart"][aria-haspopup], header a[href$="/cart"]');
            return i && window.__ar.visible(i) ? window.__ar.mark(i, 'cart-icon') : null;
          }).catch(() => null);
          if (icon && /\/products\//.test(prod.url())) {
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
          await walk.static(prod, 'Header with an item in the cart').catch(() => {});
          if (crashed) {
            return { note: `The item was added, then the store's page crashed the test browser, so the cart drawer wasn't tested. Last things the page loaded: ${lastLoads.join(', ') || 'none'}${pageErrors.length ? `. Page errors: ${pageErrors.join(' | ')}` : ''}.` };
          }
          return { note: `The item was added, but no cart drawer opened that we could test. Now on ${new URL(prod.url()).pathname}; ${state}.` };
        }
        await prod.close().catch(() => {});
        return {};
      }

      /* --- cart page ------------------------------------------------------ */
      await walk.step('Cart page: change and remove', async () => {
        const cartPage = await walk.newPage(desk);
        await cartPage.goto(new URL('/', origin).href, { waitUntil: 'domcontentloaded' });
        const ok = await cartPage.evaluate(async (id) => {
          try {
            const c = await (await fetch('/cart.js')).json();
            if (c.item_count === 0 && id) await fetch('/cart/add.js', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, quantity: 1 }) });
            return (await (await fetch('/cart.js')).json()).item_count > 0;
          } catch { return false; }
        }, variantId);
        if (!ok) return { skipped: true, note: "Couldn't put an item in the cart for the cart page." };
        await walk.goto(cartPage, new URL('/cart', origin).href);
        await wait(800);
        await walk.handleSurprises(cartPage, 'Cart page');
        await walk.axe(cartPage, 'Cart page');
        await walk.static(cartPage, 'Cart page');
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
        return {};
      });
    }

    /* --- leave the cart as we found it -------------------------------------- */
    if (addedToCart) {
      await home.evaluate(async () => { try { await fetch('/cart/clear.js', { method: 'POST' }); } catch { /* not Shopify */ } }).catch(() => {});
    }

    const counts = { high: 0, medium: 0, low: 0 };
    for (const f of walk.findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
    return {
      ok: true,
      kind: 'keyboard-walkthrough',
      level,
      version: WALK_VERSION,
      url: url.href,
      durationMs: Date.now() - started,
      steps: walk.steps,
      findings: walk.findings,
      counts,
      axeStates: walk.axeStates,
      notes: [
        'This is an automated keyboard walk-through, not human testing. It cannot judge alt text, reading order or how a real screen reader behaves, and it is not a conformance (VPAT) test.',
        'It added one item to the cart, changed and removed it, and emptied the cart. It did not go to checkout.',
      ],
    };
  } finally {
    for (const ctx of contexts) await ctx.close().catch(() => {});
    release();
  }
}

export default { runWalkthrough, closeWalkBrowser, PATTERNS, WALK_VERSION };
