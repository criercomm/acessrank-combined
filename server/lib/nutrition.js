import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { log } from './logger.js';
import { validateScanTarget, isAllowedHopSync, assertResolvesPublicly } from './ssrf.js';
import { getBrowser } from './browser.js';
import { aiEnabled, classifyPhotos, readLabel, AI_IMAGE_TYPES, AI_IMAGE_MAX_BYTES } from './nutrition-ai.js';

const require = createRequire(import.meta.url);

/**
 * Nutrition panels: find the product photos that are really nutrition facts or ingredient lists, read them
 * with free OCR (Tesseract, running here, nothing sent to an outside service), check the numbers, and hand
 * a person something to review.
 *
 * Why: a human tester found (Dec 2026) that a food store's nutrition facts and ingredients existed only
 * inside a photo. A screen reader user gets nothing, and neither do search engines or AI assistants.
 *
 * What this is not: a source of truth. OCR misreads small print, and a wrong allergen or sodium figure is
 * worse than a missing one. Every value must be checked against the photo by a person before it goes on a
 * store. The checks below (do the calories add up, does each % Daily Value match its amount) catch many
 * misreads and mark the rest as unverified; they don't replace that review.
 */

export const NUTRITION_VERSION = '0.12.0';

/** FDA Daily Values (2016 label rules), used to check an amount against its % Daily Value. */
const NUTRIENTS = [
  { key: 'totalFat', label: 'Total Fat', re: /[tl1i]otal\s*fat/i, unit: 'g', dv: 78 },
  { key: 'saturatedFat', label: 'Saturated Fat', re: /(?<!un)sat(?:urated|\.)?\s*fat/i, unit: 'g', dv: 20, indent: 1 },
  { key: 'transFat', label: 'Trans Fat', re: /trans\s*fat/i, unit: 'g', indent: 1 },
  { key: 'polyunsaturatedFat', label: 'Polyunsaturated Fat', re: /poly\s*-?\s*unsat(?:urated|\.)?\s*fat/i, unit: 'g', indent: 1, extra: true },
  { key: 'monounsaturatedFat', label: 'Monounsaturated Fat', re: /mono\s*-?\s*unsat(?:urated|\.)?\s*fat/i, unit: 'g', indent: 1, extra: true },
  { key: 'cholesterol', label: 'Cholesterol', re: /cholest(?:erol|\.)?/i, unit: 'mg', dv: 300 },
  { key: 'sodium', label: 'Sodium', re: /sodium/i, unit: 'mg', dv: 2300 },
  { key: 'totalCarbohydrate', label: 'Total Carbohydrate', re: /[tl1i]otal\s*carb(?:ohydrates?|\.)?/i, unit: 'g', dv: 275 },
  { key: 'dietaryFiber', label: 'Dietary Fiber', re: /(?<!soluble\s{0,3})(?:dietary\s*)?fib(?:er|re)/i, unit: 'g', dv: 28, indent: 1 },
  { key: 'solubleFiber', label: 'Soluble Fiber', re: /(?<!in)soluble\s*fib(?:er|re)/i, unit: 'g', indent: 2, extra: true },
  { key: 'insolubleFiber', label: 'Insoluble Fiber', re: /insoluble\s*fib(?:er|re)/i, unit: 'g', indent: 2, extra: true },
  { key: 'totalSugars', label: 'Total Sugars', re: /[tl1i]otal\s*sugars?/i, unit: 'g', indent: 1 },
  { key: 'addedSugars', label: 'Added Sugars', re: /added\s*sugars?/i, unit: 'g', dv: 50, indent: 2, amountFirst: true },
  { key: 'sugarAlcohol', label: 'Sugar Alcohol', re: /sugar\s*alcohols?/i, unit: 'g', indent: 1, extra: true },
  { key: 'protein', label: 'Protein', re: /protein/i, unit: 'g', dv: 50, dvOptional: true },
  { key: 'vitaminD', label: 'Vitamin D', re: /vit(?:amin|\.)?\s*d/i, unit: 'mcg', dv: 20, micro: true },
  { key: 'calcium', label: 'Calcium', re: /calcium/i, unit: 'mg', dv: 1300, micro: true },
  { key: 'iron', label: 'Iron', re: /iron/i, unit: 'mg', dv: 18, micro: true },
  { key: 'potassium', label: 'Potassium', re: /potas(?:sium|s?\.?)/i, unit: 'mg', dv: 4700, micro: true },
  // The rest are printed only when a label claims them or the maker chooses to (21 CFR 101.9(c)(8)). They are
  // never reported as missing; when a label has one, leaving it out would publish an incomplete panel.
  ...[
    ['vitaminA', 'Vitamin A', /vit(?:amin|\.)?\s*a\b/i, 'mcg', 900], ['vitaminC', 'Vitamin C', /vit(?:amin|\.)?\s*c\b/i, 'mg', 90],
    ['vitaminE', 'Vitamin E', /vit(?:amin|\.)?\s*e\b/i, 'mg', 15], ['vitaminK', 'Vitamin K', /vit(?:amin|\.)?\s*k\b/i, 'mcg', 120],
    ['thiamin', 'Thiamin', /thiamine?/i, 'mg', 1.2], ['riboflavin', 'Riboflavin', /riboflavin/i, 'mg', 1.3], ['niacin', 'Niacin', /niacin/i, 'mg', 16],
    ['vitaminB6', 'Vitamin B6', /vit(?:amin|\.)?\s*b\s*-?6\b/i, 'mg', 1.7], ['folate', 'Folate', /folate/i, 'mcg', 400], ['vitaminB12', 'Vitamin B12', /vit(?:amin|\.)?\s*b\s*-?12\b/i, 'mcg', 2.4],
    ['biotin', 'Biotin', /biotin/i, 'mcg', 30], ['pantothenicAcid', 'Pantothenic Acid', /pantothenic\s*acid/i, 'mg', 5], ['choline', 'Choline', /choline/i, 'mg', 550],
    ['phosphorus', 'Phosphorus', /phosphorus/i, 'mg', 1250], ['iodine', 'Iodine', /iodine/i, 'mcg', 150], ['magnesium', 'Magnesium', /magnesium/i, 'mg', 420],
    ['zinc', 'Zinc', /zinc/i, 'mg', 11], ['selenium', 'Selenium', /selenium/i, 'mcg', 55], ['copper', 'Copper', /copper/i, 'mg', 0.9],
    ['manganese', 'Manganese', /manganese/i, 'mg', 2.3], ['chromium', 'Chromium', /chromium/i, 'mcg', 35], ['molybdenum', 'Molybdenum', /molybdenum/i, 'mcg', 45], ['chloride', 'Chloride', /chloride/i, 'mg', 2300],
  ].map(([key, label, re, unit, dv]) => ({ key, label, re, unit, dv, micro: true, extra: true })),
];
// Labels may round a vitamin's or mineral's % to the nearest 2 up to 10%, 5 up to 50% and 10 above that.
const dvRoom = (n, dv) => (n.extra && dv > 50 ? 6 : n.extra && dv > 10 ? 3 : 2);
const CORE = ['totalFat', 'sodium', 'totalCarbohydrate', 'protein'];
const ALLERGENS = ['milk', 'egg', 'eggs', 'fish', 'shellfish', 'crustacean', 'tree nuts', 'peanuts', 'wheat', 'soy', 'soybeans', 'sesame'];

/** Does this amount give this % Daily Value, within label rounding? */
const dvFits = (n, amount, dv) => Math.abs(Math.round((amount / n.dv) * 100) - dv) <= dvRoom(n, dv);
const trim = (x) => Number(x.toFixed(2));

/**
 * An amount and its % Daily Value that can't both be right ("3g" of fibre at "1%"). Says which single slip would
 * explain it: a digit dropped from or added to either number, or a lost decimal point. It only suggests; the
 * value is never changed for the reviewer, and the row stays in doubt until a person fixes it from the photo.
 */
function mismatchHint(n, amount, dv) {
  const expect = Math.round((amount / n.dv) * 100);
  const d = String(dv); const dvTries = new Set();
  for (let i = 0; i <= 9; i += 1) { dvTries.add(Number(`${d}${i}`)); dvTries.add(Number(`${i}${d}`)); }
  if (d.length > 1) { dvTries.add(Number(d.slice(1))); dvTries.add(Number(d.slice(0, -1))); }
  if (d.length === 2) dvTries.add(Number(d[1] + d[0])); // 71 for 17
  const dvFix = [...dvTries].filter((x) => x !== dv && x <= 999 && dvFits(n, amount, x)).sort((a, b) => Math.abs(a - expect) - Math.abs(b - expect))[0];
  const a = String(amount); const amtTries = new Set([trim(amount / 10), trim(amount * 10), trim(amount / 100)]);
  if (!a.includes('.')) for (let i = 0; i <= 9; i += 1) { amtTries.add(Number(`${a}${i}`)); amtTries.add(Number(`${i}${a}`)); amtTries.add(Number(`${a}.${i}`)); }
  if (a.replace('.', '').length > 1) { amtTries.add(Number(a.slice(1)) || 0); amtTries.add(Number(a.slice(0, -1)) || 0); }
  const amtFix = [...amtTries].filter((x) => x !== amount && Number.isFinite(x) && dvFits(n, x, dv)).sort((x, y) => String(x).length - String(y).length)[0];
  const tries = [];
  if (dvFix !== undefined) tries.push(`the percentage is ${dvFix}%`);
  if (amtFix !== undefined) tries.push(`the amount is ${amtFix}${n.unit}`);
  if (!tries.length) return 'Neither number is one slip away from fitting, so read both from the photo.';
  return `Most likely ${tries.join(', or ')} (a digit or decimal point misread). Check the photo and correct it.`;
}

/** OCR often reads 0 as O and 1 as l or I next to a unit. Only fixed where a number is expected. */
function fixDigits(t) {
  return String(t)
    .replace(/\b[Oo](?=\s?(?:mc?g|g|%)\b)/g, '0')
    .replace(/(?<=\d)[Oo](?=\d|\s?(?:mc?g|g|%))/g, '0')
    .replace(/\b[lI](?=\d)|(?<=\d)[lI](?=\s?(?:mc?g|g|%)|\d)/g, '1')
    .replace(/(\d)\s+(?=(?:mc?g|g)\b)/g, '$1')
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
}
const AMOUNT = '(<\\s*)?(\\d{1,4}(?:\\.\\d)?)\\s*(mcg|mg|g)\\b';
const AMOUNT_FINE = '(<\\s*)?(\\d{1,4}(?:\\.\\d{1,2})?)\\s*(mcg|mg|g)\\b'; // copper and some vitamins print two decimals ("0.25mg")

/** Does this text look like it came from a nutrition panel or an ingredient list? */
export function looksLikePanel(text) {
  const t = String(text).toLowerCase();
  const hits = ['nutrition', 'calories', 'total fat', 'sodium', 'protein', 'serving', 'daily value', 'carbohydrate'].filter((w) => t.includes(w)).length;
  return { nutrition: hits >= 3, ingredients: /ingredients?\s*[:;.]/i.test(t), hits };
}

/**
 * Read a panel out of OCR text. Several readings of the same photo can be passed; each value is taken from
 * the reading where it passes its own check (amount against % Daily Value), else the first one found.
 */
/**
 * The ingredient list in one reading: from "Ingredients:" to the full stop that ends it, with a footnote
 * such as "*Organic" kept. junk counts words that belong to the nutrition table, a sign two columns got mixed.
 */
export function ingredientList(t) {
  const hit = String(t).match(/ingredients?\s*[:;.]\s*([\s\S]{8,900}?)(?=\n\s*\n|\bcontains\s*[:;]|\bmay contain\b|\bdistributed\b|\bmanufactured\b|\bproduct of\b|$)/i);
  if (!hit) return null;
  let list = hit[1].replace(/-\n/g, '').replace(/\s+/g, ' ').replace(/[|_~]+/g, '').trim();
  // The first full stop outside brackets ends the list (what follows on a photo is artwork read as noise).
  let depth = 0; let stop = -1;
  for (let k = 0; k < list.length && stop < 0; k++) {
    if (list[k] === '(') depth += 1; else if (list[k] === ')') depth = Math.max(0, depth - 1);
    else if (list[k] === '.' && depth === 0 && k > 8 && !/\d/.test(list[k + 1] || '')) stop = k;
  }
  let note = '';
  if (stop > 0) {
    // "Olive Oil*. *Organic": the footnote that explains the asterisks is part of the statement.
    const after = list.slice(stop + 1).match(/^\s*(\*\s*[A-Za-z][A-Za-z ]{2,40}?)(?=[.,;]|\s{2}|$)/);
    if (after) note = `. ${after[1].replace(/\*\s+/, '*').trim()}`;
    list = list.slice(0, stop);
  }
  list = list.replace(/[.,;:\s]+$/, '') + note;
  const junk = (list.match(/\b(serving|calories|amount|nutrition|daily value|total fat)\b|%/gi) || []).length;
  return { list, junk, commas: (list.match(/,/g) || []).length };
}

/** On labels that mark organic ingredients, the small asterisk is often read as a quote mark or ®. Put it back. */
const starMarks = (t) => (/\*|organic/i.test(t) ? t.replace(/(?<=[A-Za-z)])\s?[®©™”“"’‘'°]+(?=[,.)\s]|$)/g, '*') : t);

// Everyday ingredient words. Used only to choose between two readings of the same word, or to settle a
// capital I or a 1 inside a word; a word that isn't here is never changed.
const FOOD_WORDS = new Set(`oil olive sunflower pumpkin sesame flax chia hemp seeds seed maple syrup honey sugar cane brown salt sea water flour wheat whole grain oats oat rice corn
cornstarch starch arrowroot tapioca potato potatoes tomato tomatoes paste onion onions garlic powder pepper peppers black red green bell chili chilli paprika cumin turmeric rosemary
thyme basil oregano parsley cilantro dill ginger cinnamon vanilla extract natural flavor flavors flavour spices spice vinegar wine lemon lime juice citric acid organic milk cream butter
cheese egg eggs soy soybean lecithin almond almonds peanut peanuts cashew cashews walnut walnuts pecan pecans hazelnut hazelnuts coconut cocoa chocolate yeast baking soda quinoa beans
bean chickpeas lentils peas carrot carrots zucchini eggplant squash spinach kale olives capers tuna salmon sardines skipjack atlantic wild chicken beef pork turkey dried roasted smoked
toasted ground crushed raw extra virgin white yellow tricolor mixed tocopherols preserve freshness contains may and with less than of for the to`.split(/\s+/));

const editDistance = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) for (let j = 1; j <= b.length; j += 1) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};

/**
 * What several readings of the same text agree on. The reading closest to the others is the base. A word
 * in it that any other reading doesn't have is returned as uncertain, with how the others read it, so a
 * person looks at exactly those words. Nothing is corrected here.
 */
export function consensus(readings) {
  const texts = readings.map((t) => String(t ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!texts.length) return { text: '', uncertain: [], readings: 0 };
  const key = (w) => w.toLowerCase().replace(/[^a-z0-9*]/g, '');
  const bare = (w) => w.replace(/^[^A-Za-z0-9*]+|[^A-Za-z0-9*)]+$/g, '');
  const lists = texts.map((t) => t.split(' ').filter((w) => key(w)));
  const sets = lists.map((l) => new Set(l.map(key)));
  const score = (i) => sets.reduce((sum, other, j) => (j === i ? sum : sum + [...sets[i]].filter((w) => other.has(w)).length / Math.max(1, sets[i].size)), 0);
  let base = 0; for (let i = 1; i < texts.length; i += 1) if (score(i) > score(base) + 1e-9) base = i;
  const uncertain = []; const seen = new Set();
  for (const w of lists[base]) {
    const k = key(w);
    if (seen.has(k)) continue;
    const also = new Set();
    lists.forEach((other, j) => {
      if (j === base || sets[j].has(k)) return;
      // How this reading has the word: its closest word, when that is close enough to be the same word misread.
      let best = null; let bestD = Infinity;
      for (const o of other) { const d = editDistance(k, key(o)); if (d < bestD) { bestD = d; best = o; } }
      also.add(best && bestD <= Math.max(2, Math.floor(k.length / 2)) && !sets[base].has(key(best)) ? bare(best) : '');
    });
    if (also.size) { seen.add(k); uncertain.push({ word: bare(w), also: [...also].filter(Boolean) }); }
  }
  return { text: texts[base], uncertain, readings: texts.length };
}

