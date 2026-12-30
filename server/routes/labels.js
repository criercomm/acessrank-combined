import express from 'express';
import { log } from '../lib/logger.js';
import { getStore, isUuid } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, clearSessionCookie, clientScope, canAccessClient, adminOverview } from '../lib/portal.js';
import { recordActivity } from '../lib/activity.js';
import { notifyLabelChange } from '../lib/email.js';
import { nutritionRepo } from '../lib/nutrition-store.js';
import { cleanContent, checkContent, approvalProblem, fetchPhoto, productKey, NUTRIENT_LIST } from '../lib/nutrition.js';
import { labelRepo, approvedLabels, labelDiff, usedThisMonth, monthName, readPhoto, applyChange, PHOTO_MAX_BYTES } from '../lib/label-changes.js';

/**
 * The Labels tab (server/lib/label-changes.js).
 *
 *   labels      /api/portal/labels        a client's own labels: read them, send a change, take one back
 *   labelTeam   /api/portal/label-review  the team: which store a client sees, questions, and the changes to check
 *
 * A client only ever reaches the store set for their own account, and nothing they send changes a store. A
 * team member may read a client's labels (?as=<client id>) to see what the client sees, but not send for them.
 */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const line = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const notHere = () => new PortalError('That label is no longer here.', { code: 'not_found', status: 404 });

const signedIn = wrap(async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await sessionFor(await getStore(), req);
  if (!session) throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  req.portal = session;
  next();
});

