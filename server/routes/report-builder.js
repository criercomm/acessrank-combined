import express from 'express';
import { log } from '../lib/logger.js';
import { getStore, isUuid } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, clearSessionCookie, clientScope, canAccessClient, adminOverview, addReport } from '../lib/portal.js';
import { recordActivity } from '../lib/activity.js';
import { reportCsp } from '../lib/reportCsp.js';
import { cleanDraft, draftProblems, buildReportHtml, draftRepo, PANELS_MAX, IMAGE_MAX_BYTES } from '../lib/approval-report.js';
import { nutritionRepo } from '../lib/nutrition-store.js';
import { buildBatch, fetchPhoto } from '../lib/nutrition.js';

/**
 * The approval report builder (team only), mounted at /api/portal/report-builder.
 *
 * An operator writes a client approval report as structured content, previews the page the client will see,
 * and publishes it into that client's portal. Publishing uses the same store and the same answers API as a
 * hand-written report, so the client's answers, the spreadsheet record and the activity log work unchanged.
 * Nothing here is reachable with a client login.
 */

const builder = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const who = (req) => String(req.portal.name || req.portal.email || 'Accessrank team').slice(0, 120);
const DRAFT_MAX_MB = 16;

builder.use(wrap(async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await sessionFor(await getStore(), req);
  if (!session) throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  if (!isStaff(session)) throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  req.portal = session;
  next();
}));

// A draft can carry pictures, so it is sent as a raw body: the site-wide JSON limit is far smaller.
const draftBody = express.raw({ type: 'application/octet-stream', limit: `${DRAFT_MAX_MB}mb` });
function readBody(req) {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new PortalError('Nothing was sent.', { code: 'empty', status: 400 });
  try { return JSON.parse(req.body.toString('utf8')); } catch { throw new PortalError('That draft could not be read.', { code: 'bad_json', status: 400 }); }
}
async function clientsFor(req) {
  const store = await getStore();
  return (await adminOverview(store, await clientScope(store, req.portal))).map((c) => ({ id: c.id, name: c.name }));
}
async function loadDraft(req) {
  const store = await getStore();
  const draft = isUuid(req.params.id) ? await draftRepo(store).get(req.params.id) : null;
  if (!draft || !(await canAccessClient(store, req.portal, draft.clientId))) throw new PortalError('That draft is no longer here.', { code: 'not_found', status: 404 });
  return { store, repo: draftRepo(store), draft };
}
const title = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
const view = (d, clients) => ({ ...d, clientName: clients.find((c) => c.id === d.clientId)?.name ?? '', problems: d.data ? draftProblems(d.title, d.data) : undefined });

builder.get('/', wrap(async (req, res) => {
  const clients = await clientsFor(req);
  const drafts = await draftRepo(await getStore()).list(clients.map((c) => c.id));
  res.json({ ok: true, clients, drafts: drafts.map((d) => view(d, clients)), maxImageBytes: 900 * 1024 });
}));

builder.post('/drafts', draftBody, wrap(async (req, res) => {
  const body = readBody(req);
  const store = await getStore();
  if (!isUuid(body.clientId) || !(await canAccessClient(store, req.portal, body.clientId))) throw new PortalError('Choose a client.', { code: 'client_required', field: 'clientId', status: 400 });
  const name = title(body.title);
  if (name.length < 2) throw new PortalError('Give the report a title.', { code: 'title_required', field: 'title', status: 400 });
  const draft = await draftRepo(store).create({ clientId: body.clientId, title: name, data: cleanDraft(body.data), by: who(req) });
  res.status(201).json({ ok: true, draft: view(draft, await clientsFor(req)) });
}));

builder.get('/drafts/:id', wrap(async (req, res) => {
  const { draft } = await loadDraft(req);
  res.json({ ok: true, draft: view(draft, await clientsFor(req)) });
}));

builder.put('/drafts/:id', draftBody, wrap(async (req, res) => {
  const { repo, draft } = await loadDraft(req);
  if (draft.status !== 'draft') throw new PortalError('This report is published. Start a new draft to change it.', { code: 'published', status: 409 });
  const body = readBody(req);
  const name = title(body.title);
  if (name.length < 2) throw new PortalError('Give the report a title.', { code: 'title_required', field: 'title', status: 400 });
  const saved = await repo.save(draft.id, { title: name, data: cleanDraft(body.data), by: who(req) });
  res.json({ ok: true, draft: view(saved, await clientsFor(req)) });
}));