/**
 * Where the ingredients block sits on a photo, from the position of each word the reader found. It starts at
 * the word "Ingredients:" and takes the lines below that begin at the same left edge, so text printed in a
 * column beside it (an address, the nutrition table) is left out. An allergen line just below is included.
 * Boxes are { x0, y0, x1, y1 } in the pixels of the image that was read; returns null when there is no such block.
 */
export function ingredientsBox(words, width, height) {
  const anchors = words.filter((w) => /^ingredients?[:;.]?$/i.test(w.text.trim()));
  const anchor = anchors.find((w) => /[:;.]$/.test(w.text.trim())) ?? anchors.find((w) => w.text === w.text.toUpperCase()) ?? null;
  if (!anchor) return null;
  const h = Math.max(6, anchor.bbox.y1 - anchor.bbox.y0);
  const left = anchor.bbox.x0 - 0.6 * h;
  // Words at or to the right of the block's left edge, from the anchor's line down, grouped into lines.
  const pool = words.filter((w) => w.bbox.x0 >= left && w.bbox.y0 >= anchor.bbox.y0 - 0.6 * h && w.text.trim()).sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
  const rows = [];
  for (const w of pool) {
    const mid = (w.bbox.y0 + w.bbox.y1) / 2;
    const row = rows.find((r) => Math.abs(r.mid - mid) < 0.6 * h);
    if (row) row.words.push(w); else rows.push({ mid, top: w.bbox.y0, words: [w] });
  }
  // A line belongs to the block when it starts at the block's left edge; within it, words stop at a wide gap.
  const run = (row) => { const ws = row.words.sort((a, b) => a.bbox.x0 - b.bbox.x0); const out = [ws[0]]; for (let i = 1; i < ws.length; i += 1) { if (ws[i].bbox.x0 - out[out.length - 1].bbox.x1 > 4 * h) break; out.push(ws[i]); } return out; };
  // ...or, for centred text, when it sits inside the first line's width with the same centre.
  const span = (ws) => [Math.min(...ws.map((w) => w.bbox.x0)), Math.max(...ws.map((w) => w.bbox.x1))];
  const firstRow = rows.find((r) => r.words.includes(anchor));
  const [fx0, fx1] = span(run(firstRow));
  const aligned = (row) => {
    const [x0, x1] = span(run(row));
    if (Math.abs(x0 - anchor.bbox.x0) < 2 * h) return true;
    return x0 >= fx0 - h && x1 <= fx1 + h && Math.abs((x0 + x1) / 2 - (fx0 + fx1) / 2) < 0.15 * (fx1 - fx0);
  };
  const taken = []; let last = null; let gapAllowed = 2.4 * h; let extended = false;
  for (const row of rows.sort((a, b) => a.top - b.top)) {
    if (!aligned(row)) { if (last === null) continue; if (row.top - last > gapAllowed) break; continue; }
    if (last !== null && row.top - last > gapAllowed) {
      // One wider gap is allowed before an allergen line ("Contains: ...", "May contain ...").
      const first = run(row).map((w) => w.text).join(' ');
      if (extended || row.top - last > 8 * h || !/^(contains|may\s+contain|allergens?)\b/i.test(first)) break;
      extended = true; gapAllowed = 1.7 * h; // after the allergen line, only its own wrapped lines follow
    }
    taken.push(...run(row)); last = row.top;
  }
  if (!taken.length) return null;
  const pad = 0.9 * h;
  return {
    x0: Math.max(0, Math.round(Math.min(...taken.map((w) => w.bbox.x0)) - pad)), y0: Math.max(0, Math.round(Math.min(...taken.map((w) => w.bbox.y0)) - pad)),
    x1: Math.min(width, Math.round(Math.max(...taken.map((w) => w.bbox.x1)) + pad)), y1: Math.min(height, Math.round(Math.max(...taken.map((w) => w.bbox.y1)) + pad)), lineHeight: h,
  };
}

/**
 * Fold the separate reading of the ingredients block into a parsed panel. That reading wins over the one
 * taken from the whole photo, because it can't be mixed with a neighbouring column. Words the passes
 * disagreed on are listed for the reviewer; nothing is corrected silently.
 */
/**
 * Settle the doubtful words that can be settled from the readings themselves, and say what was done:
 *  - when the passes disagree on a word and exactly one version is an everyday ingredient word, that one is used;
 *  - a capital I or a 1 inside a word ("OIl", "O1l") becomes i or l when that makes an everyday ingredient word.
 */
export function settleWords(text, uncertain) {
  const known = (w) => FOOD_WORDS.has(w.toLowerCase().replace(/[^a-z]/g, ''));
  const fixed = []; let out = text; const left = [];
  for (const u of uncertain) {
    const good = u.also.filter(known);
    if (!known(u.word) && new Set(good.map((g) => g.toLowerCase())).size === 1) {
      const to = good[0].replace(/[^A-Za-z]/g, '');
      const from = u.word.replace(/[^A-Za-z0-9]/g, '');
      if (from && out.includes(from)) { out = out.split(from).join(to); fixed.push({ from, to, why: 'another reading' }); continue; }
    }
    left.push(u);
  }
  out = out.replace(/\b[A-Za-z]+[I1][A-Za-z]*\b/g, (w) => {
    if (w === w.toUpperCase() || known(w) && !/[1]/.test(w) && !/[a-z]I|I[a-z]/.test(w)) return w;
    for (const sub of ['i', 'l']) { const cand = w[0] + w.slice(1).replace(/[I1]/g, sub); if (FOOD_WORDS.has(cand.toLowerCase())) { if (cand !== w) fixed.push({ from: w, to: cand, why: 'letter shape' }); return cand; } }
    return w;
  });
  return { text: out, fixed, uncertain: left };
}

export function applyBlock(panel, block) {
  if (!block) return panel;
  panel.block = { box: block.box, passes: block.passes };
  const commas = (t) => (String(t || '').match(/,/g) || []).length;
  // The block reading replaces the whole-photo one unless it caught less of the list (a layout it couldn't follow).
  if (block.ingredients && block.ingredients.length >= 8 && (!panel.ingredients || /got mixed up with other text/.test(panel.flags.join(' ')) || commas(block.ingredients) >= commas(panel.ingredients))) {
    const settled = settleWords(block.ingredients, block.uncertain);
    block = { ...block, ingredients: settled.text, uncertain: settled.uncertain };
    if (settled.fixed.length) panel.flags.push(`Tidied from the readings: ${settled.fixed.map((f) => `"${f.from}" to "${f.to}"`).join(', ')}. Check ${settled.fixed.length === 1 ? 'it' : 'them'} against the photo.`);
    panel.ingredients = block.ingredients;
    panel.flags = panel.flags.filter((f) => !/got mixed up with other text/.test(f));
    panel.uncertain = block.uncertain;
    panel.flags = panel.flags.filter((f) => !/ingredient list has odd characters/.test(f));
    if (/[^\x20-\x7EÀ-ſ]/.test(panel.ingredients)) panel.flags.push('The ingredient list has odd characters; check it word by word.');
    if (block.uncertain.length) panel.flags.push(`The ingredients were read ${block.passes} times and the readings disagreed on: ${block.uncertain.map((u) => (u.also.length ? `"${u.word}" (also read as ${u.also.map((x) => `"${x}"`).join(', ')})` : `"${u.word}"`)).join('; ')}. Check ${block.uncertain.length === 1 ? 'that word' : 'those words'} against the photo.`);
    if (block.starred) panel.flags.push('Some asterisks were read from marks that looked like quote marks or ®. Check each one against the photo.');
  }
  if (block.statement) {
    if (block.statement.kind === 'contains') panel.contains = block.statement.text;
    else if (panel.ingredients && !panel.ingredients.toLowerCase().includes(block.statement.text.toLowerCase())) {
      panel.ingredients = `${panel.ingredients.replace(/[.\s]+$/, '')}. May contain ${block.statement.text}`;
      panel.flags.push(`The label also says "May contain ${block.statement.text}". It was added after the ingredients because it is not a "Contains:" line. Check where the client wants it.`);
    }
  }
  const low = `${panel.ingredients || ''} ${panel.contains || ''}`.toLowerCase();
  panel.allergensSeen = ALLERGENS.filter((a) => new RegExp(`\\b${a}\\b`).test(low));
  if (!panel.allergensSeen.includes('fish') && /\b(tuna|salmon|sardines?|anchov|mackerel|cod|trout|herring)\b/.test(low)) panel.allergensSeen.push('fish');
  panel.flags = panel.flags.filter((f) => !/no "Contains:" allergen line was read/.test(f));
  if (panel.allergensSeen.length && !panel.contains) panel.flags.push(`The ingredients mention ${panel.allergensSeen.join(', ')}, but no "Contains:" allergen line was read. Check whether the label has one.`);
  panel.found = { nutrition: panel.nutrients.length >= 3, ingredients: !!panel.ingredients };
  return panel;
}

/** Parse everything readImage returned for one photo: the whole-photo readings, then the ingredients block. */
export function parseRead(read) { return applyBlock(parsePanel(read.readings), read.block ?? null); }

export function parsePanel(readings) {
  const texts = (Array.isArray(readings) ? readings : [readings]).map(fixDigits).filter(Boolean);
  const all = texts.join('\n\n');
  const out = { servingSize: null, servingsPerContainer: null, calories: null, nutrients: [], ingredients: null, contains: null, allergensSeen: [], flags: [] };
  const first = (re) => { for (const t of texts) { const m = t.match(re); if (m) return m; } return null; };

  let m = first(/serv(?:ing)?\.?\s*size\s*[:.]?\s*([^\n]{2,40})(?:\n[ \t]*([^\n]{1,24}\)))?/i);
  if (m) {
    // "1 oz (28g/about 6" + "crackers)" on the next line: a bracket left open is closed from the line below.
    if (m[2] && /\([^)]*$/.test(m[1]) && !/\(/.test(m[2])) m[1] = `${m[1].trim()} ${m[2].trim()}`;
    // Stop at the closing bracket of "(120g)": on table-style labels the next column follows on the same line.
    const raw = m[1].replace(/\s+/g, ' ').replace(/[|_]+.*$/, '').trim();
    out.servingSize = (raw.match(/^[^)]*\)/) || [raw])[0].trim();
    if (/\(\d+9\)$/.test(out.servingSize)) out.flags.push(`Serving size was read as "${out.servingSize}". The last 9 is probably a "g" (grams).`);
  }
  // "About 6 servings per pouch", "Servings per container: about 5", "Servings: 4". Labels name the pack many ways.
  const PACK = '(?:container|pouch|package|packet|pack|pkg|bag|box|bottle|can|jar|tin|carton|tub|bar|tray|sachet|stick)';
  const COUNT = '((?:about|approx(?:imately|\\.)?|usually|varied)?\\s*\\d+(?:\\.\\d)?)';
  m = first(new RegExp(`${COUNT}\\s*servings?\\s*per\\s*${PACK}`, 'i')) || first(new RegExp(`servings?\\s*per\\s*${PACK}\\s*[:.]?\\s*${COUNT}`, 'i')) || first(/^[ \t]*servings\s*[:.]\s*((?:about\s*)?\d+(?:\.\d)?)\s*$/im);
  if (m) out.servingsPerContainer = m[1].trim();
  // Calories: every number near the word is a candidate (on table-style labels the big number sits on its own
  // line); the one that agrees with the fat, carbohydrate and protein is chosen once those are read, below.
  const calorieCands = [];
  for (const t of texts) {
    for (const hit of t.matchAll(/calories(?!\s*a\s*day)/gi)) {
      const near = t.slice(Math.max(0, hit.index - 60), hit.index + 90);
      for (const x of near.matchAll(/(?<![\d.,%<])(\d{1,4})(?!\s*(?:mc?g|g|%|\d|,\d|\.\d|\s*calories|\s*servings?))\b/gi)) {
        const n = Number(x[1]); if (n !== 2000 && n <= 1500) calorieCands.push(n);
      }
    }
  }

  for (const n of NUTRIENTS) {
    const cands = [];
    for (const t of texts) {
      const src = n.amountFirst
        ? new RegExp(`${AMOUNT}\\s*${n.re.source}[^\\d\\n]{0,8}(\\d{1,3})?\\s*(%)?`, 'gi')
        : new RegExp(`${n.re.source}[^\\d<\\n]{0,6}${n.extra ? AMOUNT_FINE : AMOUNT}[^\\d\\n%]{0,6}(\\d{1,3})?\\s*(%)?`, 'gi');
      for (const x of t.matchAll(src)) {
        const amount = Number(x[2]); const unit = x[3].toLowerCase();
        const dv = x[4] !== undefined && x[5] ? Number(x[4]) : null;
        cands.push({ amount, unit, lessThan: !!x[1], dv });
      }
    }
    if (!cands.length) continue;
    const ok = (c) => c.unit === n.unit && (n.dv && c.dv !== null ? dvFits(n, c.amount, c.dv) : false);
    const pick = cands.find(ok) || cands.find((c) => c.unit === n.unit) || cands[0];
    const row = { key: n.key, label: n.label, indent: n.indent || 0, amount: pick.amount, unit: pick.unit, lessThan: pick.lessThan, dailyValue: pick.dv, check: 'unverified', note: '' };
    if (pick.unit !== n.unit) {
      row.check = 'doubt';
      // "40g 13%" for cholesterol: 40mg is 13% of the daily value, so the unit is what was misread.
      const fitsAsUsual = n.dv && pick.dv !== null && Math.abs(Math.round((pick.amount / n.dv) * 100) - pick.dv) <= 2;
      row.note = fitsAsUsual
        ? `The unit was read as "${pick.unit}", but ${pick.amount}${n.unit} matches the ${pick.dv}% beside it, so it is shown as ${n.unit}. Confirm against the photo.`
        : `Read as ${pick.unit}; this is normally in ${n.unit}.`;
      if (fitsAsUsual) row.unit = n.unit;
    }
    else if (n.dv && pick.dv !== null) {
      const expect = Math.round((pick.amount / n.dv) * 100);
      if (dvFits(n, pick.amount, pick.dv)) row.check = 'ok';
      else { row.check = 'doubt'; row.note = `${pick.amount}${pick.unit} would be about ${expect}% of the daily value, but ${pick.dv}% was read. ${mismatchHint(n, pick.amount, pick.dv)}`; }
    } else if (!n.dv) row.note = 'No % Daily Value exists for this, so it can only be checked by eye.';
    else row.note = n.dvOptional ? 'No % Daily Value was read (labels may leave it off for protein).' : 'The % Daily Value was not read, so the amount is unconfirmed.';
    const others = [...new Set(cands.filter((c) => c.unit === n.unit).map((c) => c.amount))];
    if (others.length > 1 && row.check !== 'ok') { row.check = 'doubt'; row.note = `${row.note} Readings disagree: ${others.join(', ')}.`.trim(); }
    out.nutrients.push(row);
  }

  // Ingredients: each reading gives its own version. A side-by-side layout can get mixed with the panel beside it
  // in one reading and come out clean in another, so the cleanest one is kept.
  const lists = [];
  for (const t of texts) { const found = ingredientList(t); if (found) lists.push(found); }
  lists.sort((x, y) => x.junk - y.junk || y.commas - x.commas);
  if (lists.length) {
    out.ingredients = lists[0].list;
    if (lists[0].junk) out.flags.push('The ingredient list got mixed up with other text on the label; rewrite it from the photo.');
  }
  m = all.match(/\bcontains\s*[:;]\s*([^\n.]{2,120})/i);
  if (m) out.contains = m[1].replace(/\s+/g, ' ').trim();
  const low = `${out.ingredients || ''} ${out.contains || ''}`.toLowerCase();
  out.allergensSeen = ALLERGENS.filter((a) => new RegExp(`\\b${a}\\b`).test(low));
  // Fish named by species ("skipjack tuna") is still fish.
  if (!out.allergensSeen.includes('fish') && /\b(tuna|salmon|sardines?|anchov|mackerel|cod|trout|herring)\b/.test(low)) out.allergensSeen.push('fish');

  // --- checks on the panel as a whole -----------------------------------------------------------------
  const get = (k) => out.nutrients.find((r) => r.key === k);
  const missing = CORE.filter((k) => !get(k));
  if (out.nutrients.length && missing.length) out.flags.push(`Not read: ${missing.map((k) => NUTRIENTS.find((n) => n.key === k).label).join(', ')}.`);
  const macros = ['totalFat', 'totalCarbohydrate', 'protein'].every((k) => get(k));
  const est = macros ? 9 * get('totalFat').amount + 4 * get('totalCarbohydrate').amount + 4 * get('protein').amount : null;
  if (calorieCands.length) {
    // The number right after the word is what the label says, unless only a different nearby number adds up.
    const direct = (() => { for (const t of texts) { const d = t.match(/calories(?!\s*a\s*day)(?:\s*per\s*serving)?[^\d\n]{0,12}(\d{1,4})\b(?!\s*(?:mc?g|g|%))/i); if (d && Number(d[1]) !== 2000) return Number(d[1]); } return null; })();
    const fits = (n) => est !== null && Math.abs(n - est) <= Math.max(25, n * 0.2);
    const fitting = calorieCands.filter(fits).sort((x, y) => Math.abs(x - est) - Math.abs(y - est))[0];
    out.calories = direct !== null && (est === null || fits(direct)) ? direct : fitting ?? direct ?? calorieCands[0];
  }
  if (out.calories !== null && est !== null) {
    out.caloriesFromMacros = Math.round(est);
    if (Math.abs(est - out.calories) > Math.max(25, out.calories * 0.2)) {
      out.flags.push(`Calories read as ${out.calories}, but the fat, carbohydrate and protein read add up to about ${Math.round(est)}. A number is probably misread.`);
    }
  }
  if (out.nutrients.length && out.calories === null) out.flags.push('Calories were not read.');
  if (out.nutrients.length && !out.servingSize) out.flags.push('Serving size was not read.');
  if (out.ingredients && /[^\x20-\x7EÀ-ſ]/.test(out.ingredients)) out.flags.push('The ingredient list has odd characters; check it word by word.');
  if (out.allergensSeen.length && !out.contains) out.flags.push(`The ingredients mention ${out.allergensSeen.join(', ')}, but no "Contains:" allergen line was read. Check whether the label has one.`);
  out.found = { nutrition: out.nutrients.length >= 3, ingredients: !!out.ingredients };
  out.counts = { ok: out.nutrients.filter((r) => r.check === 'ok').length, doubt: out.nutrients.filter((r) => r.check === 'doubt').length, unverified: out.nutrients.filter((r) => r.check === 'unverified').length };
  return out;
}

