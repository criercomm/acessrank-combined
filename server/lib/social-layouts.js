import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBrowser } from './browser.js';

/**
 * The content builder's layouts: one design, rendered at every platform size.
 *
 * A design is plain data ({ layout, theme, kicker, headline, ... }). renderDesignHtml turns it into a
 * self-contained page at one format; renderDesignPng screenshots that page in the shared Chromium.
 * Type is set with the same Space Grotesk + Inter pairing as the Month 1 designs, embedded so a
 * render never depends on the network. Long headlines shrink until they fit the frame.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(__dirname, '..', 'assets', 'social');

export const FORMATS = {
  square: { width: 1200, height: 1200, label: 'Square 1200 × 1200', use: 'LinkedIn, Facebook' },
  portrait: { width: 1080, height: 1350, label: 'Portrait 1080 × 1350', use: 'Instagram feed, LinkedIn carousel' },
  story: { width: 1080, height: 1920, label: 'Story 1080 × 1920', use: 'Instagram Story' },
  landscape: { width: 1600, height: 900, label: 'Landscape 1600 × 900', use: 'X' },
};

export const THEMES = {
  navy: { bg: '#16182B', text: '#FFFFFF', muted: '#C9CCE0', accent: '#FDC83A', band: '#262A4D', bandText: '#FFFFFF', bandAccent: '#FDC83A', rule: 'rgba(255,255,255,0.18)' },
  blue: { bg: '#3156B0', text: '#FFFFFF', muted: '#E1E7F8', accent: '#FDC83A', band: '#16182B', bandText: '#FFFFFF', bandAccent: '#FDC83A', rule: 'rgba(255,255,255,0.25)' },
  light: { bg: '#F7F7F7', text: '#16182B', muted: '#3D4157', accent: '#3156B0', band: '#16182B', bandText: '#FFFFFF', bandAccent: '#FDC83A', rule: 'rgba(22,24,43,0.15)' },
  yellow: { bg: '#FDC83A', text: '#16182B', muted: '#2B2E45', accent: '#16182B', band: '#16182B', bandText: '#FFFFFF', bandAccent: '#FDC83A', rule: 'rgba(22,24,43,0.2)' },
};

/** Fields each layout uses, in the order the builder shows them. */
export const LAYOUTS = {
  headline: { label: 'Headline', fields: ['kicker', 'headline', 'body', 'footer', 'imageId'] },
  stat: { label: 'Big number', fields: ['kicker', 'stat', 'statLabel', 'band', 'bandLabel', 'source', 'footer'] },
  compare: { label: 'Compare two things', fields: ['kicker', 'headline', 'badLabel', 'bad', 'goodLabel', 'good', 'footer'] },
  quote: { label: 'Owner quote', fields: ['kicker', 'quote', 'attribution', 'facts', 'source', 'footer'] },
  photo: { label: 'Photo with caption', fields: ['kicker', 'headline', 'body', 'imageId', 'footer'] },
  ad: { label: 'Ad', fields: ['kicker', 'headline', 'body', 'source', 'button', 'imageId'] },
};

export const FIELD_LIMITS = {
  kicker: 40, headline: 140, body: 280, footer: 60, stat: 12, statLabel: 120, band: 14, bandLabel: 100,
  source: 160, badLabel: 30, bad: 90, goodLabel: 30, good: 90, quote: 220, attribution: 120, facts: 300, button: 60,
};

