import express from 'express';
import crypto from 'node:crypto';
import { log } from '../lib/logger.js';
import { getStore, isUuid } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, clearSessionCookie } from '../lib/portal.js';
import { nutritionRepo } from '../lib/nutrition-store.js';
import { scanStore, findLabelPhotos, readPhotos, chooseSources, sortByLabel, toContent, cleanContent, checkContent, panelHtml, fetchPhoto, buildBatch, productOverview, productKey, sourceLabel, factDiffs, NUTRIENT_LIST, NUTRITION_VERSION } from '../lib/nutrition.js';
import { storeAccess, sendToShopify } from '../lib/nutrition-send.js';
import { aiEnabled, checkAi } from '../lib/nutrition-ai.js';

/**
 * Team API for nutrition panels (server/lib/nutrition.js), mounted at /api/portal/nutrition.
 *
 * A scan goes through a store's product photos, reads the ones that are nutrition or ingredient panels with
 * OCR, and saves each as "pending". A person then compares it with the photo, corrects it, and approves or
 * rejects it. Only approved content can be turned into markup for a product page. Team only: clients get
 * "not found". The only thing that writes to a store is a batch a person sends (POST /batch), and it carries
 * approved panels only.
 */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const staffOnly = wrap(async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await sessionFor(await getStore(), req);
  if (!session) throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  if (!isStaff(session)) throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  req.portal = session;
  next();
});
const who = (req) => String(req.portal.name || req.portal.email || 'Accessrank team').slice(0, 120);
const notFound = () => new PortalError('That panel is no longer here.', { code: 'not_found', status: 404 });

/* --- scans: one at a time (reading photos is heavy), progress kept in memory --------------------------- */
const scans = new Map();
/** When this server started. A list or scan that began before that was lost in a restart, so the page is told at once. */
const STARTED = Date.now();
function lost(req, what) {
  const began = Date.parse(String(req.query.began ?? ''));
  if (Number.isFinite(began) && began < STARTED) return new PortalError(what, { code: 'restarted', status: 410 });
  return null;
}
const scanSummary = (s) => ({ id: s.id, url: s.url, product: s.product, status: s.status, startedAt: s.startedAt, finishedAt: s.finishedAt || null, startedBy: s.startedBy, done: s.done, total: s.total, found: s.found, saved: s.saved, kept: s.kept, pageOnly: !!s.pageOnly, platform: s.platform || '', noProductsFound: !!s.noProductsFound, products: s.products || 0, productsDone: s.productsDone || 0, productName: s.productName || '', productsWithout: s.productsWithout || [], stopped: s.stopped || '', photos: s.photos || 0, error: s.error || null, chosen: !!s.chosen, unread: s.unread || [], aiError: s.aiError || '', aiEmpty: s.aiEmpty || 0, reviews: s.reviews || 0, packs: s.packs || [], moved: s.moved || 0, same: s.same || 0, parts: s.parts || 0 });
/**
 * After the chosen photos are read: every product with more than one label photo gets its product review
 * prepared, so the reviewer opens one record per product instead of one per photo. Products whose photos all
 * name other products are reported as likely packs. Nothing is approved here.
 */
async function prepareReviews(repo, store, panels, scan) {
  scan.reviews = 0; scan.packs = []; scan.moved = 0; scan.parts = 0;
  const stores = [...new Set(panels.map((p) => new URL(p.productUrl).origin))];
  for (const st of stores) {
    // First put every photo with the label it carries, then put each label's photos together.
    const sorted = await sortLabels(repo, st, scan.startedBy);
    scan.moved += sorted.moved; scan.parts += sorted.parts; scan.packs.push(...sorted.packs);
    scan.same = (scan.same || 0) + sorted.same; scan.reviews += await refreshReviews(repo, st, scan.startedBy);
  }
}

/**
 * One panel per label: move each waiting photo reading to the product, or the named part of a pack, that its
 * label belongs to (see sortByLabel), and record as packs the pages left with nothing of their own. Readings a
 * person has edited or reviewed are never moved. Returns { moved, parts, packs: [names] }.
 */
async function sortLabels(repo, store, by) {
  const rows = (await Promise.all((await repo.list({ store })).map((r) => repo.get(r.id)))).filter(Boolean);
  const { moves, packs } = sortByLabel(rows);
  let moved = 0; let parts = 0; let same = 0;
  const stuck = new Set(); // pages with a reading that could not be moved (someone has edited or reviewed it)
  for (const m of moves) {
    if (!(await repo.rehome(m.id, { product: m.product, handle: m.handle, productUrl: m.productUrl, home: m.home }))) { if (m.home) stuck.add(m.home.handle || m.home.productUrl || m.home.product); continue; }
    if (m.kind === 'part') parts += 1; else if (m.kind === 'product' && !m.same) moved += 1;
  }
  const have = new Map((await repo.packs(store)).map((k) => [k.product_key, k]));
  const made = [];
  for (const k of packs) {
    if (stuck.has(k.key)) continue;
    // A pack already on record is brought up to date when its labels are now filed differently, unless it has been sent.
    const old = have.get(k.key);
    if (old && (old.sent_at || JSON.stringify(old.items.map((i) => i.key).sort()) === JSON.stringify(k.items.map((i) => i.key).sort()))) continue;
    await repo.setPack({ store, key: k.key, product: k.product, handle: k.handle || '', productUrl: k.productUrl || '', items: k.items, by });
    if (k.same) same += 1; else if (!old) made.push(k.product);
  }
  if (moved || parts || same || made.length) log.info('nutrition labels sorted', { store, moved, parts, same, packs: made.length, by });
  return { moved, parts, same, packs: made };
}