/** Lines printed in the panel that the form has no row for. Said every time: a panel published without them is incomplete. */
const unplacedFlag = (lines) => `The label also lists ${lines.map((l) => `"${l}"`).join(', ')}, which this form has no row for, so ${lines.length === 1 ? 'it is' : 'they are'} not in the values below. Don’t approve this label until we’ve decided how to show ${lines.length === 1 ? 'it' : 'them'}.`;

/**
 * Two readers, one result. `panel` is what the free reader made of the photo; `ai` is Claude's transcription
 * (see nutrition-ai.js). Claude's values are used where it gave one, the free reader's fill the gaps, and
 * every place where the free reader had a self-consistent value that differs becomes a line under "Check
 * first". Neither reader is trusted: this only decides what the reviewer starts from.
 */
export function mergeAi(panel, ai) {
  const flags = [];
  const content = { servingSize: ai.servingSize || panel.servingSize || '', servingsPerContainer: ai.servingsPerContainer || panel.servingsPerContainer || '', calories: ai.calories ?? panel.calories ?? null, nutrients: [], ingredients: '', contains: ai.contains || panel.contains || '' };
  const differ = []; const onlyFree = [];
  if (ai.calories !== null && panel.calories !== null && panel.calories !== undefined && ai.calories !== panel.calories && panel.caloriesFromMacros !== undefined && Math.abs(panel.caloriesFromMacros - panel.calories) <= Math.max(25, panel.calories * 0.2)) differ.push(`Calories (${ai.calories} and ${panel.calories})`);
  const show = (r) => `${r.amount === null ? '' : `${r.lessThan ? 'less than ' : ''}${r.amount}${r.unit}`}${r.dailyValue === null || r.dailyValue === undefined ? '' : `${r.amount === null ? '' : ', '}${r.dailyValue}%`}`;
  for (const n of NUTRIENTS) {
    const a = ai.nutrients.find((r) => r.key === n.key); const f = panel.nutrients.find((r) => r.key === n.key);
    if (a) {
      content.nutrients.push({ key: a.key, amount: a.amount, unit: a.unit, lessThan: !!a.lessThan, dailyValue: a.dailyValue });
      // The free reader misreads often, so only a value of its own that holds together counts as a second opinion.
      const sound = f && f.amount !== null && (f.check === 'ok' || !n.dv);
      if (sound && (f.amount !== a.amount || f.unit !== a.unit || (f.check === 'ok' && a.dailyValue !== null && f.dailyValue !== a.dailyValue))) differ.push(`${n.label} (${show(a)} and ${show(f)})`);
    } else if (f) {
      content.nutrients.push({ key: f.key, amount: f.amount, unit: f.unit, lessThan: !!f.lessThan, dailyValue: f.dailyValue });
      onlyFree.push(n.label);
    }
  }
  if (differ.length) flags.push(`The two readings disagree on ${differ.join('; ')}. The first of each pair is shown. Check ${differ.length === 1 ? 'it' : 'them'} against the photo.`);
  if (onlyFree.length) flags.push(`Found by only one of the two readings: ${onlyFree.join(', ')}. Check ${onlyFree.length === 1 ? 'it is' : 'they are'} on the label.`);
  const words = (t) => String(t || '').toLowerCase().replace(/may contain.*$/, '').match(/[a-zà-ſ0-9]+/g) || [];
  if (ai.ingredients) {
    content.ingredients = ai.ingredients;
    if (panel.ingredients) {
      const other = new Set(words(panel.ingredients));
      const odd = [...new Set(words(ai.ingredients).filter((w) => w.length > 2 && !other.has(w)))];
      // Many differences mean the free reader lost the block altogether, which says nothing about Claude's reading.
      if (odd.length && odd.length <= Math.max(3, words(ai.ingredients).length * 0.3)) flags.push(`The two readings of the ingredients differ on: ${odd.slice(0, 8).map((w) => `"${w}"`).join(', ')}${odd.length > 8 ? ' and more' : ''}. Check ${odd.length === 1 ? 'that word' : 'those words'} against the photo.`);
    }
    if (ai.mayContain && !content.ingredients.toLowerCase().includes(`may contain ${ai.mayContain.toLowerCase()}`)) {
      content.ingredients = `${content.ingredients.replace(/[.\s]+$/, '')}. May contain ${ai.mayContain}`;
      flags.push(`The label also says "May contain ${ai.mayContain}". It was added after the ingredients because it is not a "Contains:" line. Check where the client wants it.`);
    }
  } else if (panel.ingredients) {
    content.ingredients = panel.ingredients;
    flags.push('Found by only one of the two readings: the ingredient list. Check it word by word.');
    flags.push(...panel.flags.filter((f) => /readings disagreed|Tidied from the readings|asterisks|also says "May contain|odd characters/.test(f)));
  }
  const unplaced = ai.otherLines ?? [];
  if (unplaced.length) flags.push(unplacedFlag(unplaced));
  if (ai.hardToRead.length) flags.push(`Marked as hard to read in the photo: ${ai.hardToRead.join('; ')}. Look at ${ai.hardToRead.length === 1 ? 'it' : 'these'} first.`);
  flags.push(...panel.flags.filter((f) => /too small or soft/.test(f)));
  const merged = { ...panel, flags, readers: 2, unplaced, found: { nutrition: content.nutrients.length >= 3, ingredients: !!content.ingredients } };
  return { content, panel: merged };
}

/**
 * How well a name printed on a label fits a product title, given all the store's titles. Words most titles
 * share (the brand) say nothing about which product a label is, so they are left out; so are stock words
 * like "organic". Returns score(label, title): the number of telling words they share.
 */
function titleMatcher(titles) {
  const STOP = new Set(['the', 'and', 'with', 'for', 'organic', 'gluten', 'free', 'vegan', 'non', 'gmo', 'pack', 'packs', 'box', 'bag', 'count', 'size', 'new', 'original', 'natural', 'premium', 'snack', 'sample', 'sampler', 'variety', 'pouch']);
  // A number joined to a word ("6-Seed", "7 Grain") is one telling word; on its own "seed" is in every title.
  const words = (t) => { const text = String(t || '').toLowerCase(); return [...new Set([...(text.match(/[a-zà-ſ0-9]+/g) || []).map((w) => w.replace(/(es|s)$/, '')).filter((w) => w.length > 2 && !STOP.has(w)), ...[...text.matchAll(/\b(\d+)[- ]([a-zà-ſ]{3,})/g)].map((m) => `${m[1]}-${m[2].replace(/(es|s)$/, '')}`).filter((w) => !STOP.has(w.split('-')[1]))])]; };
  const common = new Set(); const seenIn = new Map();
  for (const t of titles) for (const w of words(t)) seenIn.set(w, (seenIn.get(w) || 0) + 1);
  if (titles.length >= 3) for (const [w, n] of seenIn) if (n / titles.length >= 0.6) common.add(w);
  const key = (t) => words(t).filter((w) => !common.has(w));
  const score = (label, title) => { const k = key(title); return key(label).filter((w) => k.includes(w)).length; };
  // What a title says about the food itself, with the words about how it is packed left out: two listings of
  // one flavour ("Sea Salt Roasted Seeds" and "Sea Salt Roasted Seeds, 6-Pack") come out the same.
  const FORMAT = new Set(['grab', 'individual', 'family', 'counter', 'display', 'wholesale', 'case', 'bulk', 'single', 'multipack', 'bundle', 'collection', 'complete', 'home', 'copy']);
  score.flavour = (title) => words(title).filter((w) => !FORMAT.has(w) && !/^\d/.test(w) || /^\d+-(?!pack|count|oz|ct|pk)/.test(w)).sort().join(' ');
  return score;
}

/**
 * One panel per label. A store's photos sit on product pages, but a label belongs to a flavour in a pack
 * size, and a variety pack's page shows other products' labels. This works out, for every photo reading
 * still waiting, where its label belongs:
 *
 *   - it stays where it is when the name printed on it fits its own product best (or no name was read);
 *   - it goes to another product when the name fits that product better AND it is the same label: the serving
 *     size and nutrition values agree with one of that product's own readings (one differing value is let
 *     through as a misread). A pack of full-size products ends up with nothing of its own;
 *   - otherwise it becomes a named part of the product it is on ("Seedling Sampler: Sea Salt Crackers"): a
 *     snack-size pouch has its own label, with its own serving size, and must not borrow the full-size one.
 *     The same happens when a product's photos carry several different names that fit no product.
 *
 * `rows` are full readings (with read.ai.labelName, and read.home when already moved). Returns
 * { moves: [{ id, product, handle, productUrl, home, kind: 'product' | 'part' }], packs: [{ key, product, handle, productUrl, items }] }.
 * Nothing is changed here; the caller applies the moves to readings nobody has edited or reviewed.
 */
export function sortByLabel(rows) {
  const photos = rows.filter((r) => (r.source || 'photo') === 'photo' && r.status !== 'rejected');
  const at = (r) => r.read?.home ?? { product: r.product, handle: r.handle || '', productUrl: r.product_url || '' }; // where the photo is
  const keyOf = (h) => h.handle || h.productUrl || h.product;
  const pages = new Map();
  for (const r of photos) { const h = at(r); const k = keyOf(h); if (!pages.has(k)) pages.set(k, { ...h, key: k, rows: [] }); pages.get(k).rows.push(r); }
  const score = titleMatcher([...pages.values()].map((p) => p.product));
  const name = (r) => String(r.read?.ai?.labelName || '').trim();
  const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  const plain = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Serving sizes as printed, without the differences a reader introduces ("1oz" and "1 oz", "About 6" and "6").
  const tight = (t) => String(t || '').toLowerCase().replace(/about|approx(imately)?\.?|servings?/g, '').replace(/[^a-z0-9]+/g, '');
  // Two ingredient lists are the same list only when they have the same words. One word is all that separates
  // two flavours ("rosemary"), so no difference is let through; a misread keeps a photo where it is.
  const ingWords = (t) => plain(String(t || '').replace(/may contain[\s\S]*$/i, '').replace(/^\s*ingredients?\s*:?/i, '')).split(' ').filter(Boolean).sort().join(' ');
  const sameIngredients = (a, b) => { const x = ingWords(a); return x.length > 0 && x === ingWords(b); };
  // The other pages a label's name fits better than its own: the best fit first, and every page that fits
  // equally well. A flavour is often sold as several listings (one bag, a six-pack, a display box), so the
  // name alone can't say which; the caller takes the one that carries the same label. Plainest title first.
  const betterAll = (r, page) => {
    const n = name(r); if (!n) return [];
    const own = score(n, page.product);
    const fits = [...pages.values()].filter((p) => p.key !== page.key).map((p) => ({ p, n: score(n, p.product) })).filter((x) => x.n >= 1 && x.n > own).sort((a, b) => b.n - a.n || a.p.product.length - b.p.product.length);
    return fits.filter((x) => x.n === fits[0].n).map((x) => x.p);
  };
  const sameLabel = (r, target) => {
    const own = ownRows(target);
    // Different flavours often share every number, so when both sides have an ingredient list it must agree too.
    const lists = own.filter((t) => t.content.ingredients);
    const ingredientsAgree = !r.content.ingredients || !lists.length || lists.some((t) => sameIngredients(t.content.ingredients, r.content.ingredients));
    if (r.content.nutrients.length) {
      return ingredientsAgree && own.some((t) => t.content.nutrients.length && factDiffs(r.content, t.content).filter((d) => d !== 'Serving size').length <= 1
        && (!r.content.servingSize || !t.content.servingSize || tight(r.content.servingSize) === tight(t.content.servingSize))
        && (!r.content.servingsPerContainer || !t.content.servingsPerContainer || tight(r.content.servingsPerContainer) === tight(t.content.servingsPerContainer)));
    }
    return !!r.content.ingredients && lists.some((t) => sameIngredients(t.content.ingredients, r.content.ingredients));
  };
  // A page's own readings: the ones whose printed name doesn't point at another product.
  function ownRows(page) { return page.rows.filter((t) => !betterAll(t, page).length); }
  // A page showing more than one ingredient list is a page of several flavours, whatever its photos are called.
  const mixedMemo = new Map();
  const mixed = (page) => {
    if (!mixedMemo.has(page.key)) { const lists = ownRows(page).map((t) => t.content.ingredients).filter(Boolean); mixedMemo.set(page.key, lists.some((a) => !sameIngredients(a, lists[0]))); }
    return mixedMemo.get(page.key);
  };
  /*
   * Listings that carry the same label. A flavour is often sold as several listings (one bag, a six-pack of
   * that bag). When two titles name the same food and every reading of one matches the other's label, they are
   * one label: the plainest title keeps it, and the other listing uses it, like a pack of one.
   */
  const canon = new Map();
  const inOrder = [...pages.values()].sort((a, b) => a.product.length - b.product.length || a.product.localeCompare(b.product));
  for (const b of inOrder) {
    canon.set(b.key, b);
    const f = score.flavour(b.product); const mine = ownRows(b);
    if (!f || !mine.length || mine.length !== b.rows.length || mixed(b)) continue;
    for (const a of inOrder) {
      if (a === b) break;
      if (canon.get(a.key) !== a || score.flavour(a.product) !== f || mixed(a)) continue;
      if (mine.every((r) => sameLabel(r, a))) { canon.set(b.key, a); break; }
    }
  }
  const moves = []; const packs = [];
  for (const page of pages.values()) {
    const placed = page.rows.map((r) => {
      const fits = betterAll(r, page);
      const target = fits.find((t) => sameLabel(r, t));
      if (target) return { r, kind: 'product', to: canon.get(target.key) };
      if (fits.length) return { r, kind: 'part', name: name(r) };
      return { r, kind: 'home', name: name(r) };
    });
    // Several different names on one page that fit no other product: each is still its own label.
    const names = new Set(placed.filter((x) => x.kind !== 'product' && x.name).map((x) => plain(x.name)));
    if (names.size >= 2) for (const x of placed) if (x.kind === 'home' && x.name && score(x.name, page.product) === 0) x.kind = 'part';
    // A page of several flavours whose photos carry no name: the ingredient list says which flavour each is.
    // It goes to the one label that has the same ingredients (and, when the photo has them, the same facts).
    if (placed.some((x) => x.kind !== 'home') || mixed(page)) {
      for (const x of placed) {
        if (x.kind !== 'home' || x.name || !x.r.content.ingredients) continue;
        const hits = new Set();
        for (const p of pages.values()) {
          if (canon.get(p.key).key === canon.get(page.key).key || mixed(p)) continue;
          if (ownRows(p).some((t) => t.content.ingredients && sameIngredients(t.content.ingredients, x.r.content.ingredients)) && (!x.r.content.nutrients.length || sameLabel(x.r, p))) hits.add(canon.get(p.key));
        }
        if (hits.size === 1) { x.kind = 'product'; x.to = [...hits][0]; }
      }
    }
    // A listing that uses another listing's label: its readings go there, as more photos of the same label.
    const same = canon.get(page.key) !== page;
    if (same) for (const x of placed) if (x.kind === 'home') { x.kind = 'product'; x.to = canon.get(page.key); x.same = true; }
    const items = new Map();
    for (const x of placed) {
      const home = { product: page.product, handle: page.handle, productUrl: page.productUrl };
      let dest = null;
      if (x.kind === 'product') dest = { product: x.to.product, handle: x.to.handle, productUrl: x.to.productUrl };
      else if (x.kind === 'part') dest = { product: `${page.product}: ${x.name}`, handle: `${page.handle || slug(page.product)}#${slug(x.name)}`, productUrl: page.productUrl };
      if (dest) { items.set(keyOf(dest), { key: keyOf(dest), handle: dest.handle, product: dest.product }); }
      const want = dest ?? home;
      if (keyOf({ product: x.r.product, handle: x.r.handle || '', productUrl: x.r.product_url || '' }) !== keyOf(want) || x.r.product !== want.product) {
        moves.push({ id: x.r.id, ...want, home: dest ? home : null, kind: dest ? x.kind : 'home', ...(x.same ? { same: true } : {}) });
      }
    }
    // Nothing of its own left, and at least two labels: the page is a pack of them.
    // The same goes for a listing that uses one other listing's label.
    if (placed.length && placed.every((x) => x.kind !== 'home') && (items.size >= 2 || (same && items.size === 1))) packs.push({ key: page.key, product: page.product, handle: page.handle, productUrl: page.productUrl, items: [...items.values()], same: same && items.size === 1 });
  }
  return { moves, packs };
}

/**
 * One product, several label photos: decide which photo each piece should come from, and say where the photos
 * disagree. `parts` are the product's readings ({ id, label, status, content, labelName, readers });
 * `product` is its title and `others` the titles of the store's other products.
 *
 * A photo whose printed name fits another product better than this one is a "stray" (a pack's photos show
 * its flavours' labels) and is left out. If every photo is a stray, the product is a pack: nothing is put
 * together and `pack` lists the names found.
 *
 * Order of trust for a piece: a reading a person approved, then one Claude read, then the fullest. This only
 * decides what the reviewer starts from. Returns { content, from, flags, strays, pack }.
 */
export function chooseSources(parts, { product = '', others = [] } = {}) {
  const score = titleMatcher([product, ...others]);
  const strays = []; const mine = [];
  for (const p of parts) {
    const other = p.labelName ? others.map((t) => ({ t, n: score(p.labelName, t) })).sort((a, b) => b.n - a.n)[0] : null;
    if (other && other.n >= 1 && other.n > score(p.labelName, product)) strays.push({ id: p.id, label: p.label, name: p.labelName, product: other.t });
    else mine.push(p);
  }
  if (!mine.length && strays.length) return { content: null, from: {}, flags: [], strays, pack: [...new Set(strays.map((x) => x.product))] };

  const has = { nutrition: (c) => c.nutrients.length > 0, ingredients: (c) => !!c.ingredients, contains: (c) => !!c.contains };
  const rank = (kind, weight) => mine.filter((r) => has[kind](r.content)).sort((a, b) => (a.status === 'approved' ? 0 : 1) - (b.status === 'approved' ? 0 : 1) || (b.readers === 2 ? 1 : 0) - (a.readers === 2 ? 1 : 0) || weight(b) - weight(a));
  const sound = (r) => { const k = checkContent(r.content).counts; return (k.ok || 0) * 2 + r.content.nutrients.length - (k.doubt || 0) * 3 + (r.content.calories !== null ? 1 : 0); };
  const nut = rank('nutrition', sound); const ing = rank('ingredients', (r) => r.content.ingredients.length);
  const n = nut[0] ?? null; const i = ing[0] ?? null;
  const c = i && i.content.contains ? i : rank('contains', (r) => r.content.contains.length)[0] ?? null;
  const content = { servingSize: '', servingsPerContainer: '', calories: null, nutrients: [], ingredients: '', contains: '' };
  const flags = [];
  // How many other photos of this label were read separately and came out the same. Agreement between
  // separate photos is good evidence; it is not a check against the label, which a person still makes.
  const agree = { nutrition: 0, ingredients: 0 };
  if (n) {
    Object.assign(content, { servingSize: n.content.servingSize, servingsPerContainer: n.content.servingsPerContainer, calories: n.content.calories, nutrients: structuredClone(n.content.nutrients) });
    for (const field of ['servingsPerContainer', 'servingSize']) {
      if (content[field]) continue;
      const donor = nut.find((r) => r.content[field]);
      if (donor) { content[field] = donor.content[field]; flags.push(`${field === 'servingSize' ? 'Serving size' : 'Servings per container'} is missing on ${n.label}, so it was taken from ${donor.label}. Check it belongs to the same label.`); }
    }
    if (n.unplaced?.length) flags.push(unplacedFlag(n.unplaced));
    let told = 0;
    for (const r of nut.slice(1)) {
      const d = factDiffs(n.content, r.content).filter((x) => x !== 'Serving size' || (n.content.servingSize && r.content.servingSize));
      if (!d.length) agree.nutrition += 1;
      if (!d.length || told >= 3) continue;
      told += 1;
      flags.push(`${cap(r.label)} disagrees with ${n.label} on ${d.slice(0, 5).join(', ')}${d.length > 5 ? ` and ${d.length - 5} more` : ''}. ${cap(n.label)} is the one used here${n.status === 'approved' ? ' because it was approved' : n.readers === 2 && r.readers !== 2 ? ' because Claude read it' : ''}. Check those lines against both photos; they may be different labels.`);
    }
  }
  if (i) {
    content.ingredients = i.content.ingredients;
    const plain = (t) => String(t).toLowerCase().replace(/may contain.*$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const differ = ing.slice(1).filter((r) => plain(r.content.ingredients) !== plain(i.content.ingredients));
    agree.ingredients = ing.length - 1 - differ.length;
    if (differ.length) flags.push(`${differ.slice(0, 3).map((r) => cap(r.label)).join(' and ')} ${differ.length === 1 ? 'gives' : 'give'} a different ingredient list from ${i.label}, which is the one used here. Compare them word by word.`);
  }
  if (c) content.contains = c.content.contains;
  if (strays.length) flags.push(`Left out: ${strays.map((x) => `${x.label} (its label says “${x.name}”)`).join(', ')}. ${strays.length === 1 ? 'It looks' : 'They look'} like another product's label. If that's wrong, choose ${strays.length === 1 ? 'it' : 'one'} as a source below.`);
  if (!n && mine.length) flags.push('No photo of this product gave nutrition facts.');
  if (!i && mine.length) flags.push('No photo of this product gave an ingredient list. Check the photos, and the pack itself if the client can send one.');
  return { content, from: { nutrition: n?.id ?? null, ingredients: i?.id ?? null, contains: c?.id ?? null }, flags, strays, pack: null, agree };
}
const cap = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);

/* ================================================= content a person edits === */

/** The nutrients a panel can list, in label order, for the review form. */
export const NUTRIENT_LIST = NUTRIENTS.map((n) => ({ key: n.key, label: n.label, unit: n.unit, indent: n.indent || 0, hasDailyValue: !!n.dv, micro: !!n.micro }));

/** What was read, as the plain content a reviewer edits and approves. */
export function toContent(panel) {
  return {
    servingSize: panel.servingSize || '', servingsPerContainer: panel.servingsPerContainer || '', calories: panel.calories,
    nutrients: panel.nutrients.map((r) => ({ key: r.key, amount: r.amount, unit: r.unit, lessThan: !!r.lessThan, dailyValue: r.dailyValue })),
    ingredients: panel.ingredients || '', contains: panel.contains || '',
  };
}

const num = (v, max) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 1000) / 1000 : NaN; };
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Tidy and validate content sent by the review form. Throws { field, message } on a bad value. */
export function cleanContent(raw) {
  const bad = (field, message) => Object.assign(new Error(message), { field, public: true });
  const c = raw && typeof raw === 'object' ? raw : {};
  const calories = num(c.calories, 5000);
  if (Number.isNaN(calories)) throw bad('calories', 'Calories should be a number.');
  const seen = new Set(); const nutrients = [];
  for (const r of Array.isArray(c.nutrients) ? c.nutrients.slice(0, 80) : []) {
    const def = NUTRIENTS.find((n) => n.key === r?.key);
    if (!def || seen.has(def.key)) continue;
    seen.add(def.key);
    const amount = num(r.amount, 100000); const dailyValue = num(r.dailyValue, 1000);
    if (Number.isNaN(amount)) throw bad(`nutrient:${def.key}`, `${def.label}: the amount should be a number.`);
    // Some labels give a nutrient as a percentage only ("Calcium 4%"), so the amount may be empty when a % is given.
    if (amount === null && (dailyValue === null || Number.isNaN(dailyValue))) throw bad(`nutrient:${def.key}`, `${def.label} needs an amount, or a % Daily Value if the label gives only a percentage.`);
    if (Number.isNaN(dailyValue)) throw bad(`nutrient:${def.key}`, `${def.label}: the % Daily Value should be a number, or empty.`);
    const unit = ['g', 'mg', 'mcg'].includes(r.unit) ? r.unit : def.unit;
    nutrients.push({ key: def.key, amount, unit, lessThan: !!r.lessThan, dailyValue: dailyValue === null ? null : Math.round(dailyValue) });
  }
  nutrients.sort((a, b) => NUTRIENTS.findIndex((n) => n.key === a.key) - NUTRIENTS.findIndex((n) => n.key === b.key));
  return {
    servingSize: text(c.servingSize, 80), servingsPerContainer: text(c.servingsPerContainer, 40), calories,
    nutrients, ingredients: text(c.ingredients, 2000), contains: text(c.contains, 300),
  };
}