let fontCss = null;
function fonts() {
  if (fontCss) return fontCss;
  const b64 = (file) => fs.readFileSync(path.join(ASSETS, file)).toString('base64');
  fontCss = `
@font-face{font-family:'SG';font-weight:500;src:url(data:font/woff2;base64,${b64('space-grotesk-500.woff2')}) format('woff2')}
@font-face{font-family:'SG';font-weight:700;src:url(data:font/woff2;base64,${b64('space-grotesk-700.woff2')}) format('woff2')}
@font-face{font-family:'IN';font-weight:100 900;src:url(data:font/woff2;base64,${b64('inter.woff2')}) format('woff2')}`;
  return fontCss;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Raise this when the drawing of a layout changes. It is saved with each design, so pressing
 * "Save designs" on an older post renders it again with the new layout.
 * 2: Story designs start below Instagram's own header; wide numbers shrink to fit.
 * 3: Carousel sizes (square, portrait) keep a clear strip at each side for the platforms' arrows.
 */
const DESIGN_REV = 3;

/** Normalize what the builder sends: known layout and theme, strings only, trimmed to their limits. */
export function cleanDesign(raw = {}) {
  const layout = LAYOUTS[raw.layout] ? raw.layout : 'headline';
  const theme = THEMES[raw.theme] ? raw.theme : 'navy';
  const out = { layout, theme, rev: DESIGN_REV };
  for (const field of Object.keys(FIELD_LIMITS)) {
    if (raw[field] === undefined || raw[field] === null) continue;
    out[field] = String(raw[field]).replace(/\r/g, '').slice(0, FIELD_LIMITS[field]).trim();
  }
  if (typeof raw.imageId === 'string' && /^[0-9a-f-]{36}$/i.test(raw.imageId)) out.imageId = raw.imageId;
  if (layout === 'ad') { const ad = cleanAd(raw.ad); if (ad) out.ad = ad; }
  return out;
}

/* --------------------------------------------------------------- ads --- */

/**
 * An ad is words over a picture. Where they go is data, one entry per size, so the team edits only the
 * words. `imageId` in an entry is a finished background for that size (the picture with its panels, and
 * no words). Without one, the design's own photo is placed in `photo` and the rest is the panel color.
 *
 *   { imageId?, photo?: [x, y, w, h], headline | body | kicker | source: { x, y, w, h, size, color },
 *     logo: { x, y, h, color }, button: { x, y, h, size, align, max } }
 *
 * An ad with neither is words alone on a color theme (renderCopyAdHtml).
 * Text shrinks to stay inside its box. A button hangs from its left or right edge and is as wide as its words.
 */
const AD_TEXT = ['kicker', 'headline', 'body', 'source'];
const NAVY = '#16182B'; const WHITE = '#FFFFFF'; const YELLOW = '#FDC83A';
const AD_DEFAULT = {
  square: { photo: [480, 0, 720, 1034], kicker: { x: 56, y: 60, w: 390, h: 32, size: 24, color: YELLOW }, headline: { x: 56, y: 104, w: 396, h: 440, size: 76, color: WHITE }, body: { x: 56, y: 570, w: 390, h: 380, size: 29, color: WHITE }, source: { x: 56, y: 970, w: 390, h: 50, size: 18, color: WHITE }, logo: { x: 56, y: 1089, h: 56, color: WHITE }, button: { x: 1144, y: 1081, h: 72, size: 31, align: 'right', max: 700 } },
  portrait: { photo: [0, 0, 1080, 790], kicker: { x: 56, y: 822, w: 968, h: 32, size: 24, color: YELLOW }, headline: { x: 56, y: 858, w: 968, h: 190, size: 84, color: WHITE }, body: { x: 56, y: 1066, w: 968, h: 140, size: 33, color: WHITE }, source: { x: 56, y: 1212, w: 968, h: 26, size: 18, color: WHITE }, logo: { x: 56, y: 1264, h: 52, color: WHITE }, button: { x: 1024, y: 1255, h: 68, size: 30, align: 'right', max: 620 } },
  story: { photo: [0, 0, 1080, 1040], kicker: { x: 56, y: 1076, w: 968, h: 34, size: 26, color: YELLOW }, headline: { x: 56, y: 1116, w: 968, h: 220, size: 96, color: WHITE }, body: { x: 56, y: 1360, w: 968, h: 170, size: 38, color: WHITE }, source: { x: 56, y: 1536, w: 968, h: 26, size: 20, color: WHITE }, logo: { x: 56, y: 1588, h: 52, color: WHITE }, button: { x: 1024, y: 1580, h: 68, size: 30, align: 'right', max: 620 } },
  landscape: { photo: [760, 0, 840, 900], kicker: { x: 70, y: 54, w: 620, h: 32, size: 24, color: YELLOW }, headline: { x: 70, y: 92, w: 640, h: 370, size: 92, color: WHITE }, body: { x: 70, y: 488, w: 600, h: 150, size: 31, color: WHITE }, source: { x: 70, y: 646, w: 600, h: 26, size: 18, color: WHITE }, logo: { x: 70, y: 690, h: 54, color: WHITE }, button: { x: 70, y: 768, h: 64, size: 29, align: 'left', max: 620 } },
};

function cleanAd(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  const num = (v, max) => (Number.isFinite(+v) ? Math.max(0, Math.min(max, Math.round(+v))) : 0);
  const color = (v) => (/^#[0-9a-f]{6}$/i.test(v) ? v : WHITE);
  for (const [key, f] of Object.entries(FORMATS)) {
    const a = raw[key];
    if (!a || typeof a !== 'object') continue;
    const o = {};
    if (/^[0-9a-f-]{36}$/i.test(String(a.imageId ?? ''))) o.imageId = String(a.imageId);
    for (const k of AD_TEXT) if (a[k]) o[k] = { x: num(a[k].x, f.width), y: num(a[k].y, f.height), w: num(a[k].w, f.width), h: num(a[k].h, f.height), size: num(a[k].size, 300), color: color(a[k].color) };
    if (a.logo) o.logo = { x: num(a.logo.x, f.width), y: num(a.logo.y, f.height), h: num(a.logo.h, 300), color: color(a.logo.color) };
    if (a.button) o.button = { x: num(a.button.x, f.width), y: num(a.button.y, f.height), h: num(a.button.h, 300), size: num(a.button.size, 120), align: a.button.align === 'right' ? 'right' : 'left', max: num(a.button.max, f.width) || f.width };
    out[key] = o;
  }
  return Object.keys(out).length ? out : null;
}

/** The picture a design needs at one size: an ad's own background for that size, or the photo it names. */
export function imageIdFor(design, format) {
  return (design.layout === 'ad' && design.ad?.[format]?.imageId) || design.imageId || null;
}

// **Words between double stars** are bold in the copy. A bold label ("**Access:**") also takes the accent color.
const rich = (s) => lines(s).replace(/\*\*(.+?)\*\*/g, (m, w) => (w.endsWith(':') ? `<b class="label">${w}</b>` : `<b>${w}</b>`));

// Each typed line is its own block, so a line that wraps does not leave one word alone.
const spans = (html) => html.split('<br>').map((l) => `<span>${l}</span>`).join('');

/** An ad with no photo: the words fill the panel, on one of the four color themes. */
function renderCopyAdHtml(d, format) {
  const f = FORMATS[format];
  const t = THEMES[d.theme];
  const onYellow = d.theme === 'yellow';
  const v = { square: { pad: 84, top: 84, foot: 72, max: 100, body: 40 }, portrait: { pad: 84, top: 84, foot: 80, max: 106, body: 42 }, story: { pad: 84, top: 270, foot: 330, max: 104, body: 44 }, landscape: { pad: 90, top: 66, foot: 56, max: 98, body: 36 } }[format];
  // A button that ends in an arrow is drawn as an underlined link; any other is a solid button.
  const link = /\s*(→|->)$/.test(d.button || '');
  const word = (d.button || '').replace(/\s*(→|->)$/, '');
  const button = !word ? '' : link
    ? `<div class="cta link"><span>${esc(word)}</span><svg width="44" height="36" viewBox="0 0 44 36"><path d="M3 18 H39 M25 4 L39 18 L25 32" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`
    : `<div class="cta solid">${esc(word)}</div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${fonts()}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${f.width}px;height:${f.height}px;overflow:hidden}
body{display:flex;flex-direction:column;background:${t.bg};color:${t.text};padding:${v.top}px ${v.pad}px ${v.foot}px;font-family:'SG',sans-serif;-webkit-font-smoothing:antialiased}
.kicker{font-size:27px;line-height:1.2;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${t.accent};flex:none}
.mid{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;padding:36px 0;overflow:hidden}
h1{font-size:${v.max}px;line-height:1.06;font-weight:700;letter-spacing:-0.02em}h1 span{display:block;text-wrap:balance}
.body{font:500 ${v.body}px/1.36 'IN',sans-serif;color:${t.muted};margin-top:40px}.body span{display:block;min-height:.68em;text-wrap:pretty}
.body b{font-weight:700;color:${t.text}}.body b.label{color:${t.accent}}
.source{font:500 27px/1.3 'IN',sans-serif;color:${t.muted};margin-top:36px}
.foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:30px;border-top:2px solid ${t.rule};padding-top:38px}
.logo{display:flex;align-items:center;gap:17px;font-size:39px;font-weight:700;white-space:nowrap}
.cta{flex:none;white-space:nowrap;font-weight:700}
.cta.link{display:flex;align-items:center;gap:18px;font-size:38px}.cta.link span{border-bottom:4px solid currentColor;padding-bottom:3px;line-height:1.15}
.cta.solid{font-size:30px;line-height:66px;padding:0 24px;border-radius:8px;background:${onYellow ? NAVY : YELLOW};color:${onYellow ? YELLOW : NAVY}}
</style></head><body>${d.kicker ? `<div class="kicker">${esc(d.kicker)}</div>` : ''}
<div class="mid">${d.headline ? `<h1>${spans(lines(d.headline))}</h1>` : ''}${d.body ? `<p class="body">${spans(rich(d.body))}</p>` : ''}${d.source ? `<p class="source">${lines(d.source)}</p>` : ''}</div>
<div class="foot"><div class="logo"><svg width="68" height="68" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="${onYellow ? NAVY : YELLOW}"/><path d="M8.5 16.5 L14 22 L23.5 10.5" fill="none" stroke="${onYellow ? YELLOW : NAVY}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>Accessrank</div>${button}</div>
<script>
window.__fit=function(){var n=0,m=document.querySelector('.mid'),h=document.querySelector('h1'),b=document.querySelector('.body'),c=document.querySelector('.cta'),k=0;
function px(e){return parseFloat(getComputedStyle(e).fontSize)}
function over(){return m.scrollHeight>m.clientHeight+1||m.scrollWidth>m.clientWidth+1}
while(over()&&k++<120){if(h&&(!b||px(h)>px(b)*1.7))h.style.fontSize=px(h)-2+'px';else if(b){b.style.fontSize=px(b)-1+'px'}else break;n++;}
k=0;while(c&&document.querySelector('.foot').scrollWidth>document.querySelector('.foot').clientWidth&&k++<40){c.style.fontSize=px(c)-1+'px';n++;}
document.body.setAttribute('data-fitted',String(n));};
</script></body></html>`;
}

function renderAdHtml(d, format, image) {
  if (!image?.data && !d.ad?.[format]?.imageId) return renderCopyAdHtml(d, format);
  const f = FORMATS[format] ?? FORMATS.square;
  const own = d.ad?.[format];
  const spec = own?.imageId ? own : { ...AD_DEFAULT[format], ...(own ?? {}) };
  const src = image?.data ? `data:${image.contentType};base64,${Buffer.from(image.data).toString('base64')}` : '';
  const [px, py, pw, ph] = own?.imageId ? [0, 0, f.width, f.height] : spec.photo;
  const pic = src ? `<img class="pic" src="${src}" alt="" style="left:${px}px;top:${py}px;width:${pw}px;height:${ph}px">` : '';
  const text = AD_TEXT.map((k) => (d[k] && spec[k]
    ? `<div class="t ${k}" style="left:${spec[k].x}px;top:${spec[k].y}px;width:${spec[k].w}px;height:${spec[k].h}px;font-size:${spec[k].size}px;color:${spec[k].color}"><p>${k === 'body' ? rich(d[k]) : lines(d[k])}</p></div>` : '')).join('');
  const L = spec.logo;
  const logo = L ? `<div class="logo" style="left:${L.x}px;top:${L.y}px;height:${L.h}px;font-size:${(L.h * 0.82).toFixed(1)}px;gap:${Math.round(L.h * 0.27)}px;color:${L.color}"><svg width="${L.h}" height="${L.h}" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="${YELLOW}"/><path d="M8.5 16.5 L14 22 L23.5 10.5" fill="none" stroke="${NAVY}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>Accessrank</div>` : '';
  const b = spec.button;
  const button = b && d.button ? `<div class="btn" style="${b.align === 'right' ? `right:${f.width - b.x}px` : `left:${b.x}px`};top:${b.y}px;height:${b.h}px;font-size:${b.size}px;max-width:${b.max}px;padding:0 ${Math.round(b.size * 0.85)}px">${esc(d.button)}</div>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><style>${fonts()}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${f.width}px;height:${f.height}px;overflow:hidden}
body{position:relative;background:${NAVY};font-family:'SG',sans-serif;font-weight:500;-webkit-font-smoothing:antialiased}
.pic{position:absolute;display:block;object-fit:cover}
.t{position:absolute;overflow:hidden;line-height:1.36}
.headline{font-weight:700;line-height:1.06;letter-spacing:-0.02em}.body b{font-weight:700}
.kicker{font-weight:700;letter-spacing:.1em;text-transform:uppercase;line-height:1.2}
.logo{position:absolute;display:flex;align-items:center;font-weight:700;line-height:1;letter-spacing:-0.01em;white-space:nowrap}
.btn{position:absolute;display:flex;align-items:center;justify-content:center;border-radius:8px;background:${YELLOW};color:${NAVY};font-weight:700;white-space:nowrap;overflow:hidden}
</style></head><body>${pic}${text}${logo}${button}
<script>
window.__fit=function(){var n=0;function small(e){e.style.fontSize=(parseFloat(getComputedStyle(e).fontSize)*0.97)+'px';}
[].forEach.call(document.querySelectorAll('.t'),function(e){var k=0;while((e.scrollHeight>e.clientHeight+Math.ceil(parseFloat(getComputedStyle(e).fontSize)*0.12)||e.scrollWidth>e.clientWidth+1)&&k++<80){small(e);n++;}});
var b=document.querySelector('.btn'),j=0;while(b&&b.scrollWidth>b.clientWidth&&j++<60){small(b);n++;}
document.body.setAttribute('data-fitted',String(n));};
</script></body></html>`;
}

function mark(u, t) {
  const s = Math.round(64 * u);
  // On the yellow theme a yellow box would vanish into the background, so the mark flips: yellow check in a dark box.
  const onYellow = t.bg === '#FDC83A';
  const box = onYellow ? '#16182B' : '#FDC83A';
  const tick = onYellow ? '#FDC83A' : '#16182B';
  return `<div class="brand"><svg width="${s}" height="${s}" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="${box}"/><path d="M8.5 16.5 L14 22 L23.5 10.5" fill="none" stroke="${tick}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg><span style="color:${t.text}">Accessrank</span></div>`;
}

const lines = (text) => esc(text).replace(/\n/g, '<br>');

/**
 * The page for one design at one format. `image` is { contentType, data } for a photo the
 * design references, or null.
 */
export function renderDesignHtml(rawDesign, format = 'square', { image = null } = {}) {
  const d = cleanDesign(rawDesign);
  if (d.layout === 'ad') return renderAdHtml(d, FORMATS[format] ? format : 'square', image);
  const f = FORMATS[format] ?? FORMATS.square;
  const t = THEMES[d.theme];
  const W = f.width; const H = f.height;
  const u = (Math.min(W, H) / 1000) * (format === 'story' ? 1.22 : 1);
  const pad = Math.round((format === 'story' ? 96 : 80) * u);
  // LinkedIn and Instagram lay prev/next arrows over the left and right edges of a carousel on desktop,
  // so square and portrait slides keep about 11% of the width clear at each side.
  const padX = format === 'square' || format === 'portrait' ? Math.round(W * 0.11) : pad;
  // Instagram lays the account name and progress bar over the top of a Story, about 250px at this size.
  const padTop = format === 'story' ? 250 : pad;
  const tall = H / W;
  const img = image?.data ? `data:${image.contentType};base64,${Buffer.from(image.data).toString('base64')}` : '';
  const footer = d.footer ?? 'accessrank.ai';
  const head = `<div class="top">${d.kicker ? `<span class="kicker">${esc(d.kicker)}</span>` : '<span></span>'}${mark(u, t)}</div>`;
  const foot = `<div class="foot"><span>${esc(d.source && d.layout !== 'stat' && d.layout !== 'quote' ? d.source : '')}</span><span class="url">${esc(footer)}</span></div>`;

  let main = '';
  if (d.layout === 'stat') {
    main = `<div class="fit">
      <div class="stat">${esc(d.stat || '')}</div>
      <p class="stat-label">${lines(d.statLabel || '')}</p>
      ${d.band || d.bandLabel ? `<div class="band"><span class="band-num">${esc(d.band || '')}</span><span class="band-label">${lines(d.bandLabel || '')}</span></div>` : ''}
    </div>`;
  } else if (d.layout === 'compare') {
    main = `<div class="fit">
      <h1 class="hl">${lines(d.headline || '')}</h1>
      <div class="cmp">
        <div class="cmp-row bad"><span class="cmp-icon">✕</span><div><p class="cmp-label">${esc(d.badLabel || '')}</p><p class="cmp-text">${lines(d.bad || '')}</p></div></div>
        <div class="cmp-row good"><span class="cmp-icon">✓</span><div><p class="cmp-label">${esc(d.goodLabel || '')}</p><p class="cmp-text">${lines(d.good || '')}</p></div></div>
      </div>
    </div>`;
  } else if (d.layout === 'quote') {
    const facts = (d.facts || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 3);
    main = `<div class="fit">
      <div class="qmark">“</div>
      <p class="quote">${lines(d.quote || '')}</p>
      ${d.attribution ? `<p class="attr">${esc(d.attribution)}</p>` : ''}
      ${facts.length ? `<ol class="facts">${facts.map((x, i) => `<li><span>${i + 1}</span>${esc(x)}</li>`).join('')}</ol>` : ''}
    </div>`;
  } else if (d.layout === 'photo') {
    main = `<div class="fit photo-text">
      <h1 class="hl">${lines(d.headline || '')}</h1>
      ${d.body ? `<p class="body">${lines(d.body)}</p>` : ''}
    </div>`;
  } else {
    main = `<div class="fit">
      <h1 class="hl">${lines(d.headline || '')}</h1>
      ${d.body ? `<p class="body">${lines(d.body)}</p>` : ''}
    </div>`;
  }

  const photoBlock = img && (d.layout === 'photo' || d.layout === 'headline')
    ? `<div class="photo" style="background-image:url('${img}')"></div>` : '';
  const sourceLine = (d.layout === 'stat' || d.layout === 'quote') && d.source ? `<p class="src">${esc(d.source)}</p>` : '';
  // Headline size starts from the frame and the length of the line, then the fit script trims it.
  const hlLen = (d.headline || d.quote || '').length || 20;
  const startHl = Math.round(Math.max(56, Math.min(132, 2600 / Math.sqrt(hlLen + 20))) * u * (d.layout === 'photo' ? 0.75 : 1));

  return `<!doctype html><html><head><meta charset="utf-8"><style>${fonts()}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${W}px;height:${H}px;overflow:hidden}
body{background:${t.bg};color:${t.text};font-family:'IN',sans-serif;-webkit-font-smoothing:antialiased}
.frame{position:absolute;inset:0;display:flex;flex-direction:column;padding:${padTop}px ${padX}px ${pad}px;gap:${Math.round(40 * u)}px}
.top{display:flex;justify-content:space-between;align-items:center;gap:${Math.round(24 * u)}px}
.kicker{font-family:'SG';font-weight:700;font-size:${Math.round(28 * u)}px;letter-spacing:${(0.12 * 28 * u).toFixed(1)}px;color:${t.accent};text-transform:uppercase}
.brand{display:flex;align-items:center;gap:${Math.round(16 * u)}px;font-family:'SG';font-weight:700;font-size:${Math.round(34 * u)}px}
.mid{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;overflow:hidden}
.fit{display:flex;flex-direction:column;gap:${Math.round(28 * u)}px}
.hl{font-family:'SG';font-weight:700;font-size:${startHl}px;line-height:1.04;letter-spacing:-0.02em}
.body{font-size:${Math.round(40 * u)}px;line-height:1.35;color:${t.muted};max-width:${Math.round(W * 0.88)}px}
.stat{font-family:'SG';font-weight:700;font-size:${Math.round((tall > 1.2 ? 300 : 250) * u)}px;line-height:0.9;letter-spacing:-0.04em;color:${t.accent}}
.stat-label{font-family:'SG';font-weight:700;font-size:${Math.round(58 * u)}px;line-height:1.12}
.band{display:flex;align-items:center;gap:${Math.round(36 * u)}px;background:${t.band};color:${t.bandText};border-radius:${Math.round(24 * u)}px;padding:${Math.round(36 * u)}px ${Math.round(44 * u)}px;margin-top:${Math.round(12 * u)}px}
.band-num{font-family:'SG';font-weight:700;font-size:${Math.round(104 * u)}px;line-height:1;color:${t.bandAccent};white-space:nowrap}
.band-label{font-size:${Math.round(38 * u)}px;line-height:1.25;font-weight:500}
.cmp{display:flex;flex-direction:column;gap:${Math.round(22 * u)}px}
.cmp-row{display:flex;gap:${Math.round(28 * u)}px;align-items:flex-start;border-radius:${Math.round(22 * u)}px;padding:${Math.round(30 * u)}px ${Math.round(36 * u)}px}
.cmp-row.bad{background:${t.rule}}
.cmp-row.good{background:${t.band};color:${t.bandText}}
.cmp-icon{font-family:'SG';font-weight:700;font-size:${Math.round(56 * u)}px;line-height:1;width:${Math.round(56 * u)}px;text-align:center}
.cmp-row.good .cmp-icon{color:${t.bandAccent}}
.cmp-label{font-family:'SG';font-weight:700;font-size:${Math.round(26 * u)}px;letter-spacing:0.08em;text-transform:uppercase;opacity:.8;margin-bottom:${Math.round(8 * u)}px}
.cmp-text{font-size:${Math.round(42 * u)}px;line-height:1.25;font-weight:600}
.qmark{font-family:'SG';font-weight:700;font-size:${Math.round(180 * u)}px;line-height:.6;color:${t.accent};height:${Math.round(90 * u)}px}
.quote{font-family:'SG';font-weight:700;font-size:${startHl}px;line-height:1.08;letter-spacing:-0.015em}
.attr{font-size:${Math.round(30 * u)}px;color:${t.muted}}
.facts{list-style:none;display:flex;flex-direction:column;gap:${Math.round(14 * u)}px;margin-top:${Math.round(10 * u)}px}
.facts li{display:flex;gap:${Math.round(20 * u)}px;font-size:${Math.round(34 * u)}px;line-height:1.3;align-items:baseline}
.facts li span{font-family:'SG';font-weight:700;color:${t.accent};min-width:${Math.round(30 * u)}px}
.src{font-size:${Math.round(24 * u)}px;color:${t.muted};line-height:1.35}
.foot{display:flex;justify-content:space-between;align-items:flex-end;gap:${Math.round(30 * u)}px;font-size:${Math.round(24 * u)}px;color:${t.muted};border-top:${Math.max(1, Math.round(2 * u))}px solid ${t.rule};padding-top:${Math.round(24 * u)}px}
.foot .url{font-family:'SG';font-weight:700;font-size:${Math.round(30 * u)}px;color:${t.text};white-space:nowrap}
.photo{border-radius:${Math.round(24 * u)}px;background-size:cover;background-position:center;flex:${d.layout === 'photo' ? '1.3' : '1'};min-height:0}
</style></head><body><div class="frame">${head}${photoBlock}<div class="mid">${main}</div>${sourceLine}${foot}</div>
<script>
window.__fit=function(){var mid=document.querySelector('.mid');var els=[].slice.call(document.querySelectorAll('.hl,.quote,.body,.stat,.stat-label,.cmp-text,.facts li,.band-num,.band-label'));
var st=document.querySelector('.stat'),g=0;while(st&&st.scrollWidth>st.clientWidth&&g++<40){st.style.fontSize=(parseFloat(getComputedStyle(st).fontSize)*0.97)+'px';}
var bd=document.querySelector('.band'),bn=document.querySelector('.band-num'),bl=document.querySelector('.band-label'),k=0;
while(bd&&bl.getBoundingClientRect().right>bd.getBoundingClientRect().right-parseFloat(getComputedStyle(bd).paddingRight)+1&&k++<40){bn.style.fontSize=(parseFloat(getComputedStyle(bn).fontSize)*0.97)+'px';}
var guard=0;function over(){return mid.scrollHeight>mid.clientHeight+1;}
while(over()&&guard<60){els.forEach(function(e){var s=parseFloat(getComputedStyle(e).fontSize);e.style.fontSize=(s*0.95)+'px';});guard++;}
document.body.setAttribute('data-fitted',String(guard));};
</script></body></html>`;
}

/** Render one design to PNG at one format. */
export async function renderDesignPng(design, format = 'square', options = {}) {
  const f = FORMATS[format] ?? FORMATS.square;
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: f.width, height: f.height }, deviceScaleFactor: 1, javaScriptEnabled: true });
  try {
    const page = await context.newPage();
    // Nothing in a design page loads from the network; refuse anything that tries.
    await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    await page.setContent(renderDesignHtml(design, format, options), { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready.then(() => { if (window.__fit) window.__fit(); }));
    const png = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: f.width, height: f.height } });
    return { png, width: f.width, height: f.height };
  } finally {
    await context.close().catch(() => {});
  }
}

