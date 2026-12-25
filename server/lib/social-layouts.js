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
};

export const FIELD_LIMITS = {
  kicker: 40, headline: 140, body: 280, footer: 60, stat: 12, statLabel: 120, band: 14, bandLabel: 100,
  source: 160, badLabel: 30, bad: 90, goodLabel: 30, good: 90, quote: 220, attribution: 120, facts: 300,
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
  return out;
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
export async function toJpeg(data, contentType) {
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    await page.setContent('<!doctype html><canvas></canvas>');
    const base64 = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const scale = Math.min(1, 1920 / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.querySelector('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const g = canvas.getContext('2d');
      g.fillStyle = '#FFFFFF';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.93).split(',')[1];
    }, `data:${contentType};base64,${Buffer.from(data).toString('base64')}`);
    return Buffer.from(base64, 'base64');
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

export default { FORMATS, THEMES, LAYOUTS, cleanDesign, renderDesignHtml, renderDesignPng, toJpeg, imagesToPdf };