/** The same checks the reader runs, on content as it stands now (after a person's edits). */
/**
 * Approved content in the shape a store's product page reads (the product field custom.nutrition_panel).
 * Amounts and percentages become the text a shopper sees; nothing is recalculated.
 */
export function storePanel(content) {
  const out = {};
  if (content.servingsPerContainer) out.servings = String(content.servingsPerContainer);
  if (content.servingSize) out.serving_size = String(content.servingSize);
  if (content.calories !== null && content.calories !== undefined) out.calories = String(content.calories);
  out.rows = content.nutrients.map((r) => {
    const n = NUTRIENTS.find((x) => x.key === r.key);
    return {
      label: r.key === 'addedSugars' ? 'Includes Added Sugars' : n.label, amount: r.amount === null ? '' : `${r.lessThan ? 'Less than ' : ''}${r.amount}${r.unit}`,
      dv: r.dailyValue === null || r.dailyValue === undefined ? '' : `${r.dailyValue}%`, indent: n.indent || 0, bold: !n.indent && !n.micro,
    };
  });
  if (content.ingredients) out.ingredients = content.ingredients;
  if (content.contains) out.contains = content.contains;
  return out;
}

/**
 * Group one store's approved panels by product, ready to send. A product can have two approved photos (the
 * nutrition table on one, the ingredients on another): they are joined. Two photos that both carry nutrition
 * facts, or both carry ingredients, for one product are a conflict a person has to settle; that product is
 * held back and the rest still go.
 */
/** How a panel is named to an operator: its photo number, or the kind of text it is. */
/** A photo that was moved to the product its label names says which product's page it is on. */
const homeOf = (p) => p.home ?? p.read?.home ?? null;
export const sourceLabel = (p) => (p.source === 'assembled' ? 'product review' : p.source === 'page' ? 'text from the product page' : p.source === 'typed' ? 'typed text'
  : `${p.from_page || p.read?.fromPage ? 'page image' : 'photo'} ${p.position}${homeOf(p) ? ` on ${homeOf(p).product}` : ''}`); // a page image is on the product page but not in its photo gallery
export const productKey = (r) => r.handle || r.product_url || r.product;

/** Which nutrition values differ between two panels (labels). Empty when they carry the same facts. */
export function factDiffs(a, b) {
  const out = [];
  const norm = (v) => String(v ?? '').replace(/\s+/g, '').toLowerCase(); // "1oz (28g)" and "1 oz (28g)" are the same serving
  if ((a.calories ?? null) !== (b.calories ?? null)) out.push('Calories');
  if (norm(a.servingSize) !== norm(b.servingSize)) out.push('Serving size');
  for (const n of NUTRIENTS) {
    const x = a.nutrients.find((r) => r.key === n.key); const y = b.nutrients.find((r) => r.key === n.key);
    if (!x && !y) continue;
    if (!x || !y || x.amount !== y.amount || x.unit !== y.unit || (x.dailyValue ?? null) !== (y.dailyValue ?? null) || !!x.lessThan !== !!y.lessThan) out.push(n.label);
  }
  return out;
}

/**
 * One product's pieces and where each comes from, across every photo and piece of text held for it.
 * Each piece is "approved" (ready to send), "pending" (waiting for review), "conflict" (two approved
 * sources disagree) or "missing". Nothing is guessed: a gap stays a gap until a person fills it.
 */
export function productOverview(rows, packs = []) {
  const by = new Map();
  const packOf = new Map(packs.map((k) => [k.product_key, k]));
  for (const r of rows) {
    if (r.status === 'rejected') continue;
    const key = productKey(r);
    const g = by.get(key) ?? { handle: r.handle || '', product: r.product, productUrl: r.product_url, store: r.store, panels: [], parts: 0, anyId: r.id, review: null };
    if (r.source === 'assembled') g.review = r; else g.parts += 1;
    // Photos set aside by a product review are kept but no longer count on their own.
    if (r.status !== 'set_aside') g.panels.push(r);
    by.set(key, g);
  }
  const has = { nutrition: (p) => p.content.nutrients.length > 0, ingredients: (p) => !!p.content.ingredients, contains: (p) => !!p.content.contains };
  const piece = (g, kind) => {
    const ok = g.panels.filter((p) => p.status === 'approved' && has[kind](p));
    const waiting = g.panels.filter((p) => p.status === 'pending' && has[kind](p));
    const from = (l) => l.map((p) => ({ id: p.id, label: sourceLabel(p) }));
    const differ = kind === 'nutrition' ? ok.length > 1 : new Set(ok.map((p) => p.content[kind])).size > 1;
    if (differ) return { state: 'conflict', from: from(ok) };
    if (ok.length) return { state: 'approved', from: from(ok.slice(0, 1)) };
    if (waiting.length) return { state: 'pending', from: from(waiting) };
    return { state: 'missing', from: [] };
  };
  const facts = (g) => g.panels.filter(has.nutrition);
  // For a product with several nutrition panels: does each one repeat a panel held for another product?
  const suggest = (key, g) => facts(g).map((p) => {
    let match = null; let near = null;
    for (const [k, other] of by) {
      if (k === key || packOf.has(k)) continue;
      for (const o of facts(other).sort((a, b) => (a.status === 'approved' ? 0 : 1) - (b.status === 'approved' ? 0 : 1))) {
        const d = factDiffs(p.content, o.content);
        if (!d.length) { match = { key: k, product: other.product, likeId: other.panels[0].id }; break; }
        if (d.length <= 3 && (!near || d.length < near.differs.length)) near = { key: k, product: other.product, likeId: other.panels[0].id, differs: d };
      }
      if (match) break;
    }
    return { id: p.id, label: sourceLabel(p), match, near: match ? null : near };
  });
  // A pack whose photos have all gone to the labels they carry has no rows left, but it is still a product to show.
  for (const k of packs) if (!by.has(k.product_key)) by.set(k.product_key, { handle: k.handle || '', product: k.product, productUrl: k.product_url || '', store: k.store, panels: [], parts: 0, anyId: null, review: null });
  // Where each label is used besides its own page: the listings that share it and the packs that contain it.
  const usedOn = new Map();
  for (const k of packs) for (const it of k.items) { if (!usedOn.has(it.key)) usedOn.set(it.key, []); usedOn.get(it.key).push(k.product); }
  return [...by.entries()].map(([key, g]) => {
    const base = { key, handle: g.handle, product: g.product, productUrl: g.productUrl, store: g.store, likeId: (g.panels[0] ?? g.review ?? { id: g.anyId }).id, isPart: String(key).includes('#'), usedOn: packOf.has(key) ? [] : (usedOn.get(key) ?? []),
      canAssemble: g.parts > 1, review: g.review ? { id: g.review.id, status: g.review.status } : null,
      panels: g.panels.map((p) => ({ id: p.id, label: sourceLabel(p), status: p.status, source: p.source || 'photo', hasNutrition: has.nutrition(p), hasIngredients: has.ingredients(p), hasContains: has.contains(p) })) };
    const pack = packOf.get(key);
    if (pack) {
      // A pack shows its items' panels. Its own photos are set aside, so they can't conflict.
      const items = pack.items.map((it) => { const o = by.get(it.key); return { key: it.key, product: it.product, state: o && !packOf.has(it.key) ? piece(o, 'nutrition').state : 'missing' }; });
      const none = { state: 'pack', from: [] };
      // A listing that uses one other listing's label (a six-pack of one bag) is a pack of one.
      const same = items.length === 1 && !String(items[0].key).includes('#');
      return { ...base, pack: { items, same, setAside: g.panels.length, complete: items.every((i) => i.state === 'approved') }, nutrition: none, ingredients: none, contains: none };
    }
    if (g.review) {
      // Reviewed as one product: every piece comes from the assembled record.
      const one = (kind) => (has[kind](g.review) ? { state: g.review.status === 'approved' ? 'approved' : 'pending', from: [{ id: g.review.id, label: 'product review' }] } : { state: 'missing', from: [] });
      return { ...base, nutrition: one('nutrition'), ingredients: one('ingredients'), contains: one('contains'), suggest: null };
    }
    const several = facts(g).length > 1;
    return { ...base, nutrition: piece(g, 'nutrition'), ingredients: piece(g, 'ingredients'), contains: piece(g, 'contains'), suggest: several ? suggest(key, g) : null };
  }).sort((a, b) => (a.pack ? 1 : 0) - (b.pack ? 1 : 0) || a.product.localeCompare(b.product)); // labels to check first, then the pages that only use them
}

