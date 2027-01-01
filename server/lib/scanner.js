import { extractNutrition, nutritionFinding } from './nutrition-light.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { summarizeImages } from './alt-check.js';
import { addPreviews, watchImages } from './alt-previews.js';
import config from './config.js';
import { log } from './logger.js';
import { validateScanTarget, isAllowedHopSync, ipBlockReason, BlockedTargetError } from './ssrf.js';
import { getBrowser, closeBrowser } from './browser.js';
import {
  mergeAxeResults, scoreAccessibility, scoreSeo, scoreOverall, rankIssues, band,
} from './scoring.js';
import { agentReadiness, robotsBlockedAgents } from './agent.js';
import { aiTips } from './ai-tips.js';

const require = createRequire(import.meta.url);

/**
 * The audit engine: real axe-core in real Chromium.
 *
 * Why a browser and not a plain HTML fetch — axe's colour-contrast rule (WCAG
 * 1.4.3) needs computed styles and layout boxes, which only a rendering engine
 * has. Contrast is the single most-cited failure in ecommerce accessibility
 * suits, so a scanner that skips it would misreport the exact thing this
 * product is sold on. It also means JS-rendered storefronts are measured as a
 * shopper actually receives them.
 */

const AXE_SOURCE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const AXE_VERSION = require('axe-core/package.json').version;
const ENGINE_VERSION = '1.1.0';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

/** Media we never need and that would waste the time budget. */
const BLOCKED_RESOURCE_TYPES = new Set(['media', 'websocket', 'eventsource']);

export class ScanError extends Error {
  constructor(code, message, { status = 400, cause } = {}) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
    this.public = true;
    this.status = status;
    if (cause) this.cause = cause;
  }
}

/* ----------------------------------------------------------- bot walls --- */

/**
 * Pages that stand between a bot and the real site: Cloudflare's "Just a
 * moment…" / "Performing security verification", DataDome, PerimeterX, Akamai.
 * Scoring one of these reports the challenge page's markup as the store's
 * accessibility — the mistake a competitor's scanner made on w3.org (Sept 2026).
 * Some answer 403/503, others 200, so status alone is not enough.
 */
const BOT_WALL_TITLES = [
  /^just a moment/i, /^attention required/i, /performing security verification/i,
  /^access denied/i, /^pardon our interruption/i, /^verifying you are human/i, /^security check/i,
  /^ddos-guard/i, /^one more step/i,
];
const BOT_WALL_SELECTOR = [
  '#challenge-form', '#challenge-running', '#cf-challenge-running', '.cf-browser-verification',
  '[id^="cf-chl"]', 'script[src*="/cdn-cgi/challenge-platform/"]',
  '#px-captcha', 'iframe[src*="captcha-delivery.com"]', 'script[src*="captcha-delivery.com"]',
].join(', ');

/**
 * @param {{ headers?: Record<string,string>, title?: string, marker?: boolean }} page
 * @returns {string|null} which wall, or null for a real page
 */
export function botWallReason({ headers = {}, title = '', marker = false } = {}) {
  if (String(headers['cf-mitigated'] || '').toLowerCase() === 'challenge') return 'cloudflare';
  if (marker) return 'challenge_markup';
  const t = String(title).trim();
  if (t && BOT_WALL_TITLES.some((re) => re.test(t))) return 'challenge_title';
  return null;
}

function botWallError(reason) {
  return new ScanError(
    'bot_wall',
    "Your store is behind a bot check (such as Cloudflare), so our scanner saw the check, not your pages — "
      + "and we won't score the wrong page. Contact us and we'll run the audit from an allowlisted scanner.",
    { status: 422, cause: new Error(reason) },
  );
}

async function readWall(page) {
  return page.evaluate((sel) => ({ title: document.title || '', marker: !!document.querySelector(sel) }), BOT_WALL_SELECTOR)
    .catch(() => ({ title: '', marker: false }));
}

/* ---------------------------------------------------------- semaphore --- */

let active = 0;
const waiting = [];

async function acquireSlot() {
  if (active < config.scanner.concurrency) { active += 1; return; }
  await new Promise((resolve) => waiting.push(resolve));
  active += 1;
}

function releaseSlot() {
  active -= 1;
  const next = waiting.shift();
  if (next) next();
}

/* ------------------------------------------------------- page auditing --- */

/**
 * Everything we extract from one page, in a single evaluate to avoid round-trips.
 *
 * Declared as a real function (not a source string) because Playwright does not
 * invoke a function-shaped string — it would evaluate to a function object and
 * serialize back as undefined. Runs in the page, so it may only use browser globals.
 */