/** The same picture as a JPEG on white, at its own size (longest side capped at 1920). Instagram only takes JPEG. */
export async function toJpeg(data, contentType, { max = 1920, quality = 0.93 } = {}) {
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    await page.setContent('<!doctype html><canvas></canvas>');
    const base64 = await page.evaluate(async ({ src, max, quality }) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.querySelector('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const g = canvas.getContext('2d');
      g.fillStyle = '#FFFFFF';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', quality).split(',')[1];
    }, { src: `data:${contentType};base64,${Buffer.from(data).toString('base64')}`, max, quality });
    return Buffer.from(base64, 'base64');
  } finally {
    await context.close().catch(() => {});
  }
}

/** Past this many bytes, a flat PNG or WebP is worth saving as a JPEG even at a sensible size. */
const HEAVY = 300 * 1024;

/**
 * An uploaded picture at the size social needs: nothing over `max` on its longest side, and a JPEG unless
 * part of it is transparent. Returns null when the file is already right, or would not get much smaller.
 */
export async function slimImage(data, contentType, { max = 1920, quality = 0.93 } = {}) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(contentType)) return null; // a GIF may be animated
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    await page.setContent('<!doctype html><canvas></canvas>');
    const out = await page.evaluate(async ({ src, max, quality, jpeg, heavy }) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      if (scale === 1 && (jpeg || !heavy)) return null;
      const canvas = document.querySelector('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const g = canvas.getContext('2d', { willReadFrequently: true });
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      let clear = false;
      if (!jpeg) {
        const px = g.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 3; i < px.length; i += 4) if (px[i] < 250) { clear = true; break; }
      }
      const type = clear ? 'image/png' : 'image/jpeg';
      return { type, base64: canvas.toDataURL(type, quality).split(',')[1] };
    }, { src: `data:${contentType};base64,${Buffer.from(data).toString('base64')}`, max, quality, jpeg: contentType === 'image/jpeg', heavy: data.length > HEAVY });
    if (!out) return null;
    const slim = Buffer.from(out.base64, 'base64');
    return slim.length < data.length * 0.9 ? { data: slim, contentType: out.type } : null;
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Images as a PDF, one per page: what LinkedIn needs for a swipe carousel. Every page takes the first
 * image's shape. The PDF is tagged, so each page's alt text goes with it.
 */
export async function imagesToPdf(images, title) {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1200, height: 1200 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${
      images.map((m, i) => `<div><img src="data:${m.contentType};base64,${m.data.toString('base64')}" alt="${esc(m.alt || `Page ${i + 1}`)}"></div>`).join('')}</body></html>`, { waitUntil: 'load' });
    const { width, height } = await page.evaluate(async () => {
      await Promise.all([...document.images].map((img) => img.decode()));
      const first = document.images[0];
      return { width: 1080, height: Math.round(1080 * first.naturalHeight / first.naturalWidth) };
    });
    await page.addStyleTag({ content: `@page{size:${width}px ${height}px;margin:0}html,body{margin:0}div{width:${width}px;height:${height}px;overflow:hidden;break-after:page}div:last-child{break-after:auto}img{display:block;width:100%;height:100%;object-fit:contain}` });
    return await page.pdf({ width: `${width}px`, height: `${height}px`, printBackground: true, preferCSSPageSize: true, tagged: true });
  } finally {
    await context.close().catch(() => {});
  }
}

export default { FORMATS, THEMES, LAYOUTS, imageIdFor, cleanDesign, renderDesignHtml, renderDesignPng, toJpeg, slimImage, imagesToPdf };