builder.delete('/drafts/:id', wrap(async (req, res) => {
  const { repo, draft } = await loadDraft(req);
  if (!(await repo.remove(draft.id))) throw new PortalError('A published report can’t be deleted here. Close it from the client’s page instead.', { code: 'published', status: 409 });
  res.json({ ok: true });
}));

/**
 * A product's label photo, fetched from the store and kept inside the draft so the client's report can show
 * it above the boxes (a report has no outside files). Null when it can't be fetched or is too large.
 */
async function labelImage(url, product) {
  if (!url) return null;
  try {
    const { buffer, type } = await fetchPhoto(url, 1000);
    if (!/^image\/(png|jpeg|webp|gif)$/.test(type) || buffer.length > IMAGE_MAX_BYTES) return null;
    return { src: `data:${type};base64,${buffer.toString('base64')}`, alt: `Photo of the label for ${product}` };
  } catch { return null; }
}
async function attachPhotos(panels) {
  const todo = panels.filter((p) => p.photo && !p.image);
  const got = await Promise.all(todo.map((p) => labelImage(p.photo, p.product)));
  todo.forEach((p, i) => { if (got[i]) p.image = got[i]; });
  return { added: got.filter(Boolean).length, missing: panels.filter((p) => !p.image).map((p) => p.product) };
}

/** Fetch the label photo for every product in the draft that has a photo address but no picture yet. */
builder.post('/drafts/:id/photos', wrap(async (req, res) => {
  const { repo, draft } = await loadDraft(req);
  if (draft.status !== 'draft') throw new PortalError('This report is published.', { code: 'published', status: 409 });
  const data = cleanDraft(draft.data);
  if (!data.panels.length) throw new PortalError('Add the products first.', { code: 'nothing', status: 409 });
  const result = await attachPhotos(data.panels);
  const saved = await repo.save(draft.id, { title: draft.title, data: cleanDraft(data), by: who(req) });
  res.json({ ok: true, ...result, draft: view(saved, await clientsFor(req)) });
}));

/**
 * Add what the Nutrition tab has approved for one store as product text the client checks and corrects:
 * one entry per product, with the values exactly as they are sent to the store. Products already in the
 * draft are left alone, so an operator's note on them is kept.
 */
builder.post('/drafts/:id/nutrition', wrap(async (req, res) => {
  const { store, repo, draft } = await loadDraft(req);
  if (draft.status !== 'draft') throw new PortalError('This report is published.', { code: 'published', status: 409 });
  const site = String(req.body?.store ?? '').trim().slice(0, 500);
  if (!site) throw new PortalError('Choose a store.', { code: 'store_required', field: 'store', status: 400 });
  const everything = await nutritionRepo(store).list({ store: site });
  const rows = everything.filter((r) => r.status === 'approved');
  const all = buildBatch(rows, await nutritionRepo(store).packs(site)).filter((p) => !p.problems.length);
  const products = all.filter((p) => !p.pack);
  if (!products.length) throw new PortalError('That store has no approved panels to add.', { code: 'nothing', status: 409 });
  const data = cleanDraft(draft.data);
  const have = new Set(data.panels.map((p) => p.product));
  const fresh = products.filter((p) => !have.has(cleanDraft({ panels: [{ product: p.product }] }).panels[0]?.product));
  const room = PANELS_MAX - data.panels.length;
  if (!fresh.length) throw new PortalError('Every approved product from that store is already in this report.', { code: 'nothing', status: 409 });
  if (room <= 0) throw new PortalError(`A report holds up to ${PANELS_MAX} products. Start a second report for the rest.`, { code: 'full', status: 409 });
  // The label photo behind a product: the photo its nutrition facts were read from. A product reviewed as one
  // has no photo of its own, so it is the photo its nutrition facts were taken from.
  const photo = async (p) => {
    const row = rows.find((r) => p.panelIds.includes(r.id) && r.content?.nutrients?.length) ?? rows.find((r) => p.panelIds.includes(r.id));
    if (row?.source !== 'assembled') return row?.image_url ?? '';
    const from = (await nutritionRepo(store).get(row.id))?.read?.from ?? {};
    return everything.find((r) => r.id === (from.nutrition ?? from.ingredients))?.image_url ?? '';
  };
  for (const p of fresh.slice(0, room)) data.panels.push({ key: '', product: p.product, photo: await photo(p), ...p.value });
  // A pack has nothing of its own to check: the report names the products whose text its page shows.
  for (const k of all.filter((p) => p.pack)) if (!data.packs.some((x) => x.product === k.product)) data.packs.push({ product: k.product, items: k.items.map((it) => it.product) });
  const clean = cleanDraft(data);
  const photos = await attachPhotos(clean.panels);
  const saved = await repo.save(draft.id, { title: draft.title, data: cleanDraft(clean), by: who(req) });
  res.json({ ok: true, photos: photos.added, missing: photos.missing, added: Math.min(fresh.length, room), left: Math.max(0, fresh.length - room), draft: view(saved, await clientsFor(req)) });
}));