/* eslint-env browser */
function extractSeo() {
  const text = (el) => (el && el.textContent ? el.textContent.trim() : '');
  const attr = (sel, name) => {
    const el = document.querySelector(sel);
    return el ? (el.getAttribute(name) || '').trim() : '';
  };

  const title = text(document.querySelector('title'));
  const description = attr('meta[name="description" i]', 'content');
  const h1s = [...document.querySelectorAll('h1')];
  const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
    .map((h) => Number(h.tagName.slice(1)));

  let headingOrderOk = true;
  for (let i = 1; i < headings.length; i += 1) {
    if (headings[i] - headings[i - 1] > 1) { headingOrderOk = false; break; }
  }

  const images = [...document.querySelectorAll('img')];
  const decorative = images.filter((i) => i.getAttribute('alt') === '');
  const withAlt = images.filter((i) => (i.getAttribute('alt') || '').trim().length > 0);
  const missingAlt = images.filter((i) => i.getAttribute('alt') === null);

  const links = [...document.querySelectorAll('a[href]')];
  const vagueText = /^(click here|here|read more|more|learn more|link|this|details)$/i;
  const badLinks = links.filter((a) => {
    const label = (a.textContent || '').trim()
      || (a.getAttribute('aria-label') || '').trim()
      || (a.querySelector('img') ? (a.querySelector('img').getAttribute('alt') || '').trim() : '');
    return !label || vagueText.test(label);
  });

  // Links a crawler or agent cannot follow: a javascript: or empty href, or a click handler with no href at all.
  const uncrawlable = [...document.querySelectorAll('a')].filter((a) => {
    const href = a.getAttribute('href');
    if (href === null) return a.hasAttribute('onclick');
    const v = href.trim();
    return v === '' || /^javascript:/i.test(v);
  }).length;

  const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')];
  const jsonLdTypes = [];
  for (const node of jsonLd) {
    try {
      const parsed = JSON.parse(node.textContent);
      const collect = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(collect); return; }
        if (o['@type']) jsonLdTypes.push(String(o['@type']));
        if (o['@graph']) collect(o['@graph']);
      };
      collect(parsed);
    } catch { /* malformed JSON-LD counts as absent */ }
  }

  // Product data for Google and AI assistants: is there any, and does it say the price and whether it's in stock?
  const productData = (() => {
    const found = { present: false, price: false, stock: false };
    const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
    const filled = (v) => v !== undefined && v !== null && String(v).trim() !== '';
    const isProduct = (o) => list(o['@type']).some((t) => /(^|\/)Product(Group)?$/.test(String(t)));
    const offers = (o, depth = 0) => {
      if (!o || typeof o !== 'object' || depth > 3) return;
      if (filled(o.price) || filled(o.lowPrice) || list(o.priceSpecification).some((p) => p && (filled(p.price) || filled(p.minPrice)))) found.price = true;
      if (filled(o.availability)) found.stock = true;
      list(o.offers).forEach((x) => offers(x, depth + 1));
    };
    const visit = (o, depth = 0) => {
      if (!o || typeof o !== 'object' || depth > 5) return;
      if (Array.isArray(o)) { o.forEach((x) => visit(x, depth + 1)); return; }
      if (isProduct(o)) { found.present = true; list(o.offers).forEach((x) => offers(x)); list(o.hasVariant).forEach((v) => { if (v) list(v.offers).forEach((x) => offers(x)); }); }
      visit(o['@graph'], depth + 1); visit(o.mainEntity, depth + 1);
    };
    for (const node of jsonLd) { try { visit(JSON.parse(node.textContent)); } catch { /* malformed: counts as absent */ } }
    // Older themes write the same facts into the page itself (microdata).
    for (const box of document.querySelectorAll('[itemtype*="schema.org/Product" i]')) {
      found.present = true;
      if (box.querySelector('[itemprop="price"],[itemprop="lowPrice"]')) found.price = true;
      if (box.querySelector('[itemprop="availability"]')) found.stock = true;
    }
    return found;
  })();

  const robots = attr('meta[name="robots" i]', 'content').toLowerCase();
  const canonical = attr('link[rel="canonical" i]', 'href');
  const viewport = attr('meta[name="viewport" i]', 'content');
  const lang = (document.documentElement.getAttribute('lang') || '').trim();
  const favicon = Boolean(document.querySelector('link[rel~="icon" i]'));
  const ogTags = [...document.querySelectorAll('meta[property^="og:" i]')].map((m) => m.getAttribute('property'));

  // Store profile: what the store is built on, whether the theme came from a theme store, and how
  // many third-party apps and scripts it loads. Feeds the tier placement on the signup page.
  const profile = (() => {
    const scripts = [...document.querySelectorAll('script[src]')].map((el) => el.getAttribute('src') || '');
    const html = document.documentElement.outerHTML || '';
    const shopify = window.Shopify && typeof window.Shopify === 'object' ? window.Shopify : null;
    let platform = 'custom';
    if (shopify || scripts.some((src) => /cdn\.shopify\.com/i.test(src))) platform = 'shopify';
    else if (document.body && /\bwoocommerce\b/i.test(document.body.className)) platform = 'woocommerce';
    else if (/bigcommerce\.com|stencil-utils/i.test(html)) platform = 'bigcommerce';
    else if (/wp-content\//i.test(html)) platform = 'wordpress';
    const theme = shopify && shopify.theme ? {
      name: String(shopify.theme.name || '').slice(0, 80),
      storeId: shopify.theme.theme_store_id || null,
      stock: Boolean(shopify.theme.theme_store_id),
    } : null;
    // Shopify app embeds ship as /extensions/<id>/... on the Shopify CDN; everything else is counted by host.
    const infra = /^(www\.)?(cdn\.shopify\.com|cdn\.shopifycloud\.com|shopifycloud\.com|monorail-edge\.shopifysvc\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com|static\.cloudflareinsights\.com|challenges\.cloudflare\.com|ajax\.googleapis\.com|cdn\.jsdelivr\.net|unpkg\.com)$/i;
    const hosts = new Set();
    const embeds = new Set();
    for (const src of scripts) {
      let u;
      try { u = new URL(src, location.href); } catch { continue; }
      if (u.origin === location.origin) continue;
      const m = u.pathname.match(/\/extensions\/([^/]+)\//);
      if (/cdn\.shopify\.com$/i.test(u.hostname)) { if (m) embeds.add(m[1]); continue; }
      if (infra.test(u.hostname)) continue;
      hosts.add(u.hostname.replace(/^www\./, ''));
    }
    // Accessibility overlays, by script host or the global each one sets. Vendor names are what the
    // signup page and the sales email show, so keep them as the vendor writes them.
    const vendors = [
      { name: 'accessiBe', host: /acsbapp\.com|acsbap\.com|accessibe\.com/i, global: ['acsbJS', 'acsbWidget'] },
      { name: 'UserWay', host: /userway\.org/i, global: ['UserWay', '_userway_config'] },
      { name: 'AudioEye', host: /audioeye\.com/i, global: ['AudioEye'] },
      { name: 'EqualWeb', host: /nagich\.com|equalweb\.com/i, global: ['interdeal'] },
      { name: 'Allyable', host: /allyable\.com/i, global: [] },
      { name: 'accessiBe (accessFlow)', host: /accessflow\.io/i, global: [] },
      { name: 'Accessibility Spark', host: /accessibilityspark\.com/i, global: [] },
      { name: 'Accessibly', host: /accessibly\.app|app\.accessibly\.io|accessiblyapp/i, global: [] },
      { name: 'MaxAccess', host: /maxaccess\.io/i, global: [] },
      { name: 'TruAbilities', host: /truabilities\.com/i, global: [] },
      { name: 'Accessibility Enabler', host: /accessibilityenabler\.com|hikeorders\.com/i, global: [] },
      { name: 'AccessiWay', host: /accessiway\.com/i, global: [] },
      { name: 'ReciteMe', host: /reciteme\.com/i, global: [] },
      { name: 'Monsido / Acquia', host: /monsido\.com/i, global: [] },
      { name: 'Wix accessibility widget', host: /wixaccessibility/i, global: [] },
      { name: 'CodeMantra accessiBe-style widget', host: /codemantra/i, global: [] },
    ];
    const overlays = [];
    for (const v of vendors) {
      const byHost = scripts.some((src) => v.host.test(src)) || v.host.test(html);
      const byGlobal = v.global.some((g) => typeof window[g] !== 'undefined');
      if (byHost || byGlobal) overlays.push(v.name);
    }
    return {
      platform, theme,
      apps: { embeds: embeds.size, hosts: hosts.size, count: embeds.size + hosts.size, sample: [...hosts].slice(0, 12) },
      overlays,
    };
  })();

  return {
    title, description, canonical, viewport, lang, robots, favicon, profile,
    h1Count: h1s.length,
    h1Text: h1s.length ? text(h1s[0]).slice(0, 200) : '',
    headingCount: headings.length,
    headingOrderOk,
    images: {
      total: images.length,
      withAlt: withAlt.length,
      decorative: decorative.length,
      missing: missingAlt.length,
    },
    links: { total: links.length, vague: badLinks.length, uncrawlable },
    jsonLdTypes: [...new Set(jsonLdTypes)],
    productData,
    ogTags,
    wordCount: (document.body ? (document.body.innerText || '') : '').split(/\s+/).filter(Boolean).length,
    internalLinks: links
      .map((a) => a.href)
      .filter((href) => { try { return new URL(href).origin === location.origin; } catch { return false; } })
      .slice(0, 200),
  };
}

/** Turn raw page signals into the pass/partial/fail shape scoreSeo expects. */
function buildSeoSignals(raw, url) {
  const titleLen = raw.title.length;
  const descLen = raw.description.length;
  const noindex = /\bnoindex\b/.test(raw.robots || '');
  const altCoverage = raw.images.total === 0
    ? 1
    : (raw.images.withAlt + raw.images.decorative) / raw.images.total;

  return {
    title:
      titleLen === 0 ? { value: false, detail: 'No <title> element' }
        : titleLen < 20 || titleLen > 65
          ? { value: 'partial', detail: `${titleLen} characters — aim for 20-65` }
          : { value: true, detail: `${titleLen} characters` },
    description:
      descLen === 0 ? { value: false, detail: 'No meta description' }
        : descLen < 70 || descLen > 165
          ? { value: 'partial', detail: `${descLen} characters — aim for 70-165` }
          : { value: true, detail: `${descLen} characters` },
    h1:
      raw.h1Count === 1 ? { value: true, detail: raw.h1Text }
        : raw.h1Count === 0 ? { value: false, detail: 'No H1 on the page' }
          : { value: 'partial', detail: `${raw.h1Count} H1 elements — use one` },
    headings:
      raw.headingCount === 0 ? { value: false, detail: 'No headings found' }
        : raw.headingOrderOk ? { value: true, detail: `${raw.headingCount} headings, correctly nested` }
          : { value: 'partial', detail: 'Heading levels skip a step' },
    imageAlt:
      raw.images.total === 0 ? { value: true, detail: 'No images to check' }
        : altCoverage >= 0.98 ? { value: true, detail: `${raw.images.total} images, all described` }
          : altCoverage >= 0.8
            ? { value: 'partial', detail: `${raw.images.missing} of ${raw.images.total} images missing alt` }
            : { value: false, detail: `${raw.images.missing} of ${raw.images.total} images missing alt` },
    canonical: raw.canonical
      ? { value: true, detail: raw.canonical }
      : { value: false, detail: 'No canonical link element' },
    lang: raw.lang
      ? { value: true, detail: raw.lang }
      : { value: false, detail: 'No lang attribute on <html>' },
    viewport: raw.viewport
      ? { value: true, detail: raw.viewport }
      : { value: false, detail: 'No mobile viewport meta tag' },
    structured: raw.jsonLdTypes.length
      ? { value: true, detail: raw.jsonLdTypes.slice(0, 6).join(', ') }
      : { value: false, detail: 'No JSON-LD structured data' },
    openGraph: raw.ogTags.length >= 3
      ? { value: true, detail: `${raw.ogTags.length} Open Graph tags` }
      : raw.ogTags.length > 0
        ? { value: 'partial', detail: `Only ${raw.ogTags.length} Open Graph tags` }
        : { value: false, detail: 'No Open Graph tags' },
    https: url.protocol === 'https:'
      ? { value: true, detail: 'HTTPS' }
      : { value: false, detail: 'Served over plain HTTP' },
    indexable: noindex
      ? { value: false, detail: 'Page is marked noindex' }
      : { value: true, detail: 'Indexable' },
    linkText:
      raw.links.total === 0 ? { value: true, detail: 'No links to check' }
        : raw.links.vague === 0 ? { value: true, detail: `${raw.links.total} links, all descriptive` }
          : raw.links.vague / raw.links.total < 0.1
            ? { value: 'partial', detail: `${raw.links.vague} vague link labels` }
            : { value: false, detail: `${raw.links.vague} of ${raw.links.total} links have vague text` },
    favicon: raw.favicon ? { value: true, detail: 'Declared' } : { value: false, detail: 'No favicon link' },
  };
}

/**
 * Load a visitor-supplied address with every guard in place: private addresses refused (before and
 * after connecting), bot walls and HTTP errors turned into plain messages. Shared by the full scan
 * and the image-description check.
 */
async function openGuarded(page, url, deadline) {
    // Defence in depth: every subresource request is re-checked, so a page that
    // asks the browser to fetch http://169.254.169.254/ gets nothing.
    await page.route('**/*', (route) => {
      const request = route.request();
      if (BLOCKED_RESOURCE_TYPES.has(request.resourceType())) return route.abort();
      if (!isAllowedHopSync(request.url())) return route.abort();
      return route.continue();
    });

    const remaining = Math.max(1000, deadline - Date.now());
    const response = await page.goto(url.href, {
      waitUntil: 'domcontentloaded',
      timeout: Math.min(config.scanner.navigationTimeoutMs, remaining),
    });

    if (!response) throw new ScanError('no_response', 'That site did not respond. Check the address and try again.');

    // Close the DNS-rebinding window: whatever DNS said before navigation, this
    // is the address the socket actually connected to.
    if (!config.security.allowPrivateTargets) {
      const peer = await response.serverAddr().catch(() => null);
      if (peer?.ipAddress && ipBlockReason(peer.ipAddress)) {
        throw new BlockedTargetError('That address cannot be checked.', 'private_address');
      }
    }

    const status = response.status();
    const headers = response.headers();
    if (status >= 400) {
      const wall = botWallReason({ headers, ...(await readWall(page)) });
      if (wall) throw botWallError(wall);
      if (status === 403 || status === 406 || status === 429) {
        throw new ScanError(
          'http_blocked',
          `That site answered HTTP ${status} to our scanner, which usually means its firewall blocks automated visitors. `
            + 'Contact us and we will run the audit from an allowlisted scanner.',
          { status: 422 },
        );
      }
      throw new ScanError(
        'http_error',
        `That page returned HTTP ${status}. Check the address and try again.`,
        { status: 400 },
      );
    }

    // Give client-rendered storefronts a chance to paint, but never exceed the
    // overall budget — many sites never reach networkidle because of trackers.
    await page.waitForLoadState('networkidle', { timeout: Math.min(6000, Math.max(500, deadline - Date.now())) })
      .catch(() => {});

    // A 200 challenge page that did not clear itself while we waited.
    const wall = botWallReason({ headers, ...(await readWall(page)) });
    if (wall) throw botWallError(wall);

  return { response, headers };
}

/**
 * Audit a single page. Assumes the URL has already passed validateScanTarget.
 */
async function auditPage(context, url, deadline, { robots = false } = {}) {
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && consoleErrors.length < 10) consoleErrors.push(msg.text().slice(0, 200));
  });

  try {
    // Inject axe-core before any navigation so it is present in the main frame
    // and in every child frame the page creates. Injecting after load would miss
    // iframes and would race against client-rendered storefronts.
    await page.addInitScript({ content: AXE_SOURCE });

    const { response, headers } = await openGuarded(page, url, deadline);
    const status = response.status();

    const seoRaw = await page.evaluate(extractSeo);

    // robots.txt, fetched from inside the page so the request goes through the same SSRF route guard as
    // everything else the page loads. Feeds the "Search and AI crawlers are allowed in" agent check.
    if (robots) {
      const res = await page.evaluate(async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 4000);
        try {
          const r = await fetch('/robots.txt', { credentials: 'omit', signal: ctl.signal });
          return { status: r.status, text: r.ok ? (await r.text()).slice(0, 100000) : '' };
        } catch { return null; } finally { clearTimeout(timer); }
      }).catch(() => null);
      seoRaw.robotsTxt = res
        ? { status: res.status, blocked: res.status === 200 ? robotsBlockedAgents(res.text) : [] }
        : { status: 0, blocked: [] };
      // Only whether /llms.txt is there, for a suggestion that never changes a score.
      seoRaw.llmsTxt = await page.evaluate(async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 3000);
        try {
          const r = await fetch('/llms.txt', { credentials: 'omit', signal: ctl.signal });
          return { status: r.status, html: /text\/html/i.test(r.headers.get('content-type') || '') };
        } catch { return null; } finally { clearTimeout(timer); }
      }).catch(() => null);
    }

    const axe = await page.evaluate(async (tags) => {
      /* global axe */
      // `resultTypes` is deliberately NOT set. It would cap non-listed types to a
      // single node entry, and the score's denominator is the number of elements
      // that PASSED — truncating passes would silently inflate every score.
      const result = await axe.run(document, {
        runOnly: { type: 'tag', values: tags },
        elementRef: false,
        selectors: true,
      });

      // `nodeCount` is the true population and drives scoring. `nodes` carries a
      // capped sample used only for display, so a page with 900 contrast errors
      // scores from 900 but ships three examples.
      const trim = (rules) => rules.map((r) => ({
        id: r.id, impact: r.impact, tags: r.tags, help: r.help,
        description: r.description, helpUrl: r.helpUrl,
        nodeCount: r.nodes.length,
        nodes: r.nodes.slice(0, 8).map((n) => ({
          target: n.target,
          html: (n.html || '').slice(0, 400),
          failureSummary: (n.failureSummary || '').slice(0, 400),
        })),
      }));

      return {
        violations: trim(result.violations),
        incomplete: trim(result.incomplete),
        // Pass node HTML is never displayed, so only the count crosses the bridge.
        passes: result.passes.map((r) => ({
          id: r.id, tags: r.tags, help: r.help, nodeCount: r.nodes.length, nodes: [],
        })),
        testEngine: result.testEngine,
      };
    }, AXE_TAGS);

    // Can a screen reader read the nutrition facts? Text only, no photos, so it adds milliseconds.
    const nutrition = await page.evaluate(extractNutrition).catch(() => null);

    return {
      url: page.url(),
      status,
      seoRaw,
      nutrition,
      violations: axe.violations,
      incomplete: axe.incomplete,
      passes: axe.passes,
      consoleErrors,
      testEngine: axe.testEngine,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

/* ------------------------------------------- image descriptions only --- */

/** Every image a shopper can meet on the page, with what is written for a screen reader. */
function extractImages() {
  const clean = (v) => (v || '').replace(/\s+/g, ' ').trim();
  return [...document.querySelectorAll('img')]
    .filter((img) => {
      // Images inside native media are fallback content, not the separate gallery thumbnails.
      if (img.closest('[aria-hidden="true"], noscript, template, video, audio')) return false;
      if (Number(img.getAttribute('width')) <= 2 && img.hasAttribute('width')) return false; // tracking pixels
      const style = getComputedStyle(img);
      return style.display !== 'none' && style.visibility !== 'hidden';
    })
    .map((img) => {
      const link = img.closest('a[href], button');
      return {
        src: img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || '',
        pixels: img.naturalWidth * img.naturalHeight,
        alt: img.getAttribute('alt'),
        label: clean(img.getAttribute('aria-label') || img.getAttribute('title')),
        inLink: !!link,
        linkName: link ? clean(link.textContent || link.getAttribute('aria-label') || link.getAttribute('title')) : '',
      };
    });
}

/** Read the home page and a few product pages, and report image descriptions and nothing else. */
export async function runAltCheck(rawUrl, { maxPages = config.scanner.maxPages } = {}) {
  const deadline = Date.now() + config.scanner.totalTimeoutMs;
  const { url } = await validateScanTarget(rawUrl);
  await acquireSlot();
  let context;
  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      userAgent: config.scanner.userAgent,
      extraHTTPHeaders: { 'X-Accessrank-Scanner': '1.0; +https://accessrank.ai/bot' },
      viewport: config.scanner.viewport,
      storageState: undefined,
      serviceWorkers: 'block',
      locale: 'en-US',
      reducedMotion: 'reduce',
    });
    context.setDefaultTimeout(config.scanner.navigationTimeoutMs);
    const previews = new Map();
    const read = async (target) => {
      const page = await context.newPage();
      try {
        const requests = watchImages(page);
        await openGuarded(page, target, deadline);
        const images = await page.evaluate(extractImages);
        const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
          .map((a) => a.href)
          .filter((href) => { try { return new URL(href).origin === location.origin; } catch { return false; } })
          .slice(0, 200));
        await addPreviews(context, requests, images, previews, deadline);
        return { url: page.url(), images, links };
      } finally {
        await page.close().catch(() => {});
      }
    };
    const first = await read(url);
    const pages = [first];
    const seen = new Set([stripHash(first.url)]);
    for (const next of pickCrawlTargets(first.links, seen, maxPages - 1)) {
      if (Date.now() > deadline - 8000) break;
      try {
        const { url: nextUrl } = await validateScanTarget(next);
        pages.push(await read(nextUrl));
      } catch (err) {
        log.debug('secondary page skipped', { err: err.message });
      }
    }
    return summarizeImages(pages, previews);
  } catch (err) {
    if (err instanceof BlockedTargetError || err instanceof ScanError) throw err;
    if (/net::ERR_NAME_NOT_RESOLVED/.test(err.message)) {
      throw new ScanError('dns_failure', "We couldn't find that domain. Check the spelling and try again.");
    }
    if (/Timeout|timeout/.test(err.message)) throw new ScanError('timeout', 'That site took too long to respond. Try again.');
    log.error('image check failed', { err: err.message });
    throw new ScanError('scan_failed', "We couldn't complete that check. Try again in a moment.", { status: 502, cause: err });
  } finally {
    if (context) await context.close().catch(() => {});
    releaseSlot();
  }
}

