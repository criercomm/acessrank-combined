import express from 'express';
import { log } from '../lib/logger.js';
import { getStore, isUuid } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, clearSessionCookie, clientScope, canAccessClient, adminOverview, addReport } from '../lib/portal.js';
import { recordActivity } from '../lib/activity.js';
import { reportCsp } from '../lib/reportCsp.js';
import { cleanDraft, draftProblems, buildReportHtml, draftRepo } from '../lib/approval-report.js';
import { nutritionRepo } from '../lib/nutrition-store.js';
import { buildBatch } from '../lib/nutrition.js';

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
 * Add what the Nutrition tab has approved for one store: a row for the draft-theme table and one decision
 * asking the client to approve the new sections. The operator edits both before publishing.
 */
builder.post('/drafts/:id/nutrition', wrap(async (req, res) => {
  const { store, repo, draft } = await loadDraft(req);
  if (draft.status !== 'draft') throw new PortalError('This report is published.', { code: 'published', status: 409 });
  const site = String(req.body?.store ?? '').trim().slice(0, 500);
  if (!site) throw new PortalError('Choose a store.', { code: 'store_required', field: 'store', status: 400 });
  const products = buildBatch(await nutritionRepo(store).list({ store: site, status: 'approved' })).filter((p) => !p.problems.length);
  if (!products.length) throw new PortalError('That store has no approved panels to add.', { code: 'nothing', status: 409 });
  const names = products.map((p) => p.product);
  const data = cleanDraft(draft.data);
  data.draft.push({ change: 'Ingredients and nutrition facts as text', meaning: `${names.length} product${names.length === 1 ? '' : 's'} now show ingredients and nutrition facts as real text, read from each label: ${names.join(', ')}. The label photos stay.` });
  data.decisions.push({ key: `nutrition${data.decisions.length + 1}`, title: 'Approve ingredients and nutrition facts shown as text', kind: 'approve', options: [],
    why: 'Today this information exists only inside a photo of the label, so shoppers using a screen reader can’t hear it, and search engines and AI assistants can’t read it. We have typed it out from each label and checked it against the photo. It appears in two new rows, “Ingredients” and “Nutrition facts”, on each product.\n\nPlease check the wording and numbers for your products before approving. Tell us in the comments about anything that differs from your current labels.',
    before: null, after: null, beforeNote: 'The facts are only in the label photo.', afterNote: 'The same facts as text the shopper can open.', source: 'nutrition' });
  const saved = await repo.save(draft.id, { title: draft.title, data: cleanDraft(data), by: who(req) });
  res.json({ ok: true, added: names.length, draft: view(saved, await clientsFor(req)) });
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
  log.info('approval report published from the builder', { draftId: draft.id, reportId: report.id, clientId: draft.clientId, decisions: data.decisions.length, by: who(req) });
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