builder.post('/drafts/:id/publish', wrap(async (req, res) => {
  const { store, repo, draft } = await loadDraft(req);
  if (draft.status !== 'draft') throw new PortalError('This report is already published.', { code: 'published', status: 409 });
  const data = cleanDraft(draft.data);
  const problems = draftProblems(draft.title, data);
  if (problems.length) throw new PortalError(`Not ready to publish. ${problems.join(' ')}`, { code: 'not_ready', status: 400 });
  if (req.body?.confirmed !== true) throw new PortalError('Tick the box to confirm you have previewed the report and the client should see it.', { code: 'confirm_required', field: 'confirmed', status: 400 });
  const clients = await clientsFor(req);
  const clientName = clients.find((c) => c.id === draft.clientId)?.name ?? '';
  const report = await addReport(store, draft.clientId, { title: draft.title, html: buildReportHtml({ clientName, title: draft.title, data }) });
  const done = await repo.published(draft.id, report.id, who(req));
  log.info('approval report published from the builder', { draftId: draft.id, reportId: report.id, clientId: draft.clientId, decisions: data.decisions.length, panels: data.panels.length, by: who(req) });
  await recordActivity(store, draft.clientId, { kind: 'packet', title: `Approval packet published: ${report.title}`, data: { reportId: report.id, draftId: draft.id }, by: { name: who(req), email: req.portal.email } });
  res.status(201).json({ ok: true, report, draft: view(done, clients) });
}));

builder.use((err, req, res, _next) => {
  const status = err.status ?? (err.type === 'entity.too.large' ? 413 : 500);
  const message = err.type === 'entity.too.large' ? `That draft is over ${DRAFT_MAX_MB} MB. Use smaller pictures.` : err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  const code = err.code ?? 'error';
  if (code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('report builder api error', { err: err.message, code, path: req.path });
  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
});

/**
 * GET /portal/report-preview/:id: a draft as the client will see it, for the team only. Served like a real
 * report, with a policy that allows exactly the script and style in the page. Saving answers does nothing
 * here, because the draft is not a report yet.
 */
export const reportPreviewPage = wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const store = await getStore();
  const session = await sessionFor(store, req);
  if (!session) return res.redirect(302, '/client-login');
  const draft = isStaff(session) && isUuid(req.params.id) ? await draftRepo(store).get(req.params.id) : null;
  if (!draft || !(await canAccessClient(store, session, draft.clientId))) return res.status(404).type('text/plain').send('That draft is no longer available.');
  const clientName = (await adminOverview(store, await clientScope(store, session))).find((c) => c.id === draft.clientId)?.name ?? '';
  const banner = '<p style="margin:0;padding:10px 16px;background:#17182c;color:#fff;font:600 15px/1.4 system-ui,sans-serif;text-align:center">Preview. The client has not seen this, and answers saved here are not kept.</p>';
  const page = buildReportHtml({ clientName, title: draft.title, data: cleanDraft(draft.data) }).replace('<body>', `<body>${banner}`);
  const base = res.getHeader('Content-Security-Policy');
  if (typeof base === 'string') res.setHeader('Content-Security-Policy', reportCsp(base, page));
  return res.type('text/html; charset=utf-8').send(page);
});

export default builder;