export function buildBatch(rows, packs = []) {
  const by = new Map();
  const packKeys = new Set(packs.map((k) => k.product_key));
  for (const r of rows) {
    if (r.status !== 'approved') continue;
    const key = productKey(r);
    const g = by.get(key) ?? { handle: r.handle || '', product: r.product, productUrl: r.product_url, panels: [] };
    g.panels.push(r); by.set(key, g);
  }
  const singles = [...by.entries()].filter(([key]) => !packKeys.has(key)).map(([, g]) => {
    const withNutrition = g.panels.filter((p) => p.content.nutrients.length);
    const withIngredients = g.panels.filter((p) => p.content.ingredients);
    const problems = [];
    if (!g.handle) problems.push('This product has no store handle, so it can’t be matched to a product on the store.');
    if (g.handle.includes('#')) problems.push('This is one label inside a pack, not a product of its own. Sending a pack’s own labels to the store isn’t built yet.');
    if (withNutrition.length > 1) problems.push(`${withNutrition.length} approved sources carry nutrition facts (${withNutrition.map(sourceLabel).join(', ')}). Reject or delete all but one.`);
    if (withIngredients.length > 1 && new Set(withIngredients.map((p) => p.content.ingredients)).size > 1) problems.push(`${withIngredients.length} approved sources carry different ingredient lists (${withIngredients.map(sourceLabel).join(', ')}). Reopen all but one and clear its ingredients, or reject it.`);
    const base = withNutrition[0] ?? withIngredients[0];
    const merged = { ...base.content, ingredients: (withIngredients[0] ?? base).content.ingredients, contains: (withIngredients.find((p) => p.content.contains) ?? base).content.contains };
    const sent = g.panels.map((p) => p.sent_at).filter(Boolean).sort();
    const changedSince = sent.length === g.panels.length ? g.panels.some((p) => p.updated_at && p.sent_at && new Date(p.updated_at) > new Date(p.sent_at)) : true;
    return {
      handle: g.handle, product: g.product, productUrl: g.productUrl, panelIds: g.panels.map((p) => p.id), photos: g.panels.filter((p) => (p.source || 'photo') === 'photo').map((p) => p.position), sources: g.panels.map(sourceLabel),
      hasNutrition: withNutrition.length > 0, hasIngredients: withIngredients.length > 0, value: storePanel(merged), problems,
      sentAt: sent.length === g.panels.length ? sent[sent.length - 1] : null, sentHow: g.panels[0].sent_how || '', changedSinceSent: changedSince,
    };
  });
  // A pack carries no panel of its own: it names the products whose panels its page shows.
  const packed = packs.map((k) => {
    const problems = [];
    if (!k.handle) problems.push('This pack has no store handle, so it can’t be matched to a product on the store.');
    if (!k.items.length) problems.push('No products have been chosen for this pack.');
    for (const it of k.items) {
      const g = packKeys.has(it.key) ? null : by.get(it.key);
      if (!it.handle) problems.push(`${it.product} has no store handle.`);
      else if (it.handle.includes('#')) problems.push(`${it.product} is one of this pack’s own labels. Sending those to the store isn’t built yet.`);
      else if (!g || !g.panels.some((p) => p.content.nutrients.length)) problems.push(`${it.product} has no approved nutrition facts yet.`);
    }
    return { handle: k.handle, product: k.product, productUrl: k.product_url, pack: true, packKey: k.product_key, items: k.items.map((it) => ({ handle: it.handle, product: it.product })),
      panelIds: [], photos: [], sources: [], hasNutrition: false, hasIngredients: false, value: null, problems,
      sentAt: k.sent_at ?? null, sentHow: '', changedSinceSent: !k.sent_at || new Date(k.updated_at) > new Date(k.sent_at) };
  });
  return [...singles, ...packed].sort((a, b) => a.product.localeCompare(b.product));
}

export function checkContent(content) {
  const flags = []; const rows = [];
  for (const r of content.nutrients) {
    const n = NUTRIENTS.find((x) => x.key === r.key);
    const row = { ...r, label: n.label, indent: n.indent || 0, check: 'unverified', note: '' };
    if (r.amount === null) row.note = 'The label gives only a percentage; confirm it by eye.';
    else if (r.unit !== n.unit) { row.check = 'doubt'; row.note = `This is normally in ${n.unit}.`; }
    else if (n.dv && r.dailyValue !== null) {
      const expect = Math.round((r.amount / n.dv) * 100);
      if (dvFits(n, r.amount, r.dailyValue)) row.check = 'ok';
      else { row.check = 'doubt'; row.note = `${r.amount}${r.unit} would be about ${expect}% of the daily value, not ${r.dailyValue}%. ${mismatchHint(n, r.amount, r.dailyValue)}`; }
    } else if (!n.dv) row.note = 'No % Daily Value exists for this; confirm it by eye.';
    else row.note = n.dvOptional ? 'No % Daily Value given (labels may leave it off for protein); confirm by eye.' : 'No % Daily Value given; confirm by eye.';
    rows.push(row);
  }
  const get = (k) => rows.find((r) => r.key === k);
  const missing = CORE.filter((k) => !get(k));
  if (rows.length && missing.length) flags.push(`Missing: ${missing.map((k) => NUTRIENTS.find((n) => n.key === k).label).join(', ')}.`);
  let caloriesFromMacros = null;
  if (['totalFat', 'totalCarbohydrate', 'protein'].every((k) => get(k) && get(k).amount !== null)) {
    caloriesFromMacros = Math.round(9 * get('totalFat').amount + 4 * get('totalCarbohydrate').amount + 4 * get('protein').amount);
    if (content.calories !== null && Math.abs(caloriesFromMacros - content.calories) > Math.max(25, content.calories * 0.2)) {
      flags.push(`Calories are ${content.calories}, but the fat, carbohydrate and protein add up to about ${caloriesFromMacros}.`);
    }
  }
  if (rows.length && content.calories === null) flags.push('Calories are missing.');
  if (rows.length && !content.servingSize) flags.push('Serving size is missing.');
  if (rows.length && !content.servingsPerContainer) flags.push('Servings per container is missing. Most labels print it just above the serving size (“About 6 servings per pouch”). Add it from the photo, or leave it empty if the label has none.');
  const open = (content.servingSize || '').split('(').length - (content.servingSize || '').split(')').length;
  if (open !== 0) flags.push(`Serving size "${content.servingSize}" has a bracket that never ${open > 0 ? 'closes' : 'opens'}, so part of it was cut off. Complete it from the photo.`);
  // A part can't be bigger than the whole it belongs to (labels round, so allow 1).
  const amt = (k) => (get(k) && get(k).unit === NUTRIENTS.find((n) => n.key === k).unit ? get(k).amount : null);
  const partOf = (parts, whole, words) => {
    const have = parts.map(amt).filter((x) => x !== null); const w = amt(whole);
    if (!have.length || w === null) return;
    const sum = trim(have.reduce((x, y) => x + y, 0));
    if (sum > w + 1) { flags.push(`${words} (${sum}${get(whole).unit}) can't be more than ${get(whole).label} (${w}${get(whole).unit}). One of them is misread.`); for (const k of [...parts, whole]) if (get(k) && get(k).check === 'unverified') get(k).check = 'doubt'; }
  };
  partOf(['saturatedFat', 'transFat'], 'totalFat', 'Saturated plus trans fat');
  partOf(['dietaryFiber', 'totalSugars'], 'totalCarbohydrate', 'Fiber plus sugars');
  partOf(['addedSugars'], 'totalSugars', 'Added sugars');
  for (const r of rows) {
    const n = NUTRIENTS.find((x) => x.key === r.key);
    if (n.dv && r.amount !== null && r.unit === n.unit && r.dailyValue === 0 && r.amount / n.dv >= 0.03 && r.check !== 'doubt') { r.check = 'doubt'; r.note = `${r.amount}${r.unit} can't be 0% of the daily value.`; }
  }
  const low = `${content.ingredients} ${content.contains}`.toLowerCase();
  const allergensSeen = ALLERGENS.filter((a) => new RegExp(`\\b${a}\\b`).test(low));
  if (!allergensSeen.includes('fish') && /\b(tuna|salmon|sardines?|anchov|mackerel|cod|trout|herring)\b/.test(low)) allergensSeen.push('fish');
  if (allergensSeen.length && !content.contains) flags.push(`The ingredients mention ${allergensSeen.join(', ')}, and there is no "Contains:" line. Check whether the label has one.`);
  return { rows, flags, cutOff: open !== 0, caloriesFromMacros, allergensSeen, counts: { ok: rows.filter((r) => r.check === 'ok').length, doubt: rows.filter((r) => r.check === 'doubt').length, unverified: rows.filter((r) => r.check === 'unverified').length } };
}

/**
 * Why this content can't be approved yet, or null. The same bar for a panel read from a photo and for a change
 * a client sent: an unresolved doubt has to be dealt with (fixed, or explained in the note) before it can go
 * on a store, and a note only counts if it names each value it is excusing, so a note about one row can't wave
 * another through.
 */
export function approvalProblem(content, note = '') {
  if (!content.nutrients.length && !content.ingredients) return { message: 'There is nothing to approve: no nutrition facts and no ingredients.', code: 'empty' };
  const checks = checkContent(content);
  if (checks.cutOff) return { message: 'The serving size is cut off (a bracket never closes). Complete it from the photo, save, then approve.', code: 'cut_off', field: 'servingSize' };
  const unnamed = checks.rows.filter((r) => r.check === 'doubt' && !String(note || '').toLowerCase().includes(r.label.split(' ').pop().toLowerCase()));
  if (checks.counts.doubt && note && unnamed.length) return { message: `The note doesn't mention ${unnamed.map((r) => r.label).join(', ')}. Correct ${unnamed.length === 1 ? 'that value' : 'those values'}, or name ${unnamed.length === 1 ? 'it' : 'them'} in the note and say why the label really reads that way.`, code: 'doubts' };
  if (checks.counts.doubt && !note) return { message: `${checks.counts.doubt} value${checks.counts.doubt === 1 ? " still doesn't" : "s still don't"} add up. Correct ${checks.counts.doubt === 1 ? 'it' : 'them'}, or add a note saying why the label really reads that way.`, code: 'doubts' };
  return null;
}

const escHtml = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * The panel as real text for a product page: a proper table a screen reader can move through, the
 * ingredients and the allergen line. Plain markup with a few class names, no styling, so it takes the
 * store's own look. Only ever built from content a person has approved.
 */
export function panelHtml(content, { product = '' } = {}) {
  const rows = content.nutrients.map((r) => {
    const n = NUTRIENTS.find((x) => x.key === r.key);
    return `      <tr${n.indent ? ` class="nutrition-facts__sub nutrition-facts__sub--${n.indent}"` : ''}><th scope="row">${escHtml(n.label)}</th><td>${r.amount === null ? '' : `${r.lessThan ? 'Less than ' : ''}${r.amount}${r.unit}`}</td><td>${r.dailyValue === null ? '' : `${r.dailyValue}%`}</td></tr>`;
  }).join('\n');
  const parts = [];
  if (content.nutrients.length) {
    const basics = [
      content.servingsPerContainer ? `<strong>Servings per container:</strong> ${escHtml(content.servingsPerContainer)}` : '',
      content.servingSize ? `<strong>Serving size:</strong> ${escHtml(content.servingSize)}` : '',
      content.calories === null ? '' : `<strong>Calories per serving:</strong> ${content.calories}`,
    ].filter(Boolean);
    if (basics.length) parts.push(`  <p class="nutrition-facts__serving">${basics.join('<br>\n    ')}</p>`);
    parts.push(`  <table class="nutrition-facts__table">
    <caption>Nutrition facts${product ? ` for ${escHtml(product)}` : ''}</caption>
    <thead><tr><th scope="col">Nutrient</th><th scope="col">Amount per serving</th><th scope="col">% Daily Value</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  <p class="nutrition-facts__note">The % Daily Value tells you how much a nutrient in a serving of food contributes to a daily diet. 2,000 calories a day is used for general nutrition advice.</p>`);
  }
  if (content.ingredients) parts.push(`  <h3>Ingredients</h3>\n  <p>${escHtml(content.ingredients)}.</p>`);
  if (content.contains) parts.push(`  <p><strong>Contains:</strong> ${escHtml(content.contains)}.</p>`);
  return `<section class="nutrition-facts" aria-label="Nutrition facts and ingredients">\n  <h2>Nutrition facts</h2>\n${parts.join('\n')}\n</section>\n`;
}

/** Fetch a store's photo for the review page (the portal only shows images from its own address). */
export async function fetchPhoto(src, width = 1600) {
  const u = new URL(src);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Not a web address.');
  if (/cdn\.shopify\.com$|\/cdn\/shop\//.test(u.hostname + u.pathname)) { u.searchParams.set('width', String(width)); u.searchParams.set('format', 'pjpg'); }
  const res = await fetchPublic(u.href);
  const type = (res.headers.get('content-type') || '').split(';')[0];
  if (!/^image\/(jpeg|png|webp|avif|gif)$/.test(type)) throw new Error('That is not a photo.');
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > 12 * 1024 * 1024) throw new Error('That photo is too large.');
  return { buffer, type };
}

/* ============================================================ reading === */

let worker = null;
async function ocrWorker() {
  if (worker) return worker;
  const { createWorker } = await import('tesseract.js');
  // The English data ships with the app (no download at run time).
  const langPath = path.dirname(require.resolve('@tesseract.js-data/eng/4.0.0/eng.traineddata.gz'));
  worker = await createWorker('eng', 1, { langPath, cachePath: path.join(os.tmpdir(), 'accessrank-ocr'), gzip: true, logger: () => {} });
  return worker;
}
export async function closeOcr() { const w = worker; worker = null; if (w) await w.terminate().catch(() => {}); }

/**
 * Small print reads far better enlarged, in grey, with more contrast. The app's own Chromium does this
 * (so there's no image library to install): returns PNGs, the second one inverted for light-on-dark text.
 */