/* --------------------------------------------------------------- scan --- */

/**
 * Run a full audit.
 * @param {string} rawUrl visitor-supplied address
 * @returns {Promise<object>} normalized scan result ready to persist
 */
export async function runScan(rawUrl, { maxPages = config.scanner.maxPages } = {}) {
  const started = Date.now();
  const deadline = started + config.scanner.totalTimeoutMs;

  // Throws BlockedTargetError for anything private, non-HTTP or unresolvable.
  const { url } = await validateScanTarget(rawUrl);

  await acquireSlot();
  let context;
  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      userAgent: config.scanner.userAgent,
      // The browser identifies as Chrome (a "Bot" token in the UA is enough for many WordPress
      // hosts to answer 403); this header is how a site owner can still tell our scans apart.
      extraHTTPHeaders: { 'X-Accessrank-Scanner': '1.0; +https://accessrank.ai/bot' },
      viewport: config.scanner.viewport,
      // Never carry state between two visitors' scans.
      storageState: undefined,
      ignoreHTTPSErrors: false,
      javaScriptEnabled: true,
      bypassCSP: false,
      serviceWorkers: 'block',
      locale: 'en-US',
      // Judge the page in its settled state. Entrance animations (letters fading in, counters flipping) are
      // mid-flight when the audit runs and axe reports their half-faded glyphs as "needs review" on 1.4.3;
      // sites that honour reduced motion render their final state at once.
      reducedMotion: 'reduce',
    });
    context.setDefaultTimeout(config.scanner.navigationTimeoutMs);

    const first = await auditPage(context, url, deadline, { robots: true });
    const pages = [first];

    // Crawl a couple of additional internal pages so the report reflects the
    // storefront rather than just the homepage. Product and collection pages are
    // where alt-text and form-label failures actually live.
    const seen = new Set([stripHash(first.url)]);
    const queue = pickCrawlTargets(first.seoRaw.internalLinks ?? [], seen, maxPages - 1);

    for (const next of queue) {
      if (Date.now() > deadline - 8000) break;
      try {
        const { url: nextUrl } = await validateScanTarget(next);
        const result = await auditPage(context, nextUrl, deadline);
        pages.push(result);
        seen.add(stripHash(result.url));
      } catch (err) {
        log.debug('secondary page skipped', { err: err.message });
      }
    }

    const merged = mergeAxeResults(pages);
    const a11y = scoreAccessibility(merged);
    const seoSignals = buildSeoSignals(first.seoRaw, new URL(first.url));
    const seo = scoreSeo(seoSignals);
    const overall = scoreOverall(a11y.score, seo.score);
    const agent = agentReadiness(merged, first.seoRaw, seoSignals);
    const profile = first.seoRaw.profile ?? null;
    const placement = placeTier(profile);

    return {
      ok: true,
      requestedUrl: rawUrl,
      finalUrl: first.url,
      origin: new URL(first.url).origin,
      pagesScanned: pages.length,
      pageUrls: pages.map((p) => p.url),
      durationMs: Date.now() - started,
      engineVersion: ENGINE_VERSION,
      axeVersion: AXE_VERSION,
      scores: { overall, accessibility: a11y.score, seo: seo.score, agent: agent.score, band: band(overall) },
      accessibility: {
        ...a11y,
        issues: rankIssues(merged.violations),
        needsReview: rankIssues(merged.incomplete, 10),
      },
      seo: { ...seo, signals: seoSignals },
      agent,
      // A finding of its own: it never changes a score. Null when no food product page was opened.
      // Suggestions only: they never change a score either.
      aiTips: aiTips(pages, first.seoRaw.llmsTxt),
      nutrition: nutritionFinding(pages.map((p) => p.nutrition).filter(Boolean)),
      profile,
      placement,
      meta: {
        title: first.seoRaw.title,
        description: first.seoRaw.description,
        wordCount: first.seoRaw.wordCount,
        images: first.seoRaw.images,
      },
    };
  } catch (err) {
    if (err instanceof BlockedTargetError || err instanceof ScanError) throw err;
    if (/net::ERR_NAME_NOT_RESOLVED/.test(err.message)) {
      throw new ScanError('dns_failure', "We couldn't find that domain. Check the spelling and try again.");
    }
    if (/net::ERR_CERT|SSL/i.test(err.message)) {
      throw new ScanError('tls_error', "That site's security certificate could not be verified, so we stopped.");
    }
    if (/Timeout|timeout/.test(err.message)) {
      throw new ScanError('timeout', 'That site took too long to respond. Try again, or contact us for a full audit.');
    }
    log.error('scan failed', { err: err.message });
    throw new ScanError('scan_failed', "We couldn't complete that scan. Try again in a moment.", { status: 502, cause: err });
  } finally {
    if (context) await context.close().catch(() => {});
    releaseSlot();
  }
}

