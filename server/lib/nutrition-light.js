/**
 * The free checker's light nutrition look.
 *
 * Question: on the product pages a scan already opens, can a screen reader read the nutrition facts?
 * It looks for the facts as real text (closed tabs and accordions included). It never downloads or reads
 * a photo, so it adds milliseconds. The operators' scan (nutrition.js) is the one that reads photos.
 *
 * It reports what it found on the pages checked, never that a store has no nutrition facts: some pages
 * load them only after a click, which this can't see.
 */

/** Runs inside the page, so it may only use browser globals. */
/* eslint-env browser */
export function extractNutrition() {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG']);
  const parts = []; const images = []; let size = 0;
  const walk = (node) => {
    for (let n = node.firstChild; n && size < 600000; n = n.nextSibling) {
      if (n.nodeType === 3) { const t = n.nodeValue.trim(); if (t) { parts.push(t); size += t.length; } continue; }
      if (n.nodeType !== 1 || SKIP.has(n.tagName.toUpperCase())) continue;
      if (n.tagName === 'IMG') {
        images.push({ name: (n.currentSrc || n.src || n.getAttribute('data-src') || '').split(/[?#]/)[0].split('/').pop().slice(0, 160), alt: (n.getAttribute('alt') || '').slice(0, 2000) });
        continue;
      }
      if (n.shadowRoot) walk(n.shadowRoot);
      walk(n);
    }
  };
  if (document.body) walk(document.body);

  const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent || '').join(' ');
  // Label photos a theme keeps in page data until a tab is opened.
  const html = [...document.scripts].filter((s) => !s.src).map((s) => s.textContent || '').join(' ').slice(0, 2000000);
  const inData = html.match(/[\w%.-]*(?:nutrition|supplement)[\w%.-]*\.(?:jpe?g|png|webp|avif)/gi) || [];
  const h1 = document.querySelector('h1');
  const og = document.querySelector('meta[property="og:type"]');
  return {
    url: location.href,
    title: ((h1 && h1.textContent) || document.title || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    isProduct: /\/(products?|shop)\/[^/]+/i.test(location.pathname) || /"@type"\s*:\s*\[?\s*"Product(Group)?"/i.test(ld) || /^(og:)?product$/i.test((og && og.content) || ''),
    ldNutrition: /"NutritionInformation"/.test(ld),
    text: parts.join(' ').replace(/\s+/g, ' '),
    images: images.slice(0, 200),
    dataImages: inData.slice(0, 5),
  };
}

const NUTRIENTS = {
  calories: /\bcalories\b\W{0,12}\d{1,4}\b|\b\d{1,4}\s*(?:kcal|calories)\b/i,
  fat: /\bfat\b\W{0,6}(?:<\s*)?\d+(?:\.\d+)?\s*g\b/i,
  sodium: /\bsodium\b\W{0,6}(?:<\s*)?\d+(?:\.\d+)?\s*m?g\b/i,
  carbohydrate: /\bcarb(?:ohydrate)?s?\.?\b\W{0,6}(?:<\s*)?\d+(?:\.\d+)?\s*g\b/i,
  protein: /\bprotein\b\W{0,6}(?:<\s*)?\d+(?:\.\d+)?\s*g\b/i,
};
/** A full set of facts, not a "120 calories, 10g protein" selling line. */
export function hasFacts(text) {
  const t = String(text || '');
  const found = Object.keys(NUTRIENTS).filter((k) => NUTRIENTS[k].test(t));
  return found.length >= 4 && found.includes('sodium');
}

const NOT_FOOD = /\b(gift\s*card|e-?gift|subscription|t-?shirts?|tee|hoodie|hat|cap|beanie|tote|mug|cup|tumbler|sticker|poster|apron|socks|cookbook|candles?|soap|shampoo|conditioner|serum|lotion|moisturi[sz]er|skin|lip\s*balm|deodorant|cleanser|perfume|detergent|dogs?|cats?|pets?|puppy|treats? for)\b/i;
// Plain coffee, tea, spices and alcohol usually carry no Nutrition Facts panel, so their absence means nothing.
const NO_PANEL = /\b(coffee|espresso|teas?|matcha|spices?|seasoning|salt|pepper|wine|beer|vodka|gin|whiske?y|tequila|rum)\b/i;
const LABEL_NAME = /nutri(?:tion|ent)|supplement[\W_]*facts|\bnfp\b/i;

const FOOD_TITLE = /\b(granola|bars?|chips?|crackers?|cookies?|cereal|oatmeal|chocolate|candy|gumm(?:y|ies)|sauce|dressing|dip|salsa|butter|jerky|popcorn|pretzels?|pasta|noodles?|soup|seeds?|nuts?|almonds?|honey|syrup|juice|soda|kombucha|yogurt|cheese|salmon|tuna)\b/i;

/** Is this a food product page? Weighs several signs so a candle with "Ingredients:" isn't taken for a snack. */
export function looksLikeFood(page) {
  const t = page.text || '';
  const label = page.images?.some((i) => LABEL_NAME.test(i.name) || LABEL_NAME.test(i.alt)) || page.dataImages?.length > 0;
  if (label || page.ldNutrition || /\b(nutrition|supplement)\s+facts\b/i.test(t)) return !NOT_FOOD.test(page.title);
  if (NOT_FOOD.test(page.title) || (NO_PANEL.test(page.title) && !FOOD_TITLE.test(page.title))) return false;
  let n = 0;
  if (NUTRIENTS.calories.test(t)) n += 2;
  if (/\bservings?\s+(size|per)\b|\bper\s+serving\b/i.test(t)) n += 2;
  if (/\bcontains:?\s+(milk|wheat|soy|eggs?|peanuts?|tree nuts|sesame|fish|shellfish|almonds?|cashews?)/i.test(t)) n += 2;
  if (/\bingredients?\s*:/i.test(t)) n += 1;
  if (/\b(gluten|dairy|nut|grain)[\s-]free\b/i.test(t)) n += 1;
  if (/\b(crunchy|delicious|snack(?:s|ing)?|flavou?rs?|tast[ey]|savory|protein|organic oats|cocoa)\b/i.test(t)) n += 1;
  if (FOOD_TITLE.test(page.title)) n += 1;
  return n >= 4;
}

/** One product page: 'text' (readable), 'photo' (only a label photo), 'none' (neither), or null (not a food product). */
export function checkPage(page) {
  if (!page?.isProduct || !looksLikeFood(page)) return null;
  if (hasFacts(page.text) || page.images.some((i) => hasFacts(i.alt))) return 'text';
  return page.images.some((i) => LABEL_NAME.test(i.name) || LABEL_NAME.test(i.alt)) || page.dataImages.length ? 'photo' : 'none';
}

/**
 * The finding for a whole scan, or null when no food product page was opened (then nothing is shown).
 * `state` is the worst page: 'photo', then 'none', then 'text'.
 */
export function nutritionFinding(pages) {
  const products = [];
  for (const p of pages) {
    const state = checkPage(p);
    if (state && !products.some((x) => x.url === p.url)) products.push({ title: p.title, url: p.url, state });
  }
  if (!products.length) return null;
  const state = ['photo', 'none', 'text'].find((s) => products.some((p) => p.state === s));
  return { state, checked: products.length, unreadable: products.filter((p) => p.state !== 'text').length, products };
}

/** The wording, shared by the results window, the PDF and the emails. */
export function nutritionWords(n) {
  if (!n) return null;
  const some = n.unreadable > 0 && n.unreadable < n.checked ? ` on ${n.unreadable} of the ${n.checked} product pages we checked` : '';
  const pages = n.checked === 1 ? 'one product page' : `${n.checked} product pages`;
  if (n.state === 'text') return {
    badge: 'Pass', tone: 'good', title: 'Screen readers can read your nutrition facts',
    body: `We found them as real text on the ${pages === 'one product page' ? 'product page' : pages} we checked. Other products may differ.`,
  };
  if (n.state === 'photo') return {
    badge: 'Needs work', tone: 'bad', title: `Your nutrition facts appear to be only in a photo${some}`,
    body: 'A screen reader can’t read a photo, so blind shoppers can’t check the calories or sodium. Google and AI assistants may miss them too.',
  };
  return {
    badge: 'Needs work', tone: 'warn', title: `We didn’t find nutrition facts a screen reader can read${some}`,
    body: 'They may be in a photo, missing, or shown only after a click. If shoppers can see them but a screen reader can’t, blind shoppers are left out.',
  };
}