async function prepare(buffer, mime, { width = 2600, shrink = false } = {}) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.goto('about:blank');
    const out = await page.evaluate(async ({ b64, mime, width, shrink }) => {
      const blob = await (await fetch(`data:${mime};base64,${b64}`)).blob();
      const bmp = await createImageBitmap(blob);
      const scale = Math.min(4, shrink ? width / bmp.width : Math.max(1, width / bmp.width));
      const draw = (filter) => {
        const c = document.createElement('canvas'); c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
        const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.filter = filter; x.drawImage(bmp, 0, 0, c.width, c.height);
        return c.toDataURL('image/png').split(',')[1];
      };
      return { w: bmp.width, h: bmp.height, scale, plain: draw('grayscale(1) contrast(1.5)'), inverted: draw('grayscale(1) invert(1) contrast(1.5)') };
    }, { b64: buffer.toString('base64'), mime, width, shrink });
    return { width: out.w, height: out.h, scale: out.scale, images: [Buffer.from(out.plain, 'base64'), Buffer.from(out.inverted, 'base64')] };
  } finally { await page.close().catch(() => {}); }
}

/** Cut one area out of a photo and enlarge it, once per variant ({ scale, contrast }). box is in the photo's own pixels. */
async function cropRegion(buffer, mime, box, variants) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.goto('about:blank');
    const out = await page.evaluate(async ({ b64, mime, box, variants }) => {
      const bmp = await createImageBitmap(await (await fetch(`data:${mime};base64,${b64}`)).blob());
      return variants.map(({ scale, contrast }) => {
        const c = document.createElement('canvas'); c.width = Math.round(box.w * scale); c.height = Math.round(box.h * scale);
        const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.imageSmoothingQuality = 'high'; x.filter = `grayscale(1) contrast(${contrast})`;
        x.drawImage(bmp, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
        return c.toDataURL('image/png').split(',')[1];
      });
    }, { b64: buffer.toString('base64'), mime, box, variants });
    return out.map((b) => Buffer.from(b, 'base64'));
  } finally { await page.close().catch(() => {}); }
}

/**
 * Read the ingredients block on its own. The whole-photo reading goes line by line across the label, so an
 * address or table printed beside the ingredients gets stitched into them. Here the block is located from
 * the word positions, cut out, enlarged and read several times; what the readings agree on is kept.
 */
const wordsOf = (data) => { const words = []; for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const wd of l.words || []) words.push(wd); return words; };

/** light: the words are already located and the block is read once, not four times (used when Claude has read the photo too). */
async function readIngredientsBlock(w, buffer, mime, prep, { light = false, words: given = null } = {}) {
  let words = given;
  if (!words) {
    await w.setParameters({ tessedit_pageseg_mode: '11', user_defined_dpi: '300' });
    words = wordsOf((await w.recognize(prep.images[0], {}, { blocks: true, text: false })).data);
  }
  const found = ingredientsBox(words, Math.round(prep.width * prep.scale), Math.round(prep.height * prep.scale));
  if (!found) return null;
  // Back to the photo's own pixels, then enlarged so a line of text is about 46 pixels tall.
  const box = { x: found.x0 / prep.scale, y: found.y0 / prep.scale, w: (found.x1 - found.x0) / prep.scale, h: (found.y1 - found.y0) / prep.scale };
  if (box.w < 20 || box.h < 8) return null;
  const up = Math.min(8, Math.max(1, 46 / (found.lineHeight / prep.scale)));
  const cap = (s) => Math.min(s, 3200 / box.w, 3200 / box.h);
  const variants = [{ scale: cap(up), contrast: 1.5 }, { scale: cap(up * 1.35), contrast: 1.5 }, { scale: cap(up), contrast: 2.4 }, { scale: cap(up * 0.7), contrast: 1 }];
  const crops = await cropRegion(buffer, mime, box, light ? variants.slice(0, 1) : variants);
  const texts = [];
  await w.setParameters({ tessedit_pageseg_mode: '6', user_defined_dpi: '300' });
  for (const img of crops) texts.push((await w.recognize(img)).data.text || '');
  // One more witness: the words the whole-photo pass found inside the block, line by line.
  const inside = words.filter((x) => x.bbox.x0 >= found.x0 && x.bbox.x1 <= found.x1 && x.bbox.y0 >= found.y0 && x.bbox.y1 <= found.y1)
    .sort((a, b) => (Math.abs(a.bbox.y0 - b.bbox.y0) < found.lineHeight * 0.6 ? a.bbox.x0 - b.bbox.x0 : a.bbox.y0 - b.bbox.y0));
  if (inside.length) texts.push(inside.map((x) => x.text).join(' '));
  const lists = texts.map((t) => ingredientList(t)?.list ?? '');
  const starred = lists.some((l) => starMarks(l) !== l);
  const agreed = consensus(lists.map(starMarks));
  const said = texts.map((t) => { const m = t.match(/\b(may\s+contain|contains)\s*[:;]?\s*([^\n.]{2,120})/i); return m ? { kind: /^may/i.test(m[1]) ? 'may' : 'contains', text: m[2].replace(/\s+/g, ' ').trim() } : null; }).filter(Boolean);
  const statement = said.length ? { kind: said[0].kind, text: consensus(said.map((x) => x.text)).text.replace(/^([A-Z][A-Z ,&]+)$/, (t) => t.toLowerCase()) } : null;
  return { box: { x: box.x / prep.width, y: box.y / prep.height, w: box.w / prep.width, h: box.h / prep.height }, ingredients: agreed.text, uncertain: agreed.uncertain, starred, statement, passes: texts.length, readings: texts };
}

/**
 * Read one image. quick: one pass, enough to tell whether it's a panel at all.
 * light: a second witness beside Claude's reading. Three passes in place of nine: the label twice, and the
 * ingredients block once. Enough to catch a number or a word Claude and this reader disagree on.
 */
export async function readImage(buffer, { mime = 'image/jpeg', quick = false, light = false } = {}) {
  const w = await ocrWorker();
  const prep = await prepare(buffer, mime, { width: quick ? 1400 : light ? 2000 : 2600 });
  const readings = []; let confidence = 0; let words = null;
  // Sparse text finds the scattered cells of a table-style panel; block text keeps ingredient sentences together.
  const passes = quick ? [[prep.images[0], '11']] : light ? [[prep.images[0], '6'], [prep.images[0], '11']] : [[prep.images[0], '6'], [prep.images[0], '11'], [prep.images[1], '6'], [prep.images[0], '3']];
  for (const [img, psm] of passes) {
    await w.setParameters({ tessedit_pageseg_mode: psm, user_defined_dpi: '300' });
    const locate = light && psm === '11';
    const r = locate ? await w.recognize(img, {}, { blocks: true, text: true }) : await w.recognize(img);
    if (locate) words = wordsOf(r.data);
    readings.push(r.data.text || '');
    confidence = Math.max(confidence, r.data.confidence || 0);
  }
  let block = null;
  if (!quick && readings.some((t) => /ingredients?/i.test(t))) {
    try { block = await readIngredientsBlock(w, buffer, mime, prep, { light, words }); } catch (err) { log.debug('nutrition: ingredients block not read', { err: err.message }); }
  }
  return { readings, confidence: Math.round(confidence), width: prep.width, height: prep.height, block, light };
}