/**
 * Suggest a plan from the store profile. Mirrors the tier descriptions on the pricing page:
 * Starter is a stock theme with a handful of apps, Growth a customized theme with up to 15,
 * Enterprise a heavily customized theme with 15 or more. A specialist confirms the scope; this is
 * the first pass the signup page shows when a visitor chooses "Let the audit decide".
 */
export function placeTier(profile) {
  if (!profile) return null;
  const apps = profile.apps?.count ?? 0;
  const stock = profile.theme ? profile.theme.stock : null;
  const themeName = profile.theme?.name || '';
  const appsLine = apps === 0 ? 'no third-party apps detected' : apps === 1 ? '1 third-party app' : `${apps} third-party apps`;
  let tier;
  let themeLine;
  if (apps >= 15) {
    tier = 'enterprise';
    themeLine = stock ? `a theme-store theme${themeName ? ` (${themeName})` : ''} carrying a heavy app load` : 'a customized theme';
  } else if (stock === true && apps < 5) {
    tier = 'starter';
    themeLine = `a theme-store theme${themeName ? ` (${themeName})` : ''}`;
  } else {
    tier = 'growth';
    themeLine = stock === true ? `a theme-store theme${themeName ? ` (${themeName})` : ''}` : stock === false ? 'a custom theme' : 'a theme we could not identify from the outside';
  }
  const platformLine = { shopify: 'Shopify', woocommerce: 'WooCommerce', bigcommerce: 'BigCommerce', wordpress: 'WordPress' }[profile.platform] || 'a custom build';
  const overlays = Array.isArray(profile.overlays) ? profile.overlays : [];
  return {
    tier,
    label: tier.charAt(0).toUpperCase() + tier.slice(1),
    reason: `${platformLine}, ${themeLine}, ${appsLine}.`,
    overlays,
    overlayNote: overlays.length ? `${overlays.join(' and ')} accessibility overlay detected.` : null,
    confidence: profile.platform === 'shopify' && profile.theme ? 'high' : 'low',
  };
}