const onError = (err, req, res, _next) => {
  const tooLarge = err.type === 'entity.too.large';
  const status = err.status ?? (tooLarge ? 413 : 500);
  const message = tooLarge ? 'That photo is too large. Use a smaller one.' : err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  const code = err.code ?? 'error';
  if (code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('labels api error', { err: err.message, code, path: req.path });
  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
};

function sendImage(res, { data, type }) {
  res.setHeader('Content-Type', type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(data);
}
async function savedPhoto(res, id) {
  const p = await labelRepo(await getStore()).photo(id);
  if (!p) throw notHere();
  sendImage(res, { data: Buffer.isBuffer(p.photo) ? p.photo : Buffer.from(p.photo), type: p.photo_type });
}

/** Everything the Labels tab is built from, for one client. Null when the tab isn't switched on for them. */
async function load(clientId) {
  const store = await getStore();
  const repo = labelRepo(store); const nutrition = nutritionRepo(store);
  const settings = await repo.settings(clientId);
  if (!settings) return null;
  const [rows, packs, changes, questions] = await Promise.all([nutrition.list({ store: settings.store }), nutrition.packs(settings.store), repo.forClient(clientId), repo.questions(clientId)]);
  return { repo, nutrition, settings, rows, changes, questions, labels: approvedLabels(rows, packs), used: usedThisMonth({ changes, rows, packs, since: settings.created_at }) };
}
const allowance = (d) => ({ month: monthName(), used: d.used.total, edits: d.used.edits, added: d.used.added, limit: d.settings.monthly_limit });

function clientLabels(d) {
  return d.labels.map((l) => {
    const mine = d.changes.filter((c) => c.product_key === l.key && c.store === d.settings.store);
    const waiting = mine.find((c) => c.status === 'pending') ?? null;
    const question = d.questions.find((q) => q.product_key === l.key) ?? null;
    // A change that was sent back comes back filled in, so the client corrects it instead of starting again.
    const back = !waiting && question && mine[0]?.status === 'returned' ? mine[0] : null;
    return {
      key: l.key, product: l.product, content: l.content, pack: l.pack,
      status: waiting ? 'review' : question ? 'check' : l.live ? 'live' : 'approved', updatedAt: waiting ? waiting.sent_at : l.updatedAt, question: waiting ? '' : question?.question ?? '',
      change: waiting ? { id: waiting.id, sentAt: waiting.sent_at, sentBy: waiting.sent_by, content: waiting.content, changes: labelDiff(waiting.before, waiting.content) } : null,
      sentBack: back ? back.content : null,
    };
  });
}

/* ================================================================== the client === */

export const labels = express.Router();
labels.use(signedIn);

/** Whose labels: the client's own, or for the team the client named in ?as=. */
async function whose(req) {
  if (!isStaff(req.portal)) return req.portal.clientId;
  const id = String(req.query.as ?? '');
  if (!isUuid(id) || !(await canAccessClient(await getStore(), req.portal, id))) throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  return id;
}
const clientOnly = (req, res, next) => next(isStaff(req.portal) ? new PortalError('Only the client can send a label change.', { code: 'client_only', status: 403 }) : undefined);

labels.get('/', wrap(async (req, res) => {
  const d = await load(await whose(req));
  if (!d) return res.json({ ok: true, enabled: false });
  res.json({ ok: true, enabled: true, readOnly: isStaff(req.portal), nutrients: NUTRIENT_LIST, allowance: allowance(d), labels: clientLabels(d) });
}));

/** The label on file: the photo sent with the last approved change, or the photo it was first read from. */
labels.get('/photo', wrap(async (req, res) => {
  const d = await load(await whose(req));
  const key = String(req.query.key ?? '');
  if (!d || !d.labels.some((l) => l.key === key && !l.pack)) throw notHere();
  const last = d.changes.find((c) => c.product_key === key && c.store === d.settings.store && c.status === 'approved');
  if (last) return savedPhoto(res, last.id);
  const rows = d.rows.filter((r) => productKey(r) === key && r.status !== 'rejected' && (r.source || 'photo') === 'photo');
  const review = d.rows.find((r) => productKey(r) === key && r.source === 'assembled' && r.status === 'approved');
  const from = review ? (await d.nutrition.get(review.id))?.read?.from?.nutrition : null;
  const row = rows.find((r) => r.id === from) ?? rows.find((r) => r.content.nutrients.length) ?? rows[0];
  if (!row) throw new PortalError('There is no photo of this label.', { code: 'no_photo', status: 404 });
  let photo;
  try { photo = await fetchPhoto(row.image_url, 1000); } catch { throw new PortalError('The photo couldn\u2019t be loaded from the store.', { code: 'photo_unavailable', status: 502 }); }
  sendImage(res, { data: photo.buffer, type: photo.type });
}));

labels.get('/changes/:id/photo', wrap(async (req, res) => {
  const c = isUuid(req.params.id) ? await labelRepo(await getStore()).get(req.params.id) : null;
  if (!c || c.client_id !== await whose(req)) throw notHere();
  await savedPhoto(res, c.id);
}));

// A change carries a photo, so it is sent as a raw body: the site-wide JSON limit is far smaller.
const changeBody = express.raw({ type: 'application/octet-stream', limit: '5mb' });

labels.post('/changes', clientOnly, changeBody, wrap(async (req, res) => {
  let body = null;
  if (Buffer.isBuffer(req.body)) { try { body = JSON.parse(req.body.toString('utf8')); } catch { /* answered below */ } }
  if (!body || typeof body !== 'object') throw new PortalError('That change could not be read. Please try again.', { code: 'bad_json', status: 400 });
  const d = await load(req.portal.clientId);
  const label = d?.labels.find((l) => l.key === String(body.key ?? '') && !l.pack);
  if (!label) throw notHere();
  let content;
  try { content = cleanContent(body.content); } catch (err) { throw new PortalError(err.message, { code: 'bad_value', field: err.field, status: 400 }); }
  if (!labelDiff(label.content, content).length) throw new PortalError('Nothing has changed on this label.', { code: 'no_change', status: 400 });
  if (!content.nutrients.length && !content.ingredients) throw new PortalError('A label needs its nutrition facts or its ingredients.', { code: 'empty', status: 400 });
  // Always required: the photo is what the team checks the numbers against.
  if (!body.photo) throw new PortalError('Add a photo of the new label. We check every change against it.', { code: 'photo_required', field: 'photo', status: 400 });
  const photo = readPhoto(body.photo);
  if (!photo) throw new PortalError('Use a JPEG, PNG or WebP photo of the label.', { code: 'bad_photo', field: 'photo', status: 400 });
  if (photo.data.length > PHOTO_MAX_BYTES) throw new PortalError('That photo is too large. Use a smaller one.', { code: 'photo_too_large', field: 'photo', status: 413 });
  if (d.changes.some((c) => c.product_key === label.key && c.status === 'pending')) throw new PortalError('We\u2019re already checking a change to this label. Take that one back first if you need to correct it.', { code: 'waiting', status: 409 });
  const limit = d.settings.monthly_limit;
  if (limit !== null && d.used.total >= limit) throw new PortalError(`You\u2019ve used all ${limit} of your label changes for ${monthName()}. Email info@accessrank.ai if this one can\u2019t wait.`, { code: 'limit_reached', status: 409 });

  const by = line(req.portal.name || req.portal.email, 120);
  const change = await d.repo.add({ clientId: req.portal.clientId, store: d.settings.store, key: label.key, product: label.product, before: label.content, content, photo: photo.data, photoType: photo.type, by, email: req.portal.email });
  if (!change) throw new PortalError('We\u2019re already checking a change to this label.', { code: 'waiting', status: 409 });
  await d.repo.ask(req.portal.clientId, label.key, '', by);
  const changes = labelDiff(label.content, content);
  log.info('label change sent', { id: change.id, clientId: req.portal.clientId, product: label.product, changes: changes.length });
  await recordActivity(await getStore(), req.portal.clientId, { kind: 'approval', title: `Client sent a label change: ${label.product}`, details: changes.map((c) => `${c.label}: ${c.from || 'none'} to ${c.to || 'none'}`).join('\n'), data: { labelChangeId: change.id }, by: { name: by, email: req.portal.email } });
  void notifyLabelChange({ clientName: req.portal.clientName, product: label.product, by, email: req.portal.email, changes });
  const fresh = await load(req.portal.clientId);
  res.status(201).json({ ok: true, allowance: allowance(fresh), labels: clientLabels(fresh) });
}));

/** Take back a change that is still waiting. It no longer counts toward the month. */
labels.post('/changes/:id/withdraw', clientOnly, wrap(async (req, res) => {
  const repo = labelRepo(await getStore());
  const c = isUuid(req.params.id) ? await repo.get(req.params.id) : null;
  if (!c || c.client_id !== req.portal.clientId) throw notHere();
  if (!(await repo.decide(c.id, { status: 'withdrawn', by: line(req.portal.name || req.portal.email, 120) }))) throw new PortalError('We\u2019ve already finished checking that change. Reload the page to see it.', { code: 'decided', status: 409 });
  const d = await load(req.portal.clientId);
  res.json({ ok: true, allowance: d ? allowance(d) : null, labels: d ? clientLabels(d) : [] });
}));
labels.use((req, res) => res.status(404).json({ ok: false, code: 'not_found', error: 'Not found.' }));
labels.use(onError);

/* ================================================================== the team === */

export const labelTeam = express.Router();
labelTeam.use(signedIn, (req, res, next) => next(isStaff(req.portal) ? undefined : new PortalError('Not found.', { code: 'not_found', status: 404 })));
const who = (req) => line(req.portal.name || req.portal.email || 'Accessrank team', 120);

async function clientsFor(req) {
  const store = await getStore();
  return (await adminOverview(store, await clientScope(store, req.portal))).map((c) => ({ id: c.id, name: c.name }));
}
async function mayReach(req, clientId) {
  if (!isUuid(clientId) || !(await canAccessClient(await getStore(), req.portal, clientId))) throw new PortalError('Choose a client.', { code: 'client_required', field: 'clientId', status: 400 });
}
const summary = (c, names) => ({ id: c.id, clientId: c.client_id, clientName: names.get(c.client_id) ?? '', product: c.product, store: c.store, status: c.status, sentBy: c.sent_by, sentEmail: c.sent_email, sentAt: c.sent_at,
  decidedBy: c.decided_by, decidedAt: c.decided_at, reply: c.reply, changes: labelDiff(c.before, c.content) });

async function overview(req) {
  const store = await getStore();
  const clients = await clientsFor(req); const names = new Map(clients.map((c) => [c.id, c.name]));
  const repo = labelRepo(store);
  const on = [];
  for (const s of (await repo.allSettings()).filter((x) => names.has(x.client_id))) {
    const d = await load(s.client_id);
    on.push({ clientId: s.client_id, clientName: names.get(s.client_id), store: s.store, monthlyLimit: s.monthly_limit, allowance: allowance(d),
      labels: clientLabels(d).filter((l) => !l.pack).map((l) => ({ key: l.key, product: l.product, status: l.status, question: l.question })),
      recent: d.changes.filter((c) => c.status !== 'pending').slice(0, 10).map((c) => summary(c, names)) });
  }
  on.sort((a, b) => a.clientName.localeCompare(b.clientName));
  return { clients, stores: (await nutritionRepo(store).stores()).map((s) => ({ store: s.store, approved: s.approved })), on, waiting: (await repo.waiting()).filter((c) => names.has(c.client_id)).map((c) => summary(c, names)) };
}

labelTeam.get('/', wrap(async (req, res) => { res.json({ ok: true, ...(await overview(req)) }); }));

/** Switch the Labels tab on for a client: the store whose labels they see, and their label changes a month. */
labelTeam.put('/clients/:clientId', wrap(async (req, res) => {
  await mayReach(req, req.params.clientId);
  const store = await getStore();
  const want = String(req.body?.store ?? '');
  if (!(await nutritionRepo(store).stores()).some((s) => s.store === want)) throw new PortalError('Choose a store from the Nutrition tab.', { code: 'store_required', field: 'store', status: 400 });
  const raw = String(req.body?.monthlyLimit ?? '').trim();
  if (raw && !/^\d{1,4}$/.test(raw)) throw new PortalError('The monthly limit should be a whole number, or empty for no limit.', { code: 'bad_limit', field: 'monthlyLimit', status: 400 });
  await labelRepo(store).saveSettings(req.params.clientId, { store: want, monthlyLimit: raw ? Number(raw) : null, by: who(req) });
  log.info('labels tab set', { clientId: req.params.clientId, store: want, limit: raw || null, by: who(req) });
  res.json({ ok: true, ...(await overview(req)) });
}));

/** Switch the tab off. Changes already sent are kept. */
labelTeam.delete('/clients/:clientId', wrap(async (req, res) => {
  await mayReach(req, req.params.clientId);
  const repo = labelRepo(await getStore());
  if ((await repo.forClient(req.params.clientId)).some((c) => c.status === 'pending')) throw new PortalError('This client has a label change waiting. Approve it or send it back first.', { code: 'waiting', status: 409 });
  await repo.removeSettings(req.params.clientId);
  res.json({ ok: true, ...(await overview(req)) });
}));

/** Ask the client about one label ("Please check"), or clear the question with an empty one. */
labelTeam.post('/questions', wrap(async (req, res) => {
  const clientId = String(req.body?.clientId ?? ''); await mayReach(req, clientId);
  const d = await load(clientId);
  const label = d?.labels.find((l) => l.key === String(req.body?.key ?? '') && !l.pack);
  if (!label) throw new PortalError('Choose a label.', { code: 'label_required', field: 'key', status: 400 });
  if (d.changes.some((c) => c.product_key === label.key && c.status === 'pending')) throw new PortalError('This label has a change waiting. Send that back with your question instead.', { code: 'waiting', status: 409 });
  await d.repo.ask(clientId, label.key, line(req.body?.question, 500), who(req));
  res.json({ ok: true, ...(await overview(req)) });
}));

async function theChange(req) {
  const store = await getStore();
  const c = isUuid(req.params.id) ? await labelRepo(store).get(req.params.id) : null;
  if (!c || !(await canAccessClient(store, req.portal, c.client_id))) throw new PortalError('That change is no longer here.', { code: 'not_found', status: 404 });
  return c;
}
labelTeam.get('/changes/:id', wrap(async (req, res) => {
  const c = await theChange(req);
  const names = new Map((await clientsFor(req)).map((x) => [x.id, x.name]));
  const checks = checkContent(c.content);
  const d = await load(c.client_id);
  const now = d?.labels.find((l) => l.key === c.product_key)?.content ?? null;
  res.json({ ok: true, nutrients: NUTRIENT_LIST, change: { ...summary(c, names), before: c.before, content: c.content, doubts: checks.rows.filter((r) => r.check === 'doubt').map((r) => ({ label: r.label, note: r.note })), flags: checks.flags,
    // Someone on the team changed the label after the client opened it: say so, because approving replaces that.
    movedOn: !!now && c.status === 'pending' && labelDiff(c.before, now).length > 0 } });
}));
labelTeam.get('/changes/:id/photo', wrap(async (req, res) => { await savedPhoto(res, (await theChange(req)).id); }));

labelTeam.post('/changes/:id/approve', wrap(async (req, res) => {
  const store = await getStore(); const c = await theChange(req); const repo = labelRepo(store);
  if (c.status !== 'pending') throw new PortalError('This change has already been settled.', { code: 'decided', status: 409 });
  if (req.body?.confirmed !== true) throw new PortalError('Tick the box to confirm you compared every value with the photo.', { code: 'confirm_required', field: 'confirmed', status: 400 });
  let content = c.content;
  if (req.body?.content) { try { content = cleanContent(req.body.content); } catch (err) { throw new PortalError(err.message, { code: 'bad_value', field: err.field, status: 400 }); } }
  const note = line(req.body?.note, 500);
  const problem = approvalProblem(content, note);
  if (problem) throw new PortalError(problem.message, { code: problem.code, field: problem.code === 'doubts' ? 'note' : problem.field, status: 400 });
  // Settled first, so two people can't both apply it; put back if the label can't be saved.
  if (!(await repo.decide(c.id, { status: 'approved', by: who(req), content }))) throw new PortalError('Someone else has just settled this change.', { code: 'decided', status: 409 });
  let saved = null;
  try { saved = await applyChange(nutritionRepo(store), c, content, note, who(req)); } catch (err) { await repo.reopen(c.id); throw err; }
  if (!saved) { await repo.reopen(c.id); throw new PortalError('This product is no longer in the Nutrition tab, so the change can\u2019t be saved to it.', { code: 'no_product', status: 409 }); }
  log.info('label change approved', { id: c.id, clientId: c.client_id, product: c.product, by: who(req) });
  res.json({ ok: true, ...(await overview(req)) });
}));

/** Send a change back to the client with what needs fixing. It stops counting toward their month. */
labelTeam.post('/changes/:id/return', wrap(async (req, res) => {
  const c = await theChange(req); const repo = labelRepo(await getStore());
  const reply = line(req.body?.reply, 500);
  if (reply.length < 5) throw new PortalError('Say what the client needs to fix. They\u2019ll see it on the label.', { code: 'reply_required', field: 'reply', status: 400 });
  if (!(await repo.decide(c.id, { status: 'returned', by: who(req), reply }))) throw new PortalError('This change has already been settled.', { code: 'decided', status: 409 });
  await repo.ask(c.client_id, c.product_key, reply, who(req));
  log.info('label change returned', { id: c.id, clientId: c.client_id, product: c.product, by: who(req) });
  res.json({ ok: true, ...(await overview(req)) });
}));
labelTeam.use((req, res) => res.status(404).json({ ok: false, code: 'not_found', error: 'Not found.' }));
labelTeam.use(onError);
