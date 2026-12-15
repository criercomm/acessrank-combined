import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../lib/logger.js';
import { getStore } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, contentDisposition, clearSessionCookie } from '../lib/portal.js';
import * as crm from '../lib/crm.js';
import { crmRepo } from '../lib/crm-repo.js';
import { aiReady, writeIntro, rewrite, writeReply } from '../lib/crm-ai.js';
import { microsoftReady, connectUrl, finishConnect, disconnect, deliverWith, sendTest, syncMailbox } from '../lib/crm-graph.js';

/**
 * Team API for prospecting, mounted at /api/portal/prospects.
 * Master operators only, like the Repository: it holds people's contact details and email. Everyone
 * else, clients included, gets "not found".
 */

const SAMPLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'prospecting', 'sample-prospects.csv');
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const mastersOnly = wrap(async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await sessionFor(await getStore(), req);
  if (!session) throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  if (!isStaff(session) || !session.isMaster) throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  req.portal = session; next();
});
const ok = (res, data = {}) => res.json({ ok: true, ...data });
const ids = (req) => (Array.isArray(req.body?.ids) ? req.body.ids.map(String) : []);

export const prospects = express.Router();

/** Microsoft sends the browser back here. A page, not JSON, so every outcome ends on the Setup screen. */
prospects.get('/mailbox/callback', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
  const store = await getStore(); const session = await sessionFor(store, req);
  if (!session) return res.redirect(303, '/client-login');
  if (!isStaff(session) || !session.isMaster) return res.redirect(303, '/portal');
  const { outcome } = microsoftReady() ? await finishConnect(store, session, req.query) : { outcome: 'failed' };
  return res.redirect(303, `/portal/prospects?mailbox=${outcome}#setup`);
}));

prospects.use(mastersOnly);

prospects.get('/', wrap(async (req, res) => ok(res, { ...(await crm.overview(await getStore(), req.portal)), ai: aiReady(), microsoft: microsoftReady() })));

/* ---- lists and files ---- */
prospects.get('/sample.csv', wrap(async (req, res) => {
  res.type('text/csv; charset=utf-8').setHeader('Content-Disposition', contentDisposition('Sample Prospects.csv')); res.send(await fs.readFile(SAMPLE));
}));
prospects.get('/export.csv', wrap(async (req, res) => {
  res.type('text/csv; charset=utf-8').setHeader('Content-Disposition', contentDisposition('Accessrank Prospects.csv')); res.send(await crm.exportCsv(await getStore()));
}));
prospects.post('/import', express.raw({ type: 'application/octet-stream', limit: '3mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new PortalError('That file is empty.', { code: 'file_empty', status: 400 });
  const text = req.body.toString('utf8');
  if (text.startsWith('PK')) throw new PortalError('That’s an Excel file. In Excel choose File, Save As, CSV, then import that.', { code: 'not_csv', status: 415 });
  const result = await crm.importCsv(await getStore(), req.portal, { text, filename: String(req.query.name ?? '').slice(0, 120), owner: String(req.query.owner ?? '') });
  log.info('prospects imported', { added: result.added, by: req.portal.email }); ok(res, { result });
}));
prospects.post('/sample', wrap(async (req, res) => ok(res, { result: await crm.importCsv(await getStore(), req.portal, { text: await fs.readFile(SAMPLE, 'utf8'), filename: 'Sample Prospects.csv', sample: true }) })));
prospects.delete('/sample', wrap(async (req, res) => ok(res, { removed: await crm.removeSamples(await getStore()) })));
prospects.post('/bulk', wrap(async (req, res) => {
  const { stage, owner, priority } = req.body ?? {}; const change = Object.fromEntries(Object.entries({ stage, owner, priority }).filter(([, v]) => v !== undefined));
  ok(res, { changed: await crm.bulkProspects(await getStore(), req.portal, ids(req), change) });
}));
prospects.post('/bulk-delete', wrap(async (req, res) => { const n = await crm.deleteProspects(await getStore(), ids(req)); log.info('prospects deleted', { n, by: req.portal.email }); ok(res, { removed: n }); }));