/** The cheap first look: one pass over a copy about 900 pixels wide, no enlarging. Returns the text. */
async function quickLook(buffer, mime, { resize = false } = {}) {
  const w = await ocrWorker();
  let image = buffer;
  // Shopify hands us a 900-pixel JPEG already. Anything else (a full-size original, WebP, AVIF) is converted first.
  if (resize || !/^image\/(jpeg|png|bmp)$/.test(mime)) image = (await prepare(buffer, mime, { width: 900, shrink: true })).images[0];
  await w.setParameters({ tessedit_pageseg_mode: '11', user_defined_dpi: '300' });
  const r = await w.recognize(image);
  return r.data.text || '';
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp' };
const mimeOf = (name, fallback = 'image/jpeg') => MIME[path.extname(String(name).split('?')[0]).toLowerCase()] || fallback;

/**
 * Fetch from a public address only. A store's product list is outside our control and could point a photo at
 * an internal address, so every hop is checked: the address itself, what its name resolves to, and each
 * redirect in turn (never followed blindly).
 */
async function fetchPublic(url, { timeoutMs = 20000 } = {}) {
  let next = url;
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(next);
    if (!/^https?:$/.test(u.protocol) || !isAllowedHopSync(u.href)) throw new Error('That address cannot be fetched.');
    await assertResolvesPublicly(u.hostname);
    const res = await fetch(u.href, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'AccessrankNutrition/0.2 (+https://accessrank.ai/bot)' }, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { next = new URL(res.headers.get('location'), u).href; continue; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }
  throw new Error('Too many redirects.');
}

/** Every product photo in a Shopify store, from its public product list. */
export async function listStoreImages(rawUrl, { product = null, maxProducts = 250 } = {}) {
  const { url } = await validateScanTarget(rawUrl);
  let res;
  try { res = await fetchPublic(new URL(`/products.json?limit=${Math.min(250, maxProducts)}`, url.origin).href); } catch (err) {
    throw Object.assign(new Error(`This site has no Shopify product list (${err.message}).`), { notShopify: true });
  }
  const type = res.headers.get('content-type') || '';
  if (!/json/.test(type)) throw Object.assign(new Error("The site didn't return a Shopify product list (it isn't a Shopify store, or it's showing a bot check)."), { notShopify: true });
  const { products = [] } = await res.json();
  const out = [];
  const all = products.map((p) => ({ title: p.title, handle: p.handle, url: new URL(`/products/${p.handle}`, url.origin).href }));
  for (const p of products) {
    if (product && p.handle !== String(product).replace(/^.*\/products\//, '').replace(/[/?#].*$/, '')) continue;
    for (const [i, img] of (p.images || []).entries()) {
      out.push({ product: p.title, handle: p.handle, productUrl: new URL(`/products/${p.handle}`, url.origin).href, src: img.src, alt: img.alt || '', position: i + 1, width: img.width, height: img.height });
    }
  }
  return { origin: url.origin, products: products.length, images: out, all };
}

const decode = (t) => String(t).replace(/&amp;/g, '&').replace(/&#0?39;|&apos;|&#8217;/g, "'").replace(/&quot;/g, '"').replace(/&#8211;|&ndash;/g, '-').replace(/\s+/g, ' ').trim();
const SKIP_IMAGE = /\.(svg|gif|ico)$|(logo|icon|sprite|avatar|favicon|placeholder|badge|payment|emoji|spinner)/i;

/** A photo's address as a candidate: the full-size original where the platform's pattern is known, the address as given as a fallback. */
function candidate(raw, base) {
  if (!raw || /^data:/i.test(raw)) return null;
  let u; try { u = new URL(decode(raw), base); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || SKIP_IMAGE.test(u.pathname)) return null;
  const given = u.href;
  // Wix: .../media/abc~mv2.jpg/v1/fill/w_500,h_500,.../abc~mv2.jpg  ->  .../media/abc~mv2.jpg
  const wix = u.href.match(/^(https?:\/\/static\.wixstatic\.com\/media\/[^/]+\.(?:jpe?g|png|webp))\/v1\//i);
  if (wix) return { src: wix[1], fallback: given, key: wix[1] };
  // WordPress: photo-300x300.jpg is a small copy of photo.jpg
  const wp = u.pathname.match(/^(.*)-\d{2,4}x\d{2,4}(\.\w+)$/);
  if (wp) { const big = new URL(u.href); big.pathname = wp[1] + wp[2]; return { src: big.href, fallback: given, key: big.origin + big.pathname }; }
  return { src: given, fallback: null, key: u.origin + u.pathname };
}

function imagesInHtml(html, pageUrl) {
  const base = (html.match(/<base[^>]+href=["']([^"']+)["']/i) || [])[1] || pageUrl;
  const seen = new Set(); const out = [];
  const add = (raw) => { const c = candidate(raw, base); if (!c || seen.has(c.key)) return; seen.add(c.key); out.push(c); };
  // Links straight to image files come first: on most product pages those are the full-size photos.
  for (const m of html.matchAll(/<a\b[^>]+href=["']([^"']+\.(?:jpe?g|png|webp|avif)(?:\?[^"']*)?)["']/gi)) add(m[1]);
  for (const tag of html.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
    const t = tag[0];
    const set = (t.match(/\b(?:data-)?srcset=["']([^"']+)["']/i) || [])[1];
    if (set) {
      const best = set.split(/,\s+/).map((c) => c.trim().split(/\s+/)).map(([u2, d]) => ({ u: u2, w: parseFloat(d) || 0 })).sort((x, y) => y.w - x.w)[0];
      if (best) add(best.u);
    }
    add((t.match(/\bdata-(?:src|large_image|zoom-image|full|original)=["']([^"']+)["']/i) || [])[1]);
    add((t.match(/\bsrc=["']([^"']+)["']/i) || [])[1]);
  }
  // Label images the page holds in its data but doesn't show until a tab or pop-up is opened.
  for (const c of labelImagesInData(html, pageUrl)) { if (!seen.has(c.key)) { seen.add(c.key); out.push({ ...c, fromPage: true }); } }
  const title = decode((html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || html.match(/<title[^>]*>([^<]{1,200})<\/title>/i) || [])[1] || '').slice(0, 120);
  return { title, images: out };
}

/**
 * Label images that are in a page but not on show. Many themes keep the nutrition panel out of the photo
 * gallery: it is an image in a tab, an accordion or a pop-up, and until someone opens that, its address is
 * only in the page's data (a JSON block, a template, an attribute), often escaped ("\\/\\/shop\\/files\\/x.png").
 * This reads the raw page, undoes the escaping and returns the images whose file name, or the words just
 * before them, say label ("Nutrition-Facts_Classic.png", or any image right after "Nutrition Facts").
 */
function labelImagesInData(html, pageUrl, { max = 6 } = {}) {
  const base = (html.match(/<base[^>]+href=["']([^"']+)["']/i) || [])[1] || pageUrl;
  const text = String(html).slice(0, 3_000_000)
    .replace(/\\u([0-9a-f]{4})/gi, (m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, '/').replace(/\\[nrt]/g, ' ').replace(/\\"/g, '"').replace(/&quot;|&#34;/g, '"').replace(/&amp;/g, '&').replace(/&#x2F;|&#47;/gi, '/').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const seen = new Set(); const out = [];
  for (const m of text.matchAll(/(?:https?:)?\/\/[^\s"'<>\\()]+?\.(?:jpe?g|png|webp|avif)(?:\?[^\s"'<>\\()]*)?/gi)) {
    const c = candidate(m[0], base);
    if (!c || seen.has(c.key)) continue;
    let name = c.key.split('/').pop(); try { name = decodeURIComponent(name); } catch { /* keep as is */ }
    const byName = /nutri|facts|ingredient|supplement|allergen|\bnfp\b/i.test(name);
    // Or the words just before it say so: "Nutrition Facts", then nothing but markup, then this image (and no other image in between).
    const raw = text.slice(Math.max(0, m.index - 240), m.index);
    const said = [...raw.matchAll(/nutrition(?:al)?(?:\s*(?:facts|info\w*|panel|label))?|supplement\s*facts/gi)].pop();
    const between = said ? raw.slice(said.index + said[0].length) : null;
    const byWords = between !== null && !/\.(?:jpe?g|png|webp|avif)\b/i.test(between) && /^\W{0,80}$/.test(between.replace(/<[^>]*>/g, ' ').replace(/<[^>]*$/, ' '));
    if (!byName && !byWords) continue;
    seen.add(c.key);
    // A sized copy on Shopify's CDN (…&width=800) is asked for again at the size the reader wants.
    let src = c.src; try { const u = new URL(src); if (/\/cdn\/shop\//.test(u.pathname)) { u.searchParams.delete('width'); u.searchParams.delete('height'); u.searchParams.delete('crop'); src = u.href; } } catch { /* keep as is */ }
    out.push({ src, fallback: c.fallback, key: c.key });
    if (out.length >= max) break;
  }
  return out;
}

/** The label images in one product page that its photo gallery doesn't hold (see labelImagesInData). Never throws. */
async function labelImagesInPage(pageUrl) {
  try {
    const { url } = await validateScanTarget(pageUrl);
    const res = await fetchPublic(url.href);
    if (!/html/.test(res.headers.get('content-type') || '')) return { images: [] };
    return { images: labelImagesInData(await res.text(), url.href) };
  } catch (err) { return { images: [], refused: /^HTTP (429|430|5\d\d)/.test(String(err.message)) }; }
}
export const _labelImagesInDataForTests = labelImagesInData;

/** For pages that build themselves with scripts (Wix, many custom sites): open the page in the app's browser and take the photos it shows. */
async function imagesInRenderedPage(pageUrl) {
  const browser = await getBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1600 }, serviceWorkers: 'block' });
  try {
    await ctx.route('**/*', (route) => (isAllowedHopSync(route.request().url()) && !['media', 'font', 'websocket'].includes(route.request().resourceType()) ? route.continue() : route.abort()));
    const page = await ctx.newPage();
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    // Scroll once so photos that load only when reached get their addresses.
    await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 900) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } window.scrollTo(0, 0); }).catch(() => {});
    const found = await page.evaluate(() => ({
      title: (document.querySelector('meta[property="og:title"]')?.content || document.title || '').slice(0, 120),
      images: [...document.images].filter((i) => (i.naturalWidth || i.width) >= 200).map((i) => i.currentSrc || i.src)
        .concat([...document.querySelectorAll('a[href]')].map((x) => x.href).filter((h) => /\.(jpe?g|png|webp|avif)(\?|$)/i.test(h))),
    }));
    const seen = new Set(); const out = [];
    for (const raw of found.images) { const c = candidate(raw, pageUrl); if (c && !seen.has(c.key)) { seen.add(c.key); out.push(c); } }
    return { title: decode(found.title), images: out };
  } finally { await ctx.close().catch(() => {}); }
}

/** The photos on one page, on any platform. Tries the page as sent; if that shows almost nothing, opens it in a browser. */
export async function listPageImages(rawUrl) {
  const { url } = await validateScanTarget(rawUrl);
  const res = await fetchPublic(url.href);
  if (!/html/.test(res.headers.get('content-type') || '')) throw new Error('That address is not a web page.');
  let found = imagesInHtml((await res.text()).slice(0, 3_000_000), url.href);
  if (found.images.length < 2) {
    const rendered = await imagesInRenderedPage(url.href).catch((err) => { log.debug('nutrition: rendering failed', { url: url.href, err: err.message }); return null; });
    if (rendered && rendered.images.length > found.images.length) found = rendered;
  }
  const title = found.title || decodeURIComponent(url.pathname.replace(/\/$/, '').split('/').pop() || url.hostname).replace(/[-_]+/g, ' ');
  return { origin: url.origin, title, images: found.images.map((c, i) => ({ product: title, handle: '', productUrl: url.href, src: c.src, fallback: c.fallback, alt: '', position: i + 1, fromPage: !!c.fromPage })) };
}

/** WooCommerce (WordPress) stores publish their products, photos included, at a standard public address. */
async function wooProducts(origin, max = 300) {
  const out = [];
  for (let pageNo = 1; pageNo <= 5 && out.length < max; pageNo++) {
    let res;
    try { res = await fetchPublic(`${origin}/wp-json/wc/store/v1/products?per_page=100&page=${pageNo}`); } catch { break; }
    if (!/json/.test(res.headers.get('content-type') || '')) break;
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows) || !rows.length) break;
    for (const p of rows) {
      const url = p.permalink || `${origin}/?p=${p.id}`;
      const images = (p.images || []).map((im, i) => ({ product: decode(p.name || ''), handle: p.slug || '', productUrl: url, src: im.src, fallback: null, alt: im.alt || im.name || '', position: i + 1 })).filter((im) => im.src);
      // The description often holds the nutrition photo too; the page itself is read when the gallery has no panel.
      out.push({ title: decode(p.name || ''), url, images, alsoPage: true });
    }
    if (rows.length < 100) break;
  }
  return out;
}

/** File names and descriptions that suggest a photo is a panel. */
const HINT = /nutri|facts|ingredient|label|panel|\bnfp\b|supplement|allergen|back[-_ ]?of|[-_ ]back\b|info/i;
const PRODUCT_PATH = /\/(products?|product-page|shop|store|item|items|p|menu)\/[^/?#]+\/?$/i;

/** Product pages from the site's sitemap (WordPress, Wix, Squarespace and most custom sites have one). */
async function sitemapProducts(origin, max = 300) {
  const start = new Set([`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`]);
  try {
    const robots = await (await fetchPublic(`${origin}/robots.txt`)).text();
    for (const m of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) start.add(m[1]);
  } catch { /* no robots.txt */ }
  const queue = [...start]; const done = new Set(); const products = new Map(); let files = 0;
  while (queue.length && files < 12 && products.size < max) {
    const next = queue.shift();
    if (done.has(next)) continue;
    done.add(next);
    let xml;
    try {
      if (new URL(next).origin !== origin) continue;
      const res = await fetchPublic(next);
      if (!/xml|text\/plain/.test(res.headers.get('content-type') || '')) continue;
      xml = (await res.text()).slice(0, 8_000_000);
    } catch { continue; }
    files += 1;
    if (/<sitemapindex/i.test(xml)) {
      const kids = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]));
      // Product sitemaps first; skip the ones that are plainly something else.
      kids.sort((x, y) => /product/i.test(y) - /product/i.test(x));
      queue.unshift(...kids.filter((k) => !/(post|blog|categor|tag|author|page-sitemap|pages-sitemap|event|forum)/i.test(k) || /product/i.test(k)).slice(0, 8));
      continue;
    }
    const allProducts = /product/i.test(next);
    for (const entry of xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
      const loc = decode((entry[1].match(/<loc>\s*([^<\s]+)\s*<\/loc>/i) || [])[1] || '');
      if (!loc || products.has(loc)) continue;
      let u; try { u = new URL(loc); } catch { continue; }
      if (u.origin !== origin || !(allProducts ? u.pathname.length > 1 : PRODUCT_PATH.test(u.pathname))) continue;
      if (/\/(product-category|product-tag|collections?|category)\//i.test(u.pathname)) continue;
      const named = decode((entry[1].match(/<image:title>\s*(?:<!\[CDATA\[)?([^<\]]+)/i) || [])[1] || '');
      const title = named || decodeURIComponent(u.pathname.replace(/\/$/, '').split('/').pop() || '').replace(/[-_]+/g, ' ');
      // Many sitemaps list each page's photos; when they do, the page needn't be opened at all.
      const images = [...entry[1].matchAll(/<image:loc>\s*(?:<!\[CDATA\[)?([^<\]\s]+)/gi)].map((m) => candidate(m[1], loc)).filter(Boolean)
        .map((c, i) => ({ product: title, handle: '', productUrl: loc, src: c.src, fallback: c.fallback, alt: '', position: i + 1 }));
      products.set(loc, { title, url: loc, images, alsoPage: true, titleGuess: !named });
      if (products.size >= max) break;
    }
  }
  return [...products.values()];
}

/**
 * What to go through for an address, on any platform. Each product has its photos, or is read from its page.
 *   a Shopify store            every product, from the store's product list
 *   a page that isn't the home page   just that page
 *   a WooCommerce store        every product, from its public product list
 *   any site with a sitemap    every product page the sitemap lists
 *   anything else              the home page
 */
export async function listSite(rawUrl, { product = null } = {}) {
  const { url } = await validateScanTarget(rawUrl);
  // A product page's address means that product, on Shopify as anywhere else.
  const fromPath = product ? null : (url.pathname.match(/\/products\/([^/]+)\/?$/) || [])[1] ?? null;
  try {
    const list = await listStoreImages(url.href, { product: product ?? (fromPath && decodeURIComponent(fromPath)) });
    if (fromPath && !list.images.length) throw Object.assign(new Error('That product is not on the store’s list.'), { notShopify: true });
    const byProduct = new Map();
    for (const img of list.images) { const g = byProduct.get(img.productUrl) ?? { title: img.product, url: img.productUrl, images: [] }; g.images.push(img); byProduct.set(img.productUrl, g); }
    return { origin: url.origin, platform: 'shopify', products: [...byProduct.values()], all: list.all };
  } catch (err) { if (!err.notShopify) throw err; }
  if (url.pathname.replace(/\/+$/, '') !== '') return { origin: url.origin, platform: 'page', products: [{ title: '', url: url.href, images: null }] };
  const woo = await wooProducts(url.origin).catch(() => []);
  if (woo.length) return { origin: url.origin, platform: 'woocommerce', products: woo };
  const mapped = await sitemapProducts(url.origin).catch(() => []);
  if (mapped.length) return { origin: url.origin, platform: 'sitemap', products: mapped };
  return { origin: url.origin, platform: 'page', products: [{ title: '', url: url.href, images: null }], noProductsFound: true };
}

/**
 * Go through a site's product photos, product by product, and read the nutrition and ingredient panels.
 * Works on Shopify, WooCommerce, and any site with a sitemap (Wix, Squarespace, custom); otherwise on the one
 * page given.
 *
 * Two things make this quick enough to cover a whole store:
 *  - The first look at a photo is cheap: a 900-pixel copy read once (about a second), only to see whether
 *    words like "Calories" or "Ingredients:" are there. Only a photo that passes gets the slow, careful read.
 *  - Photos are taken product by product, likeliest first: a name or description that says "nutrition",
 *    "ingredients" or "label", then from the last photo backwards (panels usually come after the lifestyle
 *    shots). A product is finished as soon as its nutrition facts and ingredients are both found, and the
 *    same photo used on several products is read once.
 *
 * (A "does it look like a label" score from a thumbnail was tried and dropped: pack shots and food photos
 * scored as high as real panels.)
 *
 * onProgress({ done, total, found, products, productsDone, product }) is called as it goes.
 */
export async function scanStore(rawUrl, { product = null, maxImages = 600, looksPerProduct = 10, budgetMs = 25 * 60 * 1000, onProgress = () => {}, onPanel = async () => {} } = {}) {
  const started = Date.now();
  const site = await listSite(rawUrl, { product });
  const shopify = site.platform === 'shopify';
  const perProduct = shopify ? looksPerProduct : site.platform === 'page' ? 40 : Math.max(looksPerProduct, 14);
  const sized = (src, w) => { if (!shopify) return src; const u = new URL(src); u.searchParams.set('width', String(w)); u.searchParams.set('format', 'pjpg'); return u.href; };
  const fetchImage = async (src, w) => {
    const r = await fetchPublic(sized(src, w));
    const type = (r.headers.get('content-type') || '').split(';')[0];
    if (!/^image\/(jpeg|png|webp|avif|bmp)$/.test(type)) throw new Error('not a photo');
    const buffer = Buffer.from(await r.arrayBuffer());
    if (buffer.length > 15 * 1024 * 1024) throw new Error('photo too large');
    return { buffer, type };
  };
  // The full-size original where we worked one out, else the address as the page gave it.
  const get = async (img, w) => { try { return await fetchImage(img.src, w); } catch (err) { if (!img.fallback) throw err; img.src = img.fallback; img.fallback = null; return fetchImage(img.src, w); } };
  const hinted = (img) => HINT.test(decodeURIComponent(img.src.split('?')[0].split('/').pop() || '')) || HINT.test(img.alt || '');

  const panels = []; const errors = []; const without = []; const seenSrc = new Set();
  let looked = 0; let total = 0; let productsDone = 0; let stopped = '';
  const report = (name) => onProgress({ done: looked, total, found: panels.length, products: site.products.length, productsDone, product: name || '' });

  for (const p of site.products) {
    if (looked >= maxImages) { stopped = `the limit of ${maxImages} photos was reached`; break; }
    if (Date.now() - started > budgetMs) { stopped = `the time limit of ${Math.round(budgetMs / 60000)} minutes was reached`; break; }
    let name = p.title;
    let gotNutrition = false; let gotIngredients = false; let looks = 0;
    const tryPhotos = async (list) => {
      // The same photo is often used on several products: one read is enough.
      const fresh = list.filter((img) => { const key = img.src.split('?')[0]; if (seenSrc.has(key)) return false; seenSrc.add(key); return true; });
      total += fresh.length;
      const order = fresh.sort((x, y) => (hinted(y) - hinted(x)) || (y.position - x.position));
      for (const img of order) {
        if (looks >= perProduct || looked >= maxImages || (gotNutrition && gotIngredients)) break;
        looks += 1; looked += 1;
        try {
          const small = await get(img, 900);
          if (!shopify && small.buffer.length < 8000) continue; // an icon, not a photo
          const kind = looksLikePanel(await quickLook(small.buffer, small.type, { resize: !shopify }));
          // The first look is lenient (small print is half-legible at this size); the careful read decides.
          if (kind.hits >= 2 || kind.ingredients) {
            const full = shopify ? await get(img, 2600) : small;
            const read = await readImage(full.buffer, { mime: full.type });
            const panel = parseRead(read); panel.flags.unshift(...tooSmall(read));
            if (panel.found.nutrition || panel.found.ingredients) {
              const found = { product: img.product || name, handle: img.handle || '', productUrl: img.productUrl || p.url, src: img.src, alt: img.alt || '', position: img.position, ocrConfidence: read.confidence, panel, readings: read.readings };
              panels.push(found);
              await onPanel(found);
              gotNutrition = gotNutrition || panel.found.nutrition; gotIngredients = gotIngredients || panel.found.ingredients;
            }
          }
        } catch (err) {
          log.debug('nutrition: image failed', { src: img.src, err: err.message });
          errors.push({ src: img.src, error: err.message.split('\n')[0] });
        }
        report(name);
      }
    };
    try {
      if (p.images && p.images.length) await tryPhotos(p.images);
      // No photos listed, or none of them was a panel: read the product's own page (the panel may sit in the description).
      if ((!p.images || p.alsoPage) && !(gotNutrition && gotIngredients) && !(gotNutrition && p.images?.length)) {
        const page = await listPageImages(p.url);
        if (page.title && (!name || p.titleGuess)) name = page.title; // the page's own title beats one guessed from its address
        await tryPhotos(page.images.map((img) => ({ ...img, product: name || page.title })));
      }
    } catch (err) {
      errors.push({ src: p.url, error: err.message.split('\n')[0] });
    }
    if (!gotNutrition && !gotIngredients) without.push(name || p.url);
    productsDone += 1;
    report(name);
  }
  return {
    ok: true, kind: 'nutrition-panels', version: NUTRITION_VERSION, store: site.origin, platform: site.platform, noProductsFound: !!site.noProductsFound,
    products: site.products.length, productsDone, productsWithout: without.slice(0, 300),
    imagesChecked: looked, imagesTotal: total, stopped, panels, errors, durationMs: Date.now() - started, pageOnly: site.platform === 'page',
    notes: ['Read by OCR. Every value must be checked against the photo by a person before it is used on a store.'],
  };
}

/* ===================================================== choosing the photos === */

/** A copy Claude can take: JPEG, PNG or WebP under the size limit; anything else is redrawn as a PNG. */
async function forAi(image, width) {
  if (AI_IMAGE_TYPES.test(image.type) && image.type !== 'image/gif' && image.buffer.length <= AI_IMAGE_MAX_BYTES && !width) return image;
  if (AI_IMAGE_TYPES.test(image.type) && image.type !== 'image/gif' && width && image.buffer.length <= 300 * 1024) return image;
  const prep = await prepare(image.buffer, image.type, { width: width || 2400, shrink: true });
  return { buffer: prep.images[0], type: 'image/png' };
}

/**
 * List a store's product photos and mark the ones that look like labels, for a person to confirm.
 * With Claude set up, small copies of the photos are shown to it a few at a time. Without it, only a photo
 * whose file name or description says so ("nutrition", "ingredients", "label") is marked.
 *
 * Returns { origin, platform, ai, aiError, products: [{ title, url, photos: [n] }], photos: [{ n, src, ... , facts, ingredients, picked }] }.
 */
export async function findLabelPhotos(rawUrl, { product = null, maxPhotos = 600, pageLabels = true, pagePauseMs = 250, onProgress = () => {} } = {}) {
  const site = await listSite(rawUrl, { product });
  const shopify = site.platform === 'shopify';
  const photos = []; const products = []; const seen = new Set(); let capped = false;
  let pagesRead = 0; let pagesRefused = 0; let fromPages = 0;
  const hinted = (img) => HINT.test(decodeURIComponent(img.src.split('?')[0].split('/').pop() || '')) || HINT.test(img.alt || '');
  // A store's product list only gives each photo gallery. The label is often elsewhere on the page (a tab, a
  // pop-up), so each product page is read once as well, a quarter of a second apart to go easy on the store.
  // If the store starts refusing, the rest are left alone. A page with a flavour switcher holds its sister
  // products' labels too, its own first; so each image goes to the page that lists it earliest.
  const pageImages = new Map(); const owner = new Map();
  if (shopify && pageLabels) {
    const rank = new Map();
    for (const p of site.products) {
      if (!p.images || !p.images.length || pagesRefused >= 2 || pagesRead >= 300) continue;
      if (pagesRead) await new Promise((r) => setTimeout(r, pagePauseMs));
      const page = await labelImagesInPage(p.url); pagesRead += 1;
      if (page.refused) pagesRefused += 1;
      const have = new Set(p.images.map((img) => img.src.split('?')[0].split('/').pop()));
      const extra = page.images.filter((c) => !have.has(c.key.split('/').pop()));
      pageImages.set(p.url, extra);
      extra.forEach((c, i) => { if (!rank.has(c.key) || i < rank.get(c.key)) { rank.set(c.key, i); owner.set(c.key, p.url); } });
      onProgress({ done: pagesRead, total: site.products.length, stage: 'pages' });
    }
  }
  // Page order only settles whose label is whose when every page could be read. The file name usually says the
  // flavour outright ("Nutrition-Facts_Zesty-Caesar.png"), so when it fits one other product better than the
  // page the image was given to, that product gets it, even one that was not asked for or whose page was not read.
  const found = new Map(); // image key -> image
  for (const list of pageImages.values()) for (const c of list) if (!found.has(c.key)) found.set(c.key, c);
  if (found.size && site.all?.length > 1) {
    const fit = titleMatcher(site.all.map((t) => t.title)); const titleAt = new Map(site.all.map((t) => [t.url, t.title]));
    for (const key of found.keys()) {
      let name = key.split('/').pop(); try { name = decodeURIComponent(name); } catch { /* keep as is */ }
      name = name.replace(/\.\w+$/, '').replace(/nutrition(?:al)?|supplement|facts?|ingredients?|allergens?|labels?|panels?|nfp|image|img/gi, ' ').replace(/[_\W]+/g, ' ');
      const fits = site.all.map((t) => ({ t, n: fit(name, t.title) })).sort((a, b) => b.n - a.n);
      const own = fit(name, titleAt.get(owner.get(key)) ?? '');
      if (fits[0].n > own && fits[0].n > fits[1].n) owner.set(key, fits[0].t.url);
    }
    const listed = new Set(site.products.map((p) => p.url));
    for (const t of site.all) if (!listed.has(t.url) && [...owner.values()].includes(t.url)) site.products.push({ title: t.title, url: t.url, images: [], labelsOnly: t.handle });
  }
  for (const p of site.products) {
    let images = p.images; let title = p.title;
    if ((!images || !images.length) && !p.labelsOnly) {
      const page = await listPageImages(p.url).catch(() => null);
      images = page ? page.images : [];
      if (page && page.title && (!title || p.titleGuess)) title = page.title;
    }
    if (found.size) {
      const mine = [...found.values()].filter((c) => owner.get(c.key) === p.url);
      images = images.concat(mine.map((c, i) => ({ product: title, handle: images[0]?.handle || p.labelsOnly || '', productUrl: images[0]?.productUrl || p.url, src: c.src, fallback: c.fallback, alt: '', position: images.length + i + 1, fromPage: true })));
    }
    const group = { title: title || p.url, url: p.url, photos: [] };
    for (const img of images) {
      const key = img.src.split('?')[0];
      if (seen.has(key)) continue;
      if (photos.length >= maxPhotos) { capped = true; break; }
      seen.add(key);
      const photo = { n: photos.length, src: img.src, fallback: img.fallback || null, alt: img.alt || '', position: img.position, product: img.product || title || '', handle: img.handle || '', productUrl: img.productUrl || p.url, hinted: hinted(img), fromPage: !!img.fromPage, facts: false, ingredients: false, looked: false, picked: false };
      if (photo.fromPage) fromPages += 1;
      photos.push(photo); group.photos.push(photo.n);
    }
    if (group.photos.length) products.push(group);
    onProgress({ done: 0, total: photos.length, stage: 'listing' });
    if (capped) break;
  }
  let ai = aiEnabled(); let aiError = '';
  if (ai) {
    const small = async (photo) => {
      const u = new URL(photo.src);
      if (shopify) { u.searchParams.set('width', '512'); u.searchParams.set('format', 'pjpg'); }
      let got;
      try { got = await fetchPhoto(u.href, 512); } catch (err) { if (!photo.fallback) throw err; got = await fetchPhoto(photo.fallback, 512); }
      if (got.buffer.length < 3000) throw new Error('an icon');
      return forAi({ buffer: got.buffer, type: got.type }, 512);
    };
    const batches = []; for (let i = 0; i < photos.length; i += 8) batches.push(photos.slice(i, i + 8));
    let done = 0; let next = 0;
    const worker = async () => {
      while (next < batches.length && !aiError) {
        const batch = batches[next++];
        const loaded = (await Promise.all(batch.map((ph) => small(ph).then((image) => ({ ph, image }), () => null)))).filter(Boolean);
        if (loaded.length) {
          try {
            const answers = await classifyPhotos(loaded.map((x) => x.image));
            loaded.forEach((x, i) => { x.ph.facts = answers[i].facts; x.ph.ingredients = answers[i].ingredients; x.ph.looked = answers[i].answered; });
          } catch (err) { aiError = err.message; log.warn('nutrition: claude could not sort photos', { err: err.message }); }
        }
        done += batch.length;
        onProgress({ done, total: photos.length, stage: 'looking' });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (aiError && !photos.some((ph) => ph.looked)) ai = false;
  }
  for (const ph of photos) ph.picked = ph.looked ? (ph.facts || ph.ingredients) : ph.hinted;
  return { origin: site.origin, platform: site.platform, ai, aiError, capped, products, photos, fromPages, pagesRead, pagesRefused: pagesRefused >= 2 };
}

/**
 * Read the photos a person chose. Each is read by the free reader and, when Claude is set up, by Claude at
 * the same time; mergeAi puts the two together. Same result shape as scanStore.
 */
export async function readPhotos(chosen, { shopify = false, store = '', onProgress = () => {}, onPanel = async () => {} } = {}) {
  const started = Date.now();
  const panels = []; const errors = []; const unread = []; let looked = 0; let aiError = ''; let aiEmpty = 0;
  const names = new Set(chosen.map((c) => c.productUrl));
  for (const img of chosen) {
    onProgress({ done: looked, total: chosen.length, found: panels.length, products: names.size, productsDone: 0, product: img.product, aiError, aiEmpty });
    try {
      let full;
      try { full = await fetchPhoto(img.src, 2600); } catch (err) { if (!img.fallback) throw err; full = await fetchPhoto(img.fallback, 2600); }
      const mime = full.type;
      // Claude first: it answers in seconds. When it has read the label, the free reader only needs to be a
      // second witness (three passes); when it hasn't, the free reader does its full nine.
      const ai = aiEnabled() && !aiError
        ? await forAi({ buffer: full.buffer, type: mime }).then((image) => readLabel(image, NUTRIENT_LIST)).catch((err) => { aiError = err.message; log.warn('nutrition: claude could not read a photo', { err: err.message }); return null; })
        : null;
      const read = await readImage(full.buffer, { mime, light: !!(ai && (ai.nutrients.length || ai.ingredients)) });
      let panel = parseRead(read); panel.flags.unshift(...tooSmall(read));
      let content = null;
      if (ai && (ai.nutrients.length || ai.ingredients)) ({ content, panel } = mergeAi(panel, ai));
      else if (ai) { aiEmpty += 1; panel.flags.push('Claude returned nothing for this photo, so these values are from the free reader alone. Check every one.'); }
      else if (aiError) panel.flags.push('Claude could not be used for this photo, so these values are from the free reader alone. Check every one.');
      if (panel.found.nutrition || panel.found.ingredients) {
        const found = { product: img.product, handle: img.handle || '', productUrl: img.productUrl, src: img.src, alt: img.alt || '', position: img.position, ocrConfidence: read.confidence, panel, readings: read.readings, content: content ?? toContent(panel), ai: ai ? { ...ai } : null, fromPage: !!img.fromPage };
        panels.push(found);
        await onPanel(found);
      } else unread.push(`${img.product || 'photo'}, photo ${img.position}`);
    } catch (err) {
      log.debug('nutrition: chosen photo failed', { src: img.src, err: err.message });
      errors.push({ src: img.src, error: err.message.split('\n')[0] });
      unread.push(`${img.product || 'photo'}, photo ${img.position}`);
    }
    looked += 1;
  }
  onProgress({ done: looked, total: chosen.length, found: panels.length, products: names.size, productsDone: names.size, product: '' });
  return {
    ok: true, kind: 'nutrition-panels', version: NUTRITION_VERSION, store, platform: shopify ? 'shopify' : 'chosen', noProductsFound: false,
    products: names.size, productsDone: names.size, productsWithout: [], unread, aiError, aiEmpty,
    imagesChecked: looked, imagesTotal: chosen.length, stopped: '', panels, errors, durationMs: Date.now() - started, pageOnly: false, chosen: true,
    notes: ['Read by OCR and, where set up, by Claude. Every value must be checked against the photo by a person before it is used on a store.'],
  };
}

/** Read image files on disk (for a photo saved from a store, or a label file from a client). */
const tooSmall = (read) => (read.confidence < 70 ? [`The text in this photo is too small or soft to read reliably (OCR confidence ${read.confidence}%). Ask the client for a larger image or the label file.`] : []);

export async function scanFiles(files) {
  const started = Date.now(); const panels = []; const errors = [];
  for (const file of files) {
    try {
      const buffer = fs.readFileSync(file); const mime = mimeOf(file, 'image/png');
      const read = await readImage(buffer, { mime });
      const panel = parseRead(read); panel.flags.unshift(...tooSmall(read));
      panels.push({ product: path.basename(file), handle: '', productUrl: '', src: `data:${mime};base64,${buffer.toString('base64')}`, file, alt: '', position: 1, ocrConfidence: read.confidence, panel, readings: read.readings });
    } catch (err) { errors.push({ src: file, error: err.message.split('\n')[0] }); }
  }
  return { ok: true, kind: 'nutrition-panels', version: NUTRITION_VERSION, store: 'files', products: 0, imagesChecked: files.length, imagesTotal: files.length, panels, errors, durationMs: Date.now() - started, notes: ['Read by OCR. Every value must be checked against the photo by a person before it is used on a store.'] };
}

/* ============================================================ review page === */

const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const WORD = { ok: 'Checks out', doubt: 'Check this', unverified: 'Confirm by eye' };

/** One self-contained page: each photo beside what was read from it, doubtful values marked. */
export function reviewHtml(result) {
  const rows = (p) => p.nutrients.map((r) => `<tr class="${r.check}"><th scope="row" class="i${r.indent}">${esc(r.label)}</th><td>${r.lessThan ? '&lt;' : ''}${r.amount}${esc(r.unit)}</td><td>${r.dailyValue === null ? '' : `${r.dailyValue}%`}</td><td><strong>${WORD[r.check]}</strong>${r.note ? ` · ${esc(r.note)}` : ''}</td></tr>`).join('');
  const one = (x, i) => {
    const p = x.panel;
    return `<section aria-labelledby="p${i}">
<h2 id="p${i}">${esc(x.product)}${x.position > 1 ? ` <span class="muted">photo ${x.position}</span>` : ''}</h2>
<p class="muted">${x.productUrl ? `<a href="${esc(x.productUrl)}">${esc(x.productUrl)}</a> · ` : ''}OCR confidence ${x.ocrConfidence}% · ${p.counts.ok} checked, ${p.counts.doubt} doubtful, ${p.counts.unverified} to confirm by eye</p>
<div class="pair">
<div class="photo"><a href="${esc(x.src)}"><img src="${esc(x.src)}" alt="The product photo this was read from. Open it full size to compare." loading="lazy"></a></div>
<div class="read">
${p.flags.length ? `<h3>Check first</h3><ul class="flags">${p.flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
${p.found.nutrition ? `<h3>Nutrition facts</h3>
<p>${p.servingsPerContainer ? `${esc(p.servingsPerContainer)} serving${p.servingsPerContainer === '1' ? '' : 's'} per container · ` : ''}Serving size: ${p.servingSize ? esc(p.servingSize) : '<strong>not read</strong>'} · Calories: ${p.calories === null ? '<strong>not read</strong>' : p.calories}${p.caloriesFromMacros ? ` <span class="muted">(fat, carbohydrate and protein add up to about ${p.caloriesFromMacros})</span>` : ''}</p>
<table><thead><tr><th scope="col">Nutrient</th><th scope="col">Amount</th><th scope="col">% Daily Value</th><th scope="col">Check</th></tr></thead><tbody>${rows(p)}</tbody></table>` : '<p>No nutrition facts were read from this photo.</p>'}
<h3>Ingredients</h3><p>${p.ingredients ? esc(p.ingredients) : '<strong>Not read.</strong>'}</p>
<h3>Allergens</h3><p>${p.contains ? `Contains: ${esc(p.contains)}` : 'No "Contains:" line was read.'}${p.allergensSeen.length ? ` Mentioned in the ingredients: ${esc(p.allergensSeen.join(', '))}.` : ''}</p>
<details><summary>Raw text as read</summary><pre>${esc(x.readings.join('\n\n----------\n\n'))}</pre></details>
</div></div></section>`;
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Nutrition panels to review: ${esc(result.store)}</title>
<style>
body{font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1b1b1f;background:#fff;margin:0;padding:32px 40px 80px}
h1{font-size:28px;margin:0 0 8px}h2{font-size:22px;margin:0 0 4px}h3{font-size:16px;margin:22px 0 6px}
p{margin:6px 0}a{color:#27408b}.muted{color:#5c5f6a;font-weight:400;font-size:14px}
section{border-top:1px solid #d9dbe1;padding-top:28px;margin-top:36px}
.pair{display:grid;grid-template-columns:minmax(260px,42%) 1fr;gap:36px;align-items:start;margin-top:14px}
.photo img{width:100%;height:auto;display:block;border:1px solid #d9dbe1}
table{border-collapse:collapse;width:100%;margin-top:6px}th,td{text-align:left;padding:7px 12px 7px 0;border-bottom:1px solid #e4e6eb;vertical-align:top;font-size:15px}
thead th{font-size:13px;color:#5c5f6a}th.i1{padding-left:18px;font-weight:400}th.i2{padding-left:36px;font-weight:400}
tr.doubt td:last-child,tr.doubt td:nth-child(2),tr.doubt td:nth-child(3){color:#a3260f}tr.ok td:last-child strong{color:#1c6b3a}
.flags{margin:4px 0;padding-left:20px;color:#a3260f}pre{white-space:pre-wrap;font-size:12.5px;background:#f5f6f8;padding:12px;overflow:auto}
summary{cursor:pointer;margin-top:18px;color:#27408b}
@media (max-width:820px){.pair{grid-template-columns:1fr}body{padding:20px}}
</style></head><body>
<h1>Nutrition panels to review</h1>
<p>${esc(result.store)} · ${result.panels.length} panel${result.panels.length === 1 ? '' : 's'} found in ${result.imagesChecked} photo${result.imagesChecked === 1 ? '' : 's'}${result.imagesTotal > result.imagesChecked ? ` (of ${result.imagesTotal}; the rest were not checked)` : ''} · took ${Math.round(result.durationMs / 1000)} seconds</p>
<p><strong>These values were read by a machine and are not yet safe to publish.</strong> Compare every number, ingredient and allergen with the photo. "Checks out" means the amount and its % Daily Value agree with each other, which catches most misreads but not all. "Check this" means something doesn't add up. "Confirm by eye" means there was nothing to check it against.</p>
${result.panels.length ? result.panels.map(one).join('\n') : '<p>No nutrition or ingredient panels were found in the photos checked.</p>'}
${result.errors.length ? `<section><h2>Photos that couldn't be read</h2><ul>${result.errors.map((e) => `<li>${esc(e.src).slice(0, 140)}: ${esc(e.error)}</li>`).join('')}</ul></section>` : ''}
</body></html>`;
}

export default { parsePanel, looksLikePanel, readImage, scanStore, scanFiles, listStoreImages, listSite, listPageImages, reviewHtml, closeOcr, toContent, cleanContent, checkContent, panelHtml, fetchPhoto, NUTRIENT_LIST, NUTRITION_VERSION };