/**
 * Prepare one review per label with more than one photo. Reviews prepared automatically that nobody has
 * opened and changed are made again, because sorting may have given a label more photos or taken some away.
 * A review a person has edited, approved or rejected is left exactly as it is. Returns how many new ones were prepared.
 */
async function refreshReviews(repo, store, by) {
  let removed = 0;
  for (const r of await repo.list({ store })) {
    if (r.source !== 'assembled' || r.status !== 'pending') continue;
    const full = await repo.get(r.id);
    // Prepared automatically and never saved by a person (reviews made before this was recorded are judged by their dates).
    const untouched = full?.read?.review?.auto && !full.read.review.touched && Math.abs(new Date(full.updated_at) - new Date(full.created_at)) < 2000;
    if (untouched && await repo.remove(r.id)) removed += 1;
  }
  const groups = new Map();
  for (const r of await repo.list({ store })) { if (r.status === 'rejected') continue; const k = productKey(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  let made = 0;
  for (const rows of groups.values()) {
    if (rows.some((r) => r.source === 'assembled')) continue;
    const parts = rows.filter((r) => r.status !== 'set_aside');
    if (parts.length < 2) continue;
    try { if ((await buildReview(repo, parts[0], parts, by, { auto: true })).row) made += 1; }
    catch (err) { log.warn('nutrition: product review could not be prepared', { product: parts[0].product, err: err.message }); }
  }
  return Math.max(0, made - removed); // the ones that are new, not the ones made again
}

/** Photo lists waiting for a person to choose from (see POST /finds). Kept in memory like scans. */
const finds = new Map();
const findSummary = (f, { full = false } = {}) => ({
  id: f.id, url: f.url, product: f.product, status: f.status, startedAt: f.startedAt, finishedAt: f.finishedAt || null, done: f.done, total: f.total, stage: f.stage, error: f.error || null,
  ...(full && f.result ? {
    store: f.result.origin, platform: f.result.platform, ai: f.result.ai, aiError: f.result.aiError, capped: f.result.capped, fromPages: f.result.fromPages || 0, pagesRefused: !!f.result.pagesRefused,
    products: f.result.products.map((p) => ({ title: p.title, url: p.url, photos: p.photos })),
    photos: f.result.photos.map((ph) => ({ n: ph.n, position: ph.position, alt: ph.alt, facts: ph.facts, ingredients: ph.ingredients, looked: ph.looked, picked: ph.picked, fromPage: !!ph.fromPage })),
  } : {}),
});
function pruneFinds() {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const [id, f] of finds) if (f.status !== 'running' && Date.parse(f.startedAt) < cutoff) finds.delete(id);
  // Thumbnails are held per list; keep the newest few lists only.
  const done = [...finds.values()].filter((f) => f.status !== 'running');
  for (const f of done.slice(0, Math.max(0, done.length - 4))) finds.delete(f.id);
}
function pruneScans() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, s] of scans) if (s.status !== 'running' && Date.parse(s.startedAt) < cutoff) scans.delete(id);
}
function cleanUrl(raw) {
  let v = String(raw ?? '').trim();
  if (!v) throw new PortalError("Enter the store's address.", { code: 'url_required', field: 'url', status: 400 });
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  return v.slice(0, 500);
}
function cleanProduct(raw) {
  const v = String(raw ?? '').trim().replace(/^.*\/products\//, '').replace(/[/?#].*$/, '');
  if (!v) return null;
  if (!/^[\w\-%.]{1,200}$/.test(v)) throw new PortalError('The product should be its address on the store, like /products/some-product.', { code: 'bad_product', field: 'product', status: 400 });
  return v;
}

/** A panel as the page needs it: content with its checks worked out fresh. */
function view(row, { full = false } = {}) {
  const checks = checkContent(row.content);
  const out = {
    id: row.id, store: row.store, product: row.product, handle: row.handle, productUrl: row.product_url, position: row.position, source: row.source || 'photo', label: sourceLabel(row),
    ocrConfidence: row.ocr_confidence, status: row.status, note: row.note, editedBy: row.edited_by, reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at, updatedAt: row.updated_at, counts: checks.counts, flags: checks.flags.length,
    hasNutrition: row.content.nutrients.length > 0, hasIngredients: !!row.content.ingredients,
    sentAt: row.sent_at ?? null, sentBy: row.sent_by ?? '', sentHow: row.sent_how ?? '',
  };
  if (full) Object.assign(out, { content: row.content, checks, readFlags: row.read?.panel?.flags ?? [], readings: row.read?.readings ?? [], imageUrl: row.image_url, block: row.read?.panel?.block ?? null, readers: row.read?.panel?.readers ?? 1, labelName: row.read?.ai?.labelName ?? '' });
  return out;
}

export const nutrition = express.Router();
nutrition.use(staffOnly);

nutrition.get('/', wrap(async (req, res) => {
  pruneScans();
  const repo = nutritionRepo(await getStore());
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const store = typeof req.query.store === 'string' && req.query.store ? req.query.store.slice(0, 300) : null;
  const [stores, rows] = await Promise.all([repo.stores(), repo.list({ store, status })]);
  res.json({ ok: true, version: NUTRITION_VERSION, ai: aiEnabled(), nutrients: NUTRIENT_LIST, stores, panels: rows.map((r) => view(r)), scans: [...scans.values()].reverse().slice(0, 10).map(scanSummary) });
}));

nutrition.post('/scans', wrap(async (req, res) => {
  pruneScans();
  // Either a whole-store scan, or the photos a person ticked on a list made by POST /finds.
  let chosen = null; let chosenFrom = null;
  if (req.body?.find !== undefined) {
    chosenFrom = finds.get(String(req.body.find));
    if (!chosenFrom || !chosenFrom.result) throw new PortalError('That list of photos is no longer here. Find the label photos again.', { code: 'not_found', status: 404 });
    const want = [...new Set((Array.isArray(req.body.photos) ? req.body.photos : []).map(Number))].filter((n) => Number.isInteger(n) && chosenFrom.result.photos[n]);
    if (!want.length) throw new PortalError('Tick at least one photo to read.', { code: 'invalid', status: 400 });
    if (want.length > 200) throw new PortalError('That is more than 200 photos. Untick some, or read them in two goes.', { code: 'invalid', status: 400 });
    chosen = want.map((n) => chosenFrom.result.photos[n]);
  }
  const url = chosenFrom ? chosenFrom.url : cleanUrl(req.body?.url);
  const product = chosenFrom ? '' : cleanProduct(req.body?.product);
  const maxImages = Math.min(1500, Math.max(1, Number(req.body?.max) || 600));
  if ([...scans.values()].some((s) => s.status === 'running')) {
    throw new PortalError('A scan is already running. Wait for it to finish, then start the next.', { code: 'busy', status: 429 });
  }
  const scan = { id: crypto.randomUUID(), url, product, status: 'running', startedAt: new Date().toISOString(), startedBy: who(req), done: 0, total: 0, found: 0, saved: 0, kept: 0, error: null };
  scans.set(scan.id, scan);
  log.info('nutrition scan started', { url, by: scan.startedBy });
  const repo = nutritionRepo(await getStore());
  if (chosen) scan.chosen = true;
  const run = (handlers) => (chosen
    ? readPhotos(chosen, { shopify: chosenFrom.result.platform === 'shopify', store: chosenFrom.result.origin, ...handlers })
    : scanStore(url, { product, maxImages, ...handlers }));
  run({
    onProgress: ({ done, total, found, products, productsDone, product: name, aiError, aiEmpty }) => Object.assign(scan, { done, total, found, products, productsDone, productName: name, ...(aiError ? { aiError } : {}), ...(aiEmpty ? { aiEmpty } : {}) }),
    onPanel: async (p) => {
      const id = await repo.saveRead({
        store: new URL(p.productUrl).origin, product: p.product, handle: p.handle, productUrl: p.productUrl, imageUrl: p.src, position: p.position,
        ocrConfidence: p.ocrConfidence, read: { panel: p.panel, readings: p.readings.map((t) => String(t).slice(0, 6000)), ...(p.ai ? { ai: p.ai } : {}), ...(p.fromPage ? { fromPage: true } : {}) }, content: p.content ?? toContent(p.panel),
      });
      if (id) scan.saved += 1; else scan.kept += 1; // kept: already edited or reviewed, so left alone
    },
  })
    .then((r) => { scan.status = 'done'; scan.total = r.imagesChecked; scan.photos = r.imagesTotal; scan.pageOnly = r.pageOnly; scan.platform = r.platform; scan.noProductsFound = r.noProductsFound; scan.products = r.products; scan.productsDone = r.productsDone; scan.productsWithout = r.productsWithout.slice(0, 60); scan.stopped = r.stopped; scan.unread = (r.unread || []).slice(0, 40); scan.aiError = r.aiError || ''; scan.aiEmpty = r.aiEmpty || 0;
      return r.chosen ? prepareReviews(repo, r.store, r.panels, scan) : null; })
    .catch((err) => {
      scan.status = 'failed';
      const raw = String(err.message || err).split('\n')[0];
      scan.error = /^HTTP 40[34]/.test(raw) ? "that address couldn't be opened (the site answered “not found” or refused us). Check the address, or give the address of one product page"
        : /^HTTP 429|^HTTP 5/.test(raw) ? 'the site is refusing automated visits right now. Try again later' : raw.replace(/\.$/, '').slice(0, 200);
      log.error('nutrition scan failed', { url, err: err.message });
    })
    .finally(() => { scan.finishedAt = new Date().toISOString(); });
  res.status(202).json({ ok: true, scan: scanSummary(scan) });
}));

/**
 * Step one of the quick way in: list a store's product photos and mark the ones that look like labels
 * (Claude looks at small copies when it is set up; otherwise file names decide). A person then ticks the
 * right ones and POST /scans reads only those.
 */
nutrition.post('/finds', wrap(async (req, res) => {
  pruneFinds();
  const url = cleanUrl(req.body?.url);
  const product = cleanProduct(req.body?.product);
  if ([...finds.values()].some((f) => f.status === 'running')) {
    throw new PortalError('Photos are already being listed. Wait for that to finish, then start the next.', { code: 'busy', status: 429 });
  }
  const find = { id: crypto.randomUUID(), url, product, status: 'running', startedAt: new Date().toISOString(), startedBy: who(req), done: 0, total: 0, stage: 'listing', error: null, result: null };
  finds.set(find.id, find);
  log.info('nutrition photo list started', { url, by: find.startedBy });
  findLabelPhotos(url, { product, onProgress: ({ done, total, stage }) => Object.assign(find, { done, total, stage }) })
    .then((r) => { find.result = r; find.status = 'done'; find.total = r.photos.length; })
    .catch((err) => {
      find.status = 'failed';
      const raw = String(err.message || err).split('\n')[0];
      find.error = /^HTTP 40[34]/.test(raw) ? "that address couldn't be opened (the site answered “not found” or refused us). Check the address, or give the address of one product page"
        : /^HTTP 429|^HTTP 5/.test(raw) ? 'the site is refusing automated visits right now. Try again later' : raw.replace(/\.$/, '').slice(0, 200);
      log.error('nutrition photo list failed', { url, err: err.message });
    })
    .finally(() => { find.finishedAt = new Date().toISOString(); });
  res.status(202).json({ ok: true, find: findSummary(find) });
}));

nutrition.get('/finds/:id', wrap(async (req, res) => {
  const find = finds.get(String(req.params.id));
  if (!find) throw lost(req, 'The site restarted while the photos were being listed, usually because an update went live, so the list was lost. Nothing was saved or changed. Press “Find the label photos” to start again.') ?? new PortalError('That list of photos is no longer here.', { code: 'not_found', status: 404 });
  res.json({ ok: true, find: findSummary(find, { full: find.status === 'done' }) });
}));

/** A small copy of one listed photo, for the page to show (the portal only shows images from its own address). */
nutrition.get('/finds/:id/photos/:n', wrap(async (req, res) => {
  const find = finds.get(String(req.params.id));
  const photo = find?.result?.photos[Number(req.params.n)];
  if (!photo) throw new PortalError('That photo is no longer here.', { code: 'not_found', status: 404 });
  let got;
  try { got = await fetchPhoto(photo.src, 360); } catch (err) { if (!photo.fallback) throw new PortalError('That photo could not be loaded.', { code: 'not_found', status: 404 }); got = await fetchPhoto(photo.fallback, 360).catch(() => null); }
  if (!got) throw new PortalError('That photo could not be loaded.', { code: 'not_found', status: 404 });
  res.set('Content-Type', got.type).set('Cache-Control', 'private, max-age=3600').set('X-Content-Type-Options', 'nosniff').send(got.buffer);
}));

/** Is Claude answering? One small call to each model; says what went wrong if not. */
nutrition.post('/ai-check', wrap(async (req, res) => {
  res.json({ ok: true, check: await checkAi() });
}));

nutrition.get('/scans/:id', wrap(async (req, res) => {
  const scan = scans.get(String(req.params.id));
  if (!scan) throw lost(req, 'The site restarted while the photos were being read, usually because an update went live, so the reading stopped. Labels read before that are saved. Find the label photos and read them again to finish.') ?? new PortalError('That scan is no longer here.', { code: 'not_found', status: 404 });
  res.json({ ok: true, scan: scanSummary(scan) });
}));

const load = async (req) => {
  if (!isUuid(req.params.id)) throw notFound();
  const repo = nutritionRepo(await getStore());
  const row = await repo.get(req.params.id);
  if (!row) throw notFound();
  return { repo, row };
};

/** A store's products, each with its pieces (nutrition facts, ingredients, allergen line) and where each comes from. */
nutrition.get('/products', wrap(async (req, res) => {
  const store = batchStore(req.query.store);
  const repo = nutritionRepo(await getStore());
  res.json({ ok: true, store, products: productOverview(await repo.list({ store }), await repo.packs(store)) });
}));

/** Sort a store's waiting photo readings by the label each one carries, on request (it also runs after every read). */
nutrition.post('/products/sort', wrap(async (req, res) => {
  const store = batchStore(req.body?.store);
  const repo = nutritionRepo(await getStore());
  const sorted = await sortLabels(repo, store, who(req));
  sorted.reviews = await refreshReviews(repo, store, who(req));
  res.json({ ok: true, sorted, products: productOverview(await repo.list({ store }), await repo.packs(store)) });
}));

/**
 * Mark a product as a pack of other products: its page shows each item's panel, and its own photos are set
 * aside. `like` is any panel of the pack; `items` are any panel of each product in it.
 */
nutrition.put('/packs', wrap(async (req, res) => {
  const repo = nutritionRepo(await getStore());
  const like = isUuid(req.body?.like) ? await repo.get(req.body.like) : null;
  if (!like) throw new PortalError('Choose the pack first.', { code: 'product_required', field: 'like', status: 400 });
  const ids = Array.isArray(req.body?.items) ? req.body.items.filter(isUuid).slice(0, 40) : [];
  const packs = new Set((await repo.packs(like.store)).map((k) => k.product_key));
  const items = []; const seen = new Set([productKey(like)]);
  for (const id of ids) {
    const row = await repo.get(id);
    if (!row || row.store !== like.store) continue;
    const key = productKey(row);
    if (seen.has(key)) continue;
    if (packs.has(key)) throw new PortalError(`${row.product} is itself a pack, so it can’t go inside another one.`, { code: 'pack_in_pack', status: 400 });
    seen.add(key); items.push({ key, handle: row.handle || '', product: row.product });
  }
  if (items.length < 2) throw new PortalError('Choose at least two products that are in this pack.', { code: 'items_required', field: 'items', status: 400 });
  await repo.setPack({ store: like.store, key: productKey(like), product: like.product, handle: like.handle || '', productUrl: like.product_url || '', items, by: who(req) });
  log.info('nutrition pack set', { store: like.store, pack: like.product, items: items.length, by: who(req) });
  res.json({ ok: true, products: productOverview(await repo.list({ store: like.store }), await repo.packs(like.store)) });
}));

/** Stop treating a product as a pack, by its key: for a pack that has no photos of its own left to name it by. */
nutrition.post('/packs/remove', wrap(async (req, res) => {
  const store = batchStore(req.body?.store);
  const repo = nutritionRepo(await getStore());
  if (!(await repo.removePack(store, String(req.body?.key ?? '').slice(0, 500)))) throw new PortalError('That product isn’t set up as a pack.', { code: 'not_found', status: 404 });
  res.json({ ok: true, products: productOverview(await repo.list({ store }), await repo.packs(store)) });
}));

nutrition.delete('/packs/:id', wrap(async (req, res) => {
  const { repo, row } = await load(req);
  if (!(await repo.removePack(row.store, productKey(row)))) throw new PortalError('That product isn’t set up as a pack.', { code: 'not_found', status: 404 });
  res.json({ ok: true, products: productOverview(await repo.list({ store: row.store }), await repo.packs(row.store)) });
}));

/**
 * Add text for a product that isn't in any photo: copied from the product page, or typed in from the
 * packaging or the client. It starts empty and pending, and is reviewed and approved like a photo.
 */
nutrition.post('/panels', wrap(async (req, res) => {
  const repo = nutritionRepo(await getStore());
  const like = isUuid(req.body?.like) ? await repo.get(req.body.like) : null;
  if (!like) throw new PortalError('Choose the product first.', { code: 'product_required', field: 'like', status: 400 });
  const source = req.body?.source === 'page' ? 'page' : req.body?.source === 'typed' ? 'typed' : null;
  if (!source) throw new PortalError('Say where the text comes from.', { code: 'source_required', field: 'source', status: 400 });
  const row = await repo.addManual({ store: like.store, product: like.product, handle: like.handle, productUrl: like.product_url, source, by: who(req) });
  log.info('nutrition text added by hand', { id: row.id, store: row.store, product: row.product, source, by: who(req) });
  res.status(201).json({ ok: true, panel: view(row, { full: true }) });
}));

/* --- a product reviewed as one, from several photos ---------------------------------------------------- */
const pieceOf = { nutrition: (c) => c.nutrients.length > 0, ingredients: (c) => !!c.ingredients, contains: (c) => !!c.contains };
async function siblings(repo, row) {
  return (await repo.list({ store: row.store })).filter((r) => r.id !== row.id && r.source !== 'assembled' && r.status !== 'rejected' && productKey(r) === productKey(row));
}
/** A panel as the review screen needs it. A product review also carries its photos and the sources each piece can come from. */
async function fullView(repo, row) {
  const v = view(row, { full: true });
  if (row.source !== 'assembled') {
    // The same label photographed elsewhere (same nutrition values, any product): its ingredients are a second opinion.
    if (row.content.nutrients.length >= 3) {
      const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      // Serving size wording is left out of the comparison: a pack often prints "7 crackers (28g)" where the
      // product's own label prints "1 oz (28g)". Up to two differing values still counts as a likely match,
      // shown with what differs, because one misread number shouldn't hide the photo that has the ingredients.
      v.others = (await repo.list({ store: row.store }))
        .filter((r) => r.id !== row.id && r.status !== 'rejected' && r.source !== 'assembled' && r.content.ingredients && r.content.nutrients.length >= 3)
        .map((r) => ({ r, differs: factDiffs(row.content, r.content).filter((d) => d !== 'Serving size') }))
        // A photo with no ingredient list of its own is shown every candidate, closest first: the person decides.
        .filter((x) => x.differs.length <= 2 || !row.content.ingredients)
        .sort((x, y) => x.differs.length - y.differs.length)
        .slice(0, row.content.ingredients ? 5 : 8).map(({ r, differs }) => ({ id: r.id, label: `${r.product}, ${sourceLabel(r)}`, ingredients: r.content.ingredients, contains: r.content.contains, differs, same: norm(r.content.ingredients) === norm(row.content.ingredients) }));
    }
    return v;
  }
  const sib = (await Promise.all((await siblings(repo, row)).map((r) => repo.get(r.id)))).filter(Boolean);
  const named = (l) => l.map((r) => ({ id: r.id, label: sourceLabel(r) + (r.read?.ai?.labelName ? ` (label says “${r.read.ai.labelName}”)` : '') }));
  return { ...v, photos: named(sib.filter((r) => (r.source || 'photo') === 'photo')), from: row.read?.from ?? {}, reviewFlags: row.read?.review?.flags ?? [], agree: row.read?.review?.agree ?? null,
    pieces: { nutrition: named(sib.filter((r) => pieceOf.nutrition(r.content))), ingredients: named(sib.filter((r) => pieceOf.ingredients(r.content))), contains: named(sib.filter((r) => pieceOf.contains(r.content))) } };
}
const takePiece = (content, piece, src) => (piece === 'nutrition'
  ? { ...content, servingSize: src.servingSize, servingsPerContainer: src.servingsPerContainer, calories: src.calories, nutrients: structuredClone(src.nutrients) }
  : { ...content, [piece]: src[piece] });

/**
 * Put one product's readings together as a single record to review (see chooseSources): each piece from the
 * photo that best carries it, disagreements between photos listed, photos of other products' labels left out.
 * Returns { row } or, when every photo names another product, { row: null, pack: [names] }.
 */
async function buildReview(repo, like, parts, by, { auto = false } = {}) {
  const all = await repo.list({ store: like.store });
  const others = [...new Map(all.filter((r) => productKey(r) !== productKey(like)).map((r) => [productKey(r), r.product])).values()];
  // The list leaves out each reading's details (who read it, the name on the label); fetch them in full.
  parts = (await Promise.all(parts.map((r) => repo.get(r.id)))).filter(Boolean);
  const picked = chooseSources(parts.map((r) => ({ id: r.id, label: sourceLabel(r), status: r.status, content: r.content, labelName: r.read?.ai?.labelName || '', readers: r.read?.panel?.readers ?? 1, unplaced: r.read?.panel?.unplaced ?? [] })), { product: like.product, others });
  if (!picked.content) return { row: null, pack: picked.pack };
  const row = await repo.addManual({ store: like.store, product: like.product, handle: like.handle, productUrl: like.product_url, source: 'assembled', by, content: picked.content,
    read: { from: picked.from, review: { flags: picked.flags, strays: picked.strays, auto, agree: picked.agree } } });
  return { row, pack: null };
}

/**
 * Start (or reopen) the review of a product as one record. Each piece is taken from the photo or text that
 * carries it, an approved one first; the operator can change the source, corrects the values and approves once.
 */
nutrition.post('/products/assemble', wrap(async (req, res) => {
  const repo = nutritionRepo(await getStore());
  const like = isUuid(req.body?.like) ? await repo.get(req.body.like) : null;
  if (!like) throw new PortalError('Choose the product first.', { code: 'product_required', field: 'like', status: 400 });
  const all = (await repo.list({ store: like.store })).filter((r) => productKey(r) === productKey(like) && r.status !== 'rejected');
  const existing = all.find((r) => r.source === 'assembled');
  if (existing) return res.json({ ok: true, panel: await fullView(repo, await repo.get(existing.id)) });
  const parts = all.filter((r) => r.source !== 'assembled');
  if (!parts.length) throw new PortalError('This product has no photos or text to review.', { code: 'nothing', status: 409 });
  const made = await buildReview(repo, like, parts, who(req));
  if (!made.row) throw new PortalError(`Every label photo of this product names another product (${made.pack.slice(0, 4).join(', ')}), so it looks like a pack. Set it up under “Is it a pack?” instead.`, { code: 'pack', status: 409 });
  const row = made.row;
  log.info('nutrition product review started', { id: row.id, store: row.store, product: row.product, by: who(req) });
  res.status(201).json({ ok: true, panel: await fullView(repo, row) });
}));

/** In a product review, take one piece (nutrition facts, ingredients or allergen line) from another of the product's sources. */
nutrition.post('/panels/:id/take', wrap(async (req, res) => {
  const { repo, row } = await load(req);
  if (row.source !== 'assembled') throw notFound();
  if (row.status !== 'pending') throw new PortalError('This product has been reviewed. Reopen it to change it.', { code: 'locked', status: 409 });
  const piece = ['nutrition', 'ingredients', 'contains'].includes(req.body?.piece) ? req.body.piece : null;
  const src = (await siblings(repo, row)).find((r) => r.id === req.body?.from);
  if (!piece || !src || !pieceOf[piece](src.content)) throw new PortalError('That source doesn’t carry this piece.', { code: 'bad_source', status: 400 });
  const saved = await repo.saveContent(row.id, takePiece(row.content, piece, src.content), row.note, who(req), { ...(row.read ?? {}), from: { ...(row.read?.from ?? {}), [piece]: src.id }, ...(row.read?.review ? { review: { ...row.read.review, touched: true } } : {}) });
  res.json({ ok: true, panel: await fullView(repo, saved) });
}));

nutrition.get('/panels/:id', wrap(async (req, res) => {
  const { repo, row } = await load(req);
  res.json({ ok: true, panel: await fullView(repo, row) });
}));

/** The photo, fetched by us so the page can show it (portal pages only load images from our own address). */
nutrition.get('/panels/:id/photo', wrap(async (req, res) => {
  const { row } = await load(req);
  if ((row.source || 'photo') !== 'photo') throw new PortalError('This text has no photo.', { code: 'no_photo', status: 404 });
  let photo;
  try { photo = await fetchPhoto(row.image_url); } catch (err) {
    throw new PortalError(`The photo couldn't be loaded from the store (${String(err.message).slice(0, 80)}).`, { code: 'photo_unavailable', status: 502 });
  }
  res.setHeader('Content-Type', photo.type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(photo.buffer);
}));

nutrition.put('/panels/:id', wrap(async (req, res) => {
  const { repo, row } = await load(req);
  if (row.status !== 'pending') throw new PortalError('This panel has been reviewed. Reopen it to change it.', { code: 'locked', status: 409 });
  let content;
  try { content = cleanContent(req.body?.content); } catch (err) { throw new PortalError(err.message, { code: 'bad_value', field: err.field, status: 400 }); }
  const note = String(req.body?.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  // A product review a person has saved is theirs from then on: sorting never prepares it again.
  const saved = await repo.saveContent(row.id, content, note, who(req), row.read?.review ? { ...row.read, review: { ...row.read.review, touched: true } } : null);
  if (!saved) throw notFound();
  res.json({ ok: true, panel: await fullView(repo, saved) });
}));

nutrition.post('/panels/:id/:action', wrap(async (req, res) => {
  const action = req.params.action;
  if (!['approve', 'reject', 'reopen'].includes(action)) throw notFound();
  const { repo, row } = await load(req);
  if (action === 'approve') {
    if (row.status !== 'pending') throw new PortalError('This panel has already been reviewed.', { code: 'locked', status: 409 });
    if (req.body?.confirmed !== true) throw new PortalError(`Tick the box to confirm you compared every value with ${row.source === 'assembled' ? 'the photos' : (row.source || 'photo') === 'photo' ? 'the photo' : 'where it came from'}.`, { code: 'confirm_required', field: 'confirmed', status: 400 });
    if (!row.content.nutrients.length && !row.content.ingredients) throw new PortalError('There is nothing to approve: no nutrition facts and no ingredients.', { code: 'empty', status: 400 });
    // An unresolved doubt has to be dealt with (fixed, or explained in the note) before it can go on a store.
    const checks = checkContent(row.content);
    if (checks.cutOff) throw new PortalError('The serving size is cut off (a bracket never closes). Complete it from the photo, save, then approve.', { code: 'cut_off', field: 'servingSize', status: 400 });
    // A note only counts if it names each value it is excusing, so a note about one row can't wave another through.
    const unnamed = checks.rows.filter((r) => r.check === 'doubt' && !String(row.note || '').toLowerCase().includes(r.label.split(' ').pop().toLowerCase()));
    if (checks.counts.doubt && row.note && unnamed.length) throw new PortalError(`The note doesn't mention ${unnamed.map((r) => r.label).join(', ')}. Correct ${unnamed.length === 1 ? 'that value' : 'those values'}, or name ${unnamed.length === 1 ? 'it' : 'them'} in the note and say why the label really reads that way.`, { code: 'doubts', status: 400 });
    if (checks.counts.doubt && !row.note) throw new PortalError(`${checks.counts.doubt} value${checks.counts.doubt === 1 ? " still doesn't" : "s still don't"} add up. Correct ${checks.counts.doubt === 1 ? 'it' : 'them'}, or add a note saying why the label really reads that way.`, { code: 'doubts', status: 400 });
  }
  const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'pending';
  const saved = await repo.setStatus(row.id, status, who(req));
  if (row.source === 'assembled') {
    // Approving a product review sets its photos aside; rejecting it brings them back to be reviewed one by one.
    const ids = (await siblings(repo, row)).map((r) => r.id);
    if (status === 'approved') await repo.setMany(ids, 'set_aside', ['pending', 'approved']);
    if (status === 'rejected') await repo.setMany(ids, 'pending', ['set_aside']);
  }
  log.info('nutrition panel reviewed', { id: row.id, status, by: who(req) });
  res.json({ ok: true, panel: await fullView(repo, saved) });
}));

/** The approved panel as markup for the product page. Never available before approval. */
nutrition.get('/panels/:id/html', wrap(async (req, res) => {
  const { row } = await load(req);
  if (row.status !== 'approved') throw new PortalError('Approve the panel first. Only approved content can go on a store.', { code: 'not_approved', status: 409 });
  res.json({ ok: true, html: panelHtml(row.content, { product: row.product }), product: row.product });
}));

/* --- batches: every approved panel for one store, sent together ---------------------------------------- */
function batchStore(raw) {
  const v = String(raw ?? '').trim();
  if (!v) throw new PortalError('Choose a store.', { code: 'store_required', field: 'store', status: 400 });
  return v.slice(0, 500);
}
const batchView = (p) => ({ handle: p.handle, product: p.product, productUrl: p.productUrl, photos: p.photos, sources: p.sources, pack: !!p.pack, items: p.items ?? [], hasNutrition: p.hasNutrition, hasIngredients: p.hasIngredients,
  problems: p.problems, sentAt: p.sentAt, sentHow: p.sentHow, changedSinceSent: p.changedSinceSent });

/** What a batch for this store would hold. Changes nothing. */
nutrition.get('/batch', wrap(async (req, res) => {
  const store = batchStore(req.query.store);
  const repo = nutritionRepo(await getStore());
  const products = buildBatch(await repo.list({ store, status: 'approved' }), await repo.packs(store));
  res.json({ ok: true, store, canSend: !!storeAccess(store), products: products.map(batchView), ready: products.filter((p) => !p.problems.length).length });
}));

/**
 * Send a store's approved panels. how "store" writes them to the store's products (only when the store's
 * access is set up); how "file" returns the same batch as a file for someone to apply. Either way the panels
 * stay approved; they are only marked as sent. only: "new" leaves out products already sent and not changed since.
 */
nutrition.post('/batch', wrap(async (req, res) => {
  const store = batchStore(req.body?.store);
  const how = req.body?.how === 'store' ? 'store' : 'file';
  const repo = nutritionRepo(await getStore());
  let products = buildBatch(await repo.list({ store, status: 'approved' }), await repo.packs(store));
  const held = products.filter((p) => p.problems.length);
  products = products.filter((p) => !p.problems.length);
  if (req.body?.only === 'new') products = products.filter((p) => !p.sentAt || p.changedSinceSent);
  if (!products.length) throw new PortalError(held.length ? 'Nothing can be sent until the problems listed are settled.' : 'There is nothing new to send for this store.', { code: 'nothing_to_send', status: 409 });
  const batch = crypto.randomUUID();
  const by = who(req);
  if (how === 'file') {
    const sent = await repo.markSent(products.flatMap((p) => p.panelIds), { batch, by, how: 'file' });
    await repo.markPacksSent(store, products.filter((p) => p.pack).map((p) => p.packKey));
    log.info('nutrition batch exported', { store, batch, products: products.length, panels: sent, by });
    return res.json({ ok: true, how, batch, sent: products.length, held: held.map(batchView), results: products.map((p) => ({ handle: p.handle, product: p.product, ok: true })),
      file: { store, batch, createdAt: new Date().toISOString(), createdBy: by, field: 'custom.nutrition_panel', type: 'json', packField: 'custom.pack_contents', packType: 'list.product_reference',
        products: products.map((p) => (p.pack ? { handle: p.handle, product: p.product, productUrl: p.productUrl, pack: true, contents: p.items.map((it) => it.handle) } : { handle: p.handle, product: p.product, productUrl: p.productUrl, value: p.value })) } });
  }
  const access = storeAccess(store);
  if (!access) throw new PortalError('This store isn’t set up for sending yet. Download the batch file instead.', { code: 'no_access', status: 409 });
  const results = await sendToShopify(access, products);
  const okHandles = new Set(results.filter((r) => r.ok).map((r) => r.handle));
  const sent = await repo.markSent(products.filter((p) => okHandles.has(p.handle)).flatMap((p) => p.panelIds), { batch, by, how: 'store' });
  await repo.markPacksSent(store, products.filter((p) => p.pack && okHandles.has(p.handle)).map((p) => p.packKey));
  log.info('nutrition batch sent', { store, batch, products: okHandles.size, failed: results.length - okHandles.size, panels: sent, by });
  res.json({ ok: true, how, batch, sent: okHandles.size, held: held.map(batchView),
    results: products.map((p) => { const r = results.find((x) => x.handle === p.handle); return { handle: p.handle, product: p.product, ok: !!r?.ok, error: r ? r.error : 'Not attempted: the store refused our access.' }; }) });
}));

nutrition.delete('/panels/:id', wrap(async (req, res) => {
  const { repo, row } = await load(req);
  if (row.source === 'assembled') await repo.setMany((await siblings(repo, row)).map((r) => r.id), 'pending', ['set_aside']);
  await repo.remove(row.id);
  res.json({ ok: true });
}));

nutrition.use((err, req, res, _next) => {
  const status = err.status ?? 500;
  const message = err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  const code = err.code ?? 'error';
  if (code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('nutrition api error', { err: err.message, code, path: req.path });
  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
});

/** For tests: forget every scan. */
export function _clearScansForTests() { scans.clear(); }

export default nutrition;