/** One draft for each ticked prospect. With `intros`, Claude opens each one; a failed intro leaves the plain pitch and says so. */
prospects.post('/bulk-draft', wrap(async (req, res) => {
  const store = await getStore(); const list = ids(req).slice(0, 25); const { pitchId, mailbox, intros } = req.body ?? {};
  if (!list.length) throw new PortalError('Tick at least one prospect.', { code: 'none_selected', status: 400 });
  const out = { drafted: 0, skipped: [], introsFailed: 0 };
  const one = async (id) => {
    const p = await crmRepo(store).get('prospects', id); if (!p) return;
    const label = p.contact_name ? `${p.contact_name}, ${p.company}` : p.company;
    if (p.do_not_contact) { out.skipped.push(`${label}: do not contact`); return; }
    let intro = '';
    if (intros && aiReady()) { try { const t = pitchId ? await crmRepo(store).get('pitches', pitchId) : null; intro = (await writeIntro(store, { prospectId: id, mailbox, body: t?.body ?? '' })).intro; } catch { out.introsFailed++; } }
    await crm.draftEmail(store, req.portal, id, { pitchId, mailbox, intro }); out.drafted++;
  };
  const queue = [...list]; await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await one(queue.shift()); }));
  ok(res, { result: out });
}));

/* ---- pitches, signatures, settings ---- */
prospects.post('/pitches', wrap(async (req, res) => ok(res, { pitch: await crm.savePitch(await getStore(), req.portal, null, req.body ?? {}) })));
prospects.put('/pitches/:id', wrap(async (req, res) => ok(res, { pitch: await crm.savePitch(await getStore(), req.portal, req.params.id, req.body ?? {}) })));
prospects.delete('/pitches/:id', wrap(async (req, res) => { await crm.deletePitch(await getStore(), req.params.id); ok(res); }));
prospects.put('/signatures/:mailbox', wrap(async (req, res) => ok(res, { signature: await crm.saveSignature(await getStore(), req.portal, req.params.mailbox, req.body ?? {}) })));
prospects.get('/signatures/:mailbox/preview', wrap(async (req, res) => sendPreview(res, crm.signatureHtml(await crm.getSignature(await getStore(), req.params.mailbox)))));
prospects.put('/settings', wrap(async (req, res) => { const s = await crm.saveSettings(await getStore(), req.portal, req.body ?? {}); ok(res, { settings: { ...s, footer: crm.footerText(s), window: crm.WINDOW_LABEL } }); }));

/* ---- previews ---- */
/** An email on a page of its own. Mail needs inline styles, which the site's policy forbids, so it gets a policy that allows those and nothing that runs. */
function sendPreview(res, html) {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-popups");
  res.type('html').send(crm.emailPage(html));
}
const EXAMPLE = { contact_name: 'Nora Whitfield', company: 'Bramble Bay Preserves', website: 'https://bramblebay.example', widget: 'accessibility widget', platform: 'Shopify' };
async function renderLoose(store, { subject = '', body = '', mailbox, kind = 'pitch', prospectId }) {
  const p = prospectId ? await crmRepo(store).get('prospects', String(prospectId)) : null; const box = crm.people().some((x) => x.email === mailbox) ? mailbox : crm.people()[0].email;
  const who = p ?? EXAMPLE;
  return crm.renderEmail(store, { mailbox: box, kind, subject: crm.fill(String(subject).slice(0, 250), who, box), body: crm.fill(String(body).slice(0, 12_000), who, box, p ? '' : '[Claude’s intro for this store goes here.]') });
}
prospects.post('/render', wrap(async (req, res) => { const r = await renderLoose(await getStore(), req.body ?? {}); ok(res, { subject: r.subject, html: r.html, text: r.text, page: crm.emailPage(r.html) }); }));
/** The same, as a page: the editor posts a small form into its preview frame. */
prospects.post('/preview', wrap(async (req, res) => sendPreview(res, (await renderLoose(await getStore(), req.body ?? {})).html)));
prospects.post('/test', wrap(async (req, res) => { const store = await getStore(); await sendTest(store, req.portal, String(req.body?.mailbox ?? ''), await renderLoose(store, req.body ?? {})); ok(res); }));
prospects.get('/emails/:id/preview', wrap(async (req, res) => {
  const store = await getStore(); const e = await crmRepo(store).get('emails', req.params.id);
  if (!e) throw new PortalError('That email no longer exists.', { code: 'not_found', status: 404 }); sendPreview(res, (await crm.renderEmail(store, e)).html);
}));