const stripHash = (href) => { try { const u = new URL(href); u.hash = ''; return u.href; } catch { return href; } };

/**
 * Choose which extra pages to crawl. Prefers a product and a collection page,
 * because that is where a storefront's real accessibility debt sits.
 */
function pickCrawlTargets(links, seen, limit) {
  if (limit <= 0) return [];
  const priority = [/\/products?\//i, /\/collections?\//i, /\/shop/i, /\/category/i, /\/cart/i, /\/contact/i];
  const cleaned = [...new Set(links.map(stripHash))].filter((href) => !seen.has(href));
  // A gift card or a T-shirt says little about the store's products, so any other product page goes first.
  const aside = (href) => (/\/products?\/[^/]*(gift|e-?card|shirt|hoodie|tote|hat|sticker|merch|sample)/i.test(href) ? 1 : 0);

  const ranked = cleaned
    .map((href) => ({ href, rank: priority.findIndex((re) => re.test(href)) }))
    .sort((a, b) => {
      const ar = a.rank === -1 ? 99 : a.rank;
      const br = b.rank === -1 ? 99 : b.rank;
      if (ar !== br) return ar - br;
      if (aside(a.href) !== aside(b.href)) return aside(a.href) - aside(b.href);
      return a.href.length - b.href.length;
    });

  return ranked.slice(0, limit).map((r) => r.href);
}

export { AXE_VERSION, ENGINE_VERSION, closeBrowser };
export default { runScan, closeBrowser, AXE_VERSION };