/* ---- emails ---- */
prospects.put('/emails/:id', wrap(async (req, res) => ok(res, { email: await crm.editEmail(await getStore(), req.portal, req.params.id, req.body ?? {}) })));
prospects.delete('/emails/:id', wrap(async (req, res) => { await crm.deleteEmail(await getStore(), req.params.id); ok(res); }));
prospects.get('/emails/:id/render', wrap(async (req, res) => {
  const store = await getStore(); const e = await crmRepo(store).get('emails', req.params.id); if (!e) throw new PortalError('That email no longer exists.', { code: 'not_found', status: 404 });
  const why = await crm.blocked(store, e, await crmRepo(store).get('prospects', e.prospect_id)); ok(res, { ...(await crm.renderEmail(store, e)), to: e.to_email, blocked: why });
}));
prospects.post('/emails/:id/approve', wrap(async (req, res) => ok(res, { email: await crm.approveEmail(await getStore(), req.portal, req.params.id) })));
prospects.post('/emails/:id/unqueue', wrap(async (req, res) => ok(res, { email: await crm.unqueueEmail(await getStore(), req.params.id) })));
prospects.post('/emails/:id/send', wrap(async (req, res) => { const store = await getStore(); const email = await crm.sendEmail(store, req.portal, req.params.id, deliverWith(store)); log.info('prospecting email sent', { emailId: email.id, mailbox: email.mailbox, by: req.portal.email }); ok(res, { email }); }));
prospects.post('/emails/:id/mark-sent', wrap(async (req, res) => ok(res, { email: await crm.markSentByHand(await getStore(), req.portal, req.params.id) })));
prospects.post('/emails/:id/reply', wrap(async (req, res) => ok(res, { email: await crm.draftReply(await getStore(), req.portal, req.params.id) })));
prospects.post('/emails/:id/read', wrap(async (req, res) => ok(res, { email: await crm.markRead(await getStore(), req.params.id, req.body?.read !== false) })));

/* ---- Claude ---- */
prospects.post('/ai/intro', wrap(async (req, res) => ok(res, await writeIntro(await getStore(), req.body ?? {}))));
prospects.post('/ai/rewrite', wrap(async (req, res) => ok(res, await rewrite(await getStore(), req.body ?? {}))));
prospects.post('/ai/reply', wrap(async (req, res) => ok(res, await writeReply(await getStore(), req.body ?? {}))));

/* ---- mailboxes ---- */
prospects.get('/mailbox/connect', wrap(async (req, res) => res.redirect(303, connectUrl(req.portal, String(req.query.mailbox ?? '')))));
prospects.post('/mailbox/disconnect', wrap(async (req, res) => { await disconnect(await getStore(), req.portal, String(req.body?.mailbox ?? '')); ok(res); }));
prospects.post('/mailbox/check', wrap(async (req, res) => {
  const store = await getStore(); let filed = 0; for (const b of await crm.mailboxes(store, req.portal)) if (b.connected) filed += await syncMailbox(store, b.mailbox); ok(res, { filed });
}));

/* ---- notes ---- */
prospects.put('/notes/:id', wrap(async (req, res) => { await crm.editNote(await getStore(), req.params.id, req.body?.detail); ok(res); }));
prospects.delete('/notes/:id', wrap(async (req, res) => { await crm.deleteNote(await getStore(), req.params.id); ok(res); }));

/* ---- one prospect (last, so the names above win) ---- */
prospects.post('/', wrap(async (req, res) => ok(res, { prospect: await crm.addProspect(await getStore(), req.portal, req.body ?? {}) })));
prospects.get('/:id', wrap(async (req, res) => ok(res, await crm.prospectDetail(await getStore(), req.params.id))));
prospects.put('/:id', wrap(async (req, res) => ok(res, { prospect: await crm.updateProspect(await getStore(), req.portal, req.params.id, req.body ?? {}) })));
prospects.post('/:id/notes', wrap(async (req, res) => { await crm.addNote(await getStore(), req.portal, req.params.id, req.body ?? {}); ok(res); }));
prospects.post('/:id/do-not-contact', wrap(async (req, res) => ok(res, { prospect: await crm.setDoNotContact(await getStore(), req.portal, req.params.id, req.body?.on !== false) })));
prospects.post('/:id/draft', wrap(async (req, res) => ok(res, { email: await crm.draftEmail(await getStore(), req.portal, req.params.id, req.body ?? {}) })));

prospects.use((err, req, res, _next) => {
  let status = err.status ?? 500; let code = err.code ?? 'error'; let message = err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  if (err.type === 'entity.too.large') { status = 413; code = 'file_too_large'; message = 'That file is too big. Keep it under 3 MB.'; }
  if (err.status502) { status = 502; code = 'microsoft'; message = err.message; }
  if (code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('prospects api error', { err: err.message, code, path: req.path, stack: err.stack?.split('\n')[1] });
  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
});
export default prospects;
