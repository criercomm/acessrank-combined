import express from 'express';
import { z } from 'zod';
import config from '../lib/config.js';
import { log } from '../lib/logger.js';
import { getStore } from '../lib/store.js';
import { hashIp, clientIp } from '../lib/identity.js';
import { parseOrThrow } from '../lib/validate.js';
import {
  PortalError, signIn, signOut, sessionFor, setSessionCookie, clearSessionCookie,
  adminOverview, createClient, renameClient, deleteClient, setClientServices, clientServices,
  createLogin, createClientWithSetup, resetLoginPassword, deleteLogin, changeOwnPassword,
  listClientFiles, addFile, getFile, deleteFile, setFileArea, addFileNote, fileNoteClientId, updateFileNote, deleteFileNote, contentDisposition, PASSWORD_MAX,
  listTeamFiles, addTeamFile, replaceTeamFile, getTeamFile, deleteTeamFile, listTeamNotes, addTeamNote, updateTeamNote, deleteTeamNote,
  listTeamTasks, addTeamTask, updateTeamTask, deleteTeamTask,
  addReport, listReports, getReport, deleteReport, saveApprovals, currentApprovals, adminApprovals, approvalHistory,
  setReportStatus, approvalsRecordCsv, loginClientId, isStaff, clientScope, canAccessClient, listOperators, createOperator, setOperatorRole, resetOperatorPassword,
  deleteOperator, setOperatorClients, changeOwnOperatorPassword,
  setWorkItem, clientAcr, acrPreview, acrUpdateText, addAcrDraft, getAcrDraft, publishAcr, mergedAcr, publishMergedAcr, CONFORMANCE_LEVELS,
} from '../lib/portal.js';
import { notifyApprovals } from '../lib/email.js';
import { reportCsp, withReturnLink } from '../lib/reportCsp.js';
import { generateAcrUpdatePdf, generateAcrPdf } from '../lib/pdf.js';
import { clientVpat, startVpat, refreshPrefill, saveVpat, importResults, discardVpat, vpatPreview, issueVpat, META_FIELDS } from '../lib/vpat.js';
import { ACTIVITY_KINDS, WRITABLE_KINDS, EVIDENCE_TYPES, listActivity, addActivity, recordActivity, activityCsv, kitRows, withStates, attachEvidence, activityClientId, getEvidence } from '../lib/activity.js';

/**
 * Client portal API, mounted at /api/portal.
 *
 *   anyone          POST /login
 *   signed in       POST /logout · GET /me · GET /files/:id · POST /password
 *   client only     GET /reports · GET|POST /reports/:id/approvals
 *   admin only      everything under /admin
 *
 * The one rule that matters: a client session can reach its own client's rows
 * and nothing else. Every client-facing handler takes the client id from the
 * SESSION, never from the request, and the single route that accepts an id from
 * the URL (file download) compares it to the session before sending a byte.
 */

const router = express.Router();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Nothing here is ever safe for a shared cache or the back button after sign-out.
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

/* -------------------------------------------------------------- guards --- */

const requireSession = (role = null) => wrap(async (req, res, next) => {
  const session = await sessionFor(await getStore(), req);
  if (!session) {
    throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  }
  // 'client' = a client login; 'staff' = the owner or any operator; 'master' = the
  // owner or a master operator. Anything else answers 404, not 403, so a client
  // login cannot confirm that the team API exists.
  const allowed = !role
    || (role === 'client' && session.role === 'client')
    || (role === 'staff' && isStaff(session))
    || (role === 'master' && isStaff(session) && session.isMaster);
  if (!allowed) {
    throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  }
  req.portal = session;
  next();
});

/** An operator reaches only the clients assigned to them; anything else answers "not found". */
async function assertClient(req, clientId) {
  if (!(await canAccessClient(await getStore(), req.portal, clientId))) {
    throw new PortalError('That client no longer exists.', { code: 'not_found', status: 404 });
  }
}

/* ------------------------------------------------------------- schemas --- */

const loginSchema = z.object({
  email: z.string().trim().min(3, 'Enter your email address.').max(254),
  password: z.string().min(1, 'Enter your password.').max(PASSWORD_MAX),
});

const passwordSchema = z.object({
  current: z.string().min(1, 'Enter your current password.').max(PASSWORD_MAX),
  next: z.string().min(1, 'Enter a new password.').max(PASSWORD_MAX),
});

const clientSchema = z.object({
  name: z.string().trim().min(1, 'Enter the client\u2019s company name.').max(200),
});

const loginCreateSchema = z.object({
  name: z.string().trim().max(200).optional().nullable(),
  email: z.string().trim().min(3, 'Enter the email address this person will sign in with.').max(254),
});

/* ------------------------------------------------------------- session --- */

router.post('/login', wrap(async (req, res) => {
  const input = parseOrThrow(loginSchema, req.body);
  const store = await getStore();
  const session = await signIn(store, { ...input, ipHash: hashIp(clientIp(req)) });
  setSessionCookie(res, session.token, session.maxAgeSeconds);
  res.json({ ok: true, role: session.role, next: isStaff(session) ? '/portal/approvals' : '/portal' });
}));

router.post('/logout', wrap(async (req, res) => {
  await signOut(await getStore(), req);
  clearSessionCookie(res);
  res.json({ ok: true });
}));

router.get('/me', requireSession(), wrap(async (req, res) => {
  const { portal } = req;
  if (isStaff(portal)) {
    return res.json({
      ok: true,
      role: portal.role,
      isMaster: Boolean(portal.isMaster),
      user: { email: portal.email, name: portal.name, passwordSetBy: portal.passwordSetBy ?? null },
    });
  }
  res.json({
    ok: true,
    role: 'client',
    user: { email: portal.email, name: portal.name, passwordSetBy: portal.passwordSetBy },
    client: { id: portal.clientId, name: portal.clientName, ...(await clientServices(await getStore(), portal.clientId)) },
    files: await listClientFiles(await getStore(), portal.clientId),
    reports: await listReports(await getStore(), portal.clientId),
  });
}));

router.post('/password', requireSession('client'), wrap(async (req, res) => {
  const input = parseOrThrow(passwordSchema, req.body);
  await changeOwnPassword(await getStore(), req.portal, input);
  log.info('portal client changed password', { userId: req.portal.userId });
  res.json({ ok: true });
}));

/* ----------------------------------------------------- reports (client) --- */

/** A client reaches its own client's reports only; anything else answers as "not found". */
async function ownReport(req) {
  const report = await getReport(await getStore(), req.params.id);
  if (!report || report.client_id !== req.portal.clientId) {
    throw new PortalError('That report is no longer available.', { code: 'not_found', status: 404 });
  }
  return report;
}

const approvalsSchema = z.object({
  name: z.string().trim().max(120),
  items: z.array(z.object({
    key: z.string().max(40),
    title: z.string().max(300).optional(),
    decision: z.string().max(20),
    choice: z.string().max(300).optional(),
    comment: z.string().max(6000).optional(),
    decidedAt: z.string().max(40).optional().nullable(),
  })).max(40),
});

router.get('/reports', requireSession('client'), wrap(async (req, res) => {
  res.json({ ok: true, reports: await listReports(await getStore(), req.portal.clientId) });
}));

router.get('/reports/:id/approvals', requireSession(), wrap(async (req, res) => {
  // A client reads their own report's answers; the team reads them for the clients they work on.
  let report;
  if (isStaff(req.portal)) {
    report = await getReport(await getStore(), req.params.id);
    if (!report || !(await canAccessClient(await getStore(), req.portal, report.client_id))) {
      throw new PortalError('That report is no longer available.', { code: 'not_found', status: 404 });
    }
  } else {
    report = await ownReport(req);
  }
  res.json({ ok: true, closed: report.status === 'closed', items: await currentApprovals(await getStore(), report.id) });
}));

router.post('/reports/:id/approvals', requireSession('client'), wrap(async (req, res) => {
  const report = await ownReport(req);
  const input = parseOrThrow(approvalsSchema, req.body);
  const store = await getStore();
  const result = await saveApprovals(store, req.portal, report, input);
  log.info('portal approvals saved', { reportId: report.id, clientId: report.client_id, userId: req.portal.userId, saved: result.saved, unchanged: result.unchanged });
  if (result.saved > 0) {
    await recordActivity(store, report.client_id, {
      kind: 'approval', title: `Client answered: ${report.title}`,
      details: `${result.saved} answer${result.saved === 1 ? '' : 's'} saved by ${result.signerName}.`,
      data: { reportId: report.id, answers: result.saved }, by: { name: result.signerName, email: req.portal.email },
    });
    // Told in the background: the client's answers are already saved, and a mail
    // problem must never turn that into an error on their screen.
    void notifyApprovals({
      clientName: req.portal.clientName, reportTitle: report.title, reportId: report.id,
      signerName: result.signerName, email: req.portal.email, changes: result.changes,
    });
  }
  res.status(201).json({ ok: true, saved: result.saved, unchanged: result.unchanged, savedAt: new Date().toISOString(), items: await currentApprovals(store, report.id) });
}));

/**
 * The permanent record of a report as a spreadsheet: every answer ever saved,
 * who gave it and when. The owning client and the team (for their clients) may
 * download it, whether the report is open or closed.
 */
router.get('/reports/:id/record', requireSession(), wrap(async (req, res) => {
  const store = await getStore();
  const report = await getReport(store, req.params.id);
  const allowed = report && (isStaff(req.portal)
    ? await canAccessClient(store, req.portal, report.client_id)
    : report.client_id === req.portal.clientId);
  if (!allowed) throw new PortalError('That report is no longer available.', { code: 'not_found', status: 404 });
  const csv = await approvalsRecordCsv(store, report);
  const slug = report.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'report';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`Approvals-record-${slug}.csv`));
  res.send(csv);
}));

/**
 * Download. Admins may fetch any file; a client only its own client's. A file
 * that belongs to someone else answers exactly like one that does not exist.
 */
router.get('/files/:id', requireSession(), wrap(async (req, res) => {
  const file = await getFile(await getStore(), req.params.id);
  const mine = file && (isStaff(req.portal)
    ? await canAccessClient(await getStore(), req.portal, file.client_id)
    : file.client_id === req.portal.clientId);
  if (!mine) {
    throw new PortalError('That file is no longer available.', { code: 'not_found', status: 404 });
  }
  const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
  res.setHeader('Content-Type', file.content_type);
  res.setHeader('Content-Length', String(data.length));
  // Always an attachment: nothing a person uploads is ever rendered on this origin.
  res.setHeader('Content-Disposition', contentDisposition(file.filename));
  res.end(data);
}));

/* --------------------------------------------------------------- admin --- */

const admin = express.Router();
admin.use(requireSession('staff'));

admin.get('/clients', wrap(async (req, res) => {
  res.json({
    ok: true,
    maxFileBytes: config.portal.maxFileMb * 1024 * 1024,
    clients: await adminOverview(await getStore(), await clientScope(await getStore(), req.portal)),
  });
}));

const clientCreateSchema = clientSchema.extend({
  login: loginCreateSchema.optional().nullable(),
  operatorIds: z.array(z.string().max(64)).max(200).optional(),
});

admin.post('/clients', requireSession('master'), wrap(async (req, res) => {
  const input = parseOrThrow(clientCreateSchema, req.body);
  const { client, login } = await createClientWithSetup(await getStore(), input);
  log.info('portal client created', { clientId: client.id, withLogin: Boolean(login) });
  res.status(201).json({ ok: true, client, login });
}));

admin.patch('/clients/:id', requireSession('master'), wrap(async (req, res) => {
  const { name } = parseOrThrow(clientSchema, req.body);
  res.json({ ok: true, client: await renameClient(await getStore(), req.params.id, name) });
}));

const servicesSchema = z.object({ humanTesting: z.boolean(), vpatFileId: z.string().uuid().nullable().optional() });

/** Whether the client has bought human testing, and which Compliance file is their VPAT. */
admin.patch('/clients/:id/services', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const input = parseOrThrow(servicesSchema, req.body);
  const client = await setClientServices(await getStore(), req.params.id, input);
  log.info('portal client services updated', { clientId: req.params.id, humanTesting: client.humanTesting, vpat: Boolean(client.vpatFileId), by: req.portal.email });
  res.json({ ok: true, client });
}));

admin.delete('/clients/:id', requireSession('master'), wrap(async (req, res) => {
  await deleteClient(await getStore(), req.params.id);
  log.info('portal client deleted', { clientId: req.params.id });
  res.json({ ok: true });
}));

admin.post('/clients/:id/logins', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const input = parseOrThrow(loginCreateSchema, req.body);
  const created = await createLogin(await getStore(), req.params.id, input);
  log.info('portal login created', { userId: created.user.id, clientId: req.params.id });
  // The password is returned once, here, and is never retrievable again.
  res.status(201).json({ ok: true, ...created });
}));

admin.post('/logins/:id/reset', wrap(async (req, res) => {
  await assertClient(req, await loginClientId(await getStore(), req.params.id));
  const reset = await resetLoginPassword(await getStore(), req.params.id);
  log.info('portal login password reset', { userId: req.params.id });
  res.json({ ok: true, ...reset });
}));

admin.delete('/logins/:id', wrap(async (req, res) => {
  await assertClient(req, await loginClientId(await getStore(), req.params.id));
  await deleteLogin(await getStore(), req.params.id);
  log.info('portal login deleted', { userId: req.params.id });
  res.json({ ok: true });
}));

/**
 * Upload one file: the raw bytes are the request body and the name rides in the
 * query string.
 *
 * Deliberately not multipart — that would need a parsing dependency for no gain,
 * since the admin page sends files one at a time anyway. The body is always
 * application/octet-stream so the global JSON parser (and its 100 kB ceiling)
 * never sees it, whatever kind of file it is.
 */
admin.post(
  '/clients/:id/files',
  express.raw({ type: 'application/octet-stream', limit: `${config.portal.maxFileMb}mb` }),
  wrap(async (req, res) => {
    await assertClient(req, req.params.id);
    if (!Buffer.isBuffer(req.body)) {
      // body-parser leaves an empty body unparsed, so "no Buffer" is either a
      // zero-byte file or a request that was not sent as octet-stream at all.
      if (req.is('application/octet-stream') !== false) {
        throw new PortalError('That file is empty.', { code: 'file_empty' });
      }
      throw new PortalError('Upload the file as application/octet-stream.', { code: 'bad_upload', status: 415 });
    }
    const file = await addFile(await getStore(), req.params.id, {
      filename: typeof req.query.name === 'string' ? req.query.name : '',
      data: req.body,
      area: ['compliance', 'approvals'].includes(req.query.area) ? req.query.area : 'files',
    });
    log.info('portal file uploaded', { fileId: file.id, clientId: req.params.id, bytes: file.size });
    res.status(201).json({ ok: true, file });
  }),
);

/** Publish a report page into a client's portal. The raw body is the HTML; the title rides in the query. */
admin.post(
  '/clients/:id/reports',
  express.raw({ type: 'application/octet-stream', limit: `${config.portal.maxFileMb}mb` }),
  wrap(async (req, res) => {
    await assertClient(req, req.params.id);
    if (!Buffer.isBuffer(req.body)) {
      throw new PortalError('That report is empty.', { code: 'file_empty' });
    }
    const report = await addReport(await getStore(), req.params.id, {
      title: typeof req.query.title === 'string' ? req.query.title : '',
      html: req.body.toString('utf8'),
    });
    log.info('portal report published', { reportId: report.id, clientId: req.params.id, bytes: report.size });
    await recordActivity(await getStore(), req.params.id, { kind: 'packet', title: `Approval packet published: ${report.title}`, data: { reportId: report.id }, by: req.portal });
    res.status(201).json({ ok: true, report });
  }),
);

const statusSchema = z.object({ status: z.enum(['open', 'closed']) });

/** Close a report (it moves to Past approvals and stops taking answers) or reopen it. */
admin.patch('/reports/:id', wrap(async (req, res) => {
  const { status } = parseOrThrow(statusSchema, req.body);
  const found = await getReport(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  const report = await setReportStatus(await getStore(), req.portal, req.params.id, status);
  log.info('portal report status changed', { reportId: report.id, status, by: req.portal.email });
  await recordActivity(await getStore(), report.clientId ?? found.client_id, { kind: 'packet', title: `Approval ${status === 'closed' ? 'closed' : 'reopened'}: ${report.title}`, data: { reportId: report.id }, by: req.portal });
  res.json({ ok: true, report });
}));

admin.delete('/reports/:id', wrap(async (req, res) => {
  const found = await getReport(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  await deleteReport(await getStore(), req.params.id);
  log.info('portal report deleted', { reportId: req.params.id });
  res.json({ ok: true });
}));

/** Every report's current answers, newest activity first. */
admin.get('/approvals', wrap(async (req, res) => {
  res.json({ ok: true, reports: await adminApprovals(await getStore(), await clientScope(await getStore(), req.portal)) });
}));

admin.get('/reports/:id/history', wrap(async (req, res) => {
  const found = await getReport(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  res.json({ ok: true, history: await approvalHistory(await getStore(), req.params.id) });
}));

admin.patch('/files/:id', wrap(async (req, res) => {
  const found = await getFile(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  const row = await setFileArea(await getStore(), req.params.id, req.body && req.body.area);
  log.info('portal file moved', { fileId: req.params.id, area: row.area });
  res.json({ ok: true, file: { id: row.id, area: row.area } });
}));

admin.delete('/files/:id', wrap(async (req, res) => {
  const found = await getFile(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  await deleteFile(await getStore(), req.params.id);
  log.info('portal file deleted', { fileId: req.params.id });
  res.json({ ok: true });
}));

/** Notes on a client's Other files and Past approvals. Staff only, and only for clients this person can reach. */
const fileNoteSchema = z.object({ body: z.string().max(4000) });

admin.post('/files/:id/notes', wrap(async (req, res) => {
  const found = await getFile(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  const input = parseOrThrow(fileNoteSchema, req.body);
  const note = await addFileNote(await getStore(), req.portal, req.params.id, input.body);
  log.info('portal file note added', { noteId: note.id, fileId: note.fileId, by: req.portal.email });
  res.status(201).json({ ok: true, note });
}));

admin.patch('/file-notes/:id', wrap(async (req, res) => {
  await assertClient(req, await fileNoteClientId(await getStore(), req.params.id));
  const input = parseOrThrow(fileNoteSchema, req.body);
  const note = await updateFileNote(await getStore(), req.params.id, input.body);
  log.info('portal file note edited', { noteId: note.id, by: req.portal.email });
  res.json({ ok: true, note });
}));

admin.delete('/file-notes/:id', wrap(async (req, res) => {
  await assertClient(req, await fileNoteClientId(await getStore(), req.params.id));
  await deleteFileNote(await getStore(), req.params.id);
  log.info('portal file note deleted', { noteId: req.params.id, by: req.portal.email });
  res.json({ ok: true });
}));


/* ------------------------------------------------- work to do and Evidence File --- */
// Staff only (the whole admin router), and only for clients this person can reach.

const workSchema = z.object({
  done: z.boolean(),
  queue: z.boolean().optional(),
  note: z.string().max(4000).optional(),
  criterion: z.string().max(400).optional(),
  conformance: z.enum(['', ...Object.keys(CONFORMANCE_LEVELS)]).optional(),
});

/** Tick or untick one approved item, and optionally queue it for the next Evidence File update. */
admin.put('/reports/:id/work/:key', wrap(async (req, res) => {
  const found = await getReport(await getStore(), req.params.id);
  await assertClient(req, found ? found.client_id : null);
  const input = parseOrThrow(workSchema, req.body);
  const work = await setWorkItem(await getStore(), req.portal, req.params.id, req.params.key, input);
  // Logged once, when the item is first ticked (a later note or "add to Evidence File" keeps the first date).
  const logged = work.done && work.doneAt
    && (await listActivity(await getStore(), found.client_id)).some((e) => e.kind === 'work' && e.data.reportId === found.id && e.data.item === req.params.key && e.data.doneAt === work.doneAt);
  if (work.done && work.doneAt && !logged) {
    const item = (await currentApprovals(await getStore(), req.params.id)).find((a) => a.key === req.params.key);
    await recordActivity(await getStore(), found.client_id, {
      kind: 'work', title: `Marked done and live: ${item ? item.title : req.params.key}`,
      details: `From ${found.title}.`, data: { reportId: found.id, item: req.params.key, doneAt: work.doneAt }, by: req.portal,
    });
  }
  log.info('portal work item saved', { reportId: req.params.id, key: req.params.key, done: work.done, acr: work.acrState, by: req.portal.email });
  res.json({ ok: true, work });
}));

admin.get('/clients/:id/acr', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  res.json({ ok: true, ...(await clientAcr(await getStore(), req.params.id)) });
}));

/** What Build would change, in plain words, before anything is built. */
admin.get('/clients/:id/acr/preview', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  res.json({ ok: true, preview: await acrPreview(await getStore(), req.portal, req.params.id) });
}));

const rawUpload = express.raw({ type: 'application/octet-stream', limit: `${config.portal.maxFileMb}mb` });
const uploadedBytes = (req) => {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (req.is('application/octet-stream') !== false) throw new PortalError('That file is empty.', { code: 'file_empty' });
  throw new PortalError('Upload the file as application/octet-stream.', { code: 'bad_upload', status: 415 });
};

/** Upload a new Evidence File draft (team only; the client never sees drafts). */
admin.post('/clients/:id/acr/drafts', rawUpload, wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const draft = await addAcrDraft(await getStore(), req.portal, req.params.id, {
    filename: typeof req.query.name === 'string' ? req.query.name : '', data: uploadedBytes(req),
  });
  log.info('portal acr draft uploaded', { draftId: draft.id, clientId: req.params.id, bytes: draft.size, by: req.portal.email });
  await recordActivity(await getStore(), req.params.id, { kind: 'acr', title: `Evidence File draft uploaded: ${draft.name}`, by: req.portal });
  res.status(201).json({ ok: true, draft });
}));

admin.get('/acr-drafts/:id', wrap(async (req, res) => {
  const draft = await getAcrDraft(await getStore(), req.params.id);
  await assertClient(req, draft ? draft.client_id : null);
  if (!draft) throw new PortalError('That draft is no longer available.', { code: 'not_found', status: 404 });
  const data = Buffer.isBuffer(draft.data) ? draft.data : Buffer.from(draft.data);
  res.setHeader('Content-Type', draft.content_type);
  res.setHeader('Content-Length', String(data.length));
  res.setHeader('Content-Disposition', contentDisposition(draft.filename));
  res.end(data);
}));

/** Tests swap the Chromium renderer for a stub through app.locals. */
const acrPdf = (req, merged, clientName) => (req.app.locals.renderAcrPdf ?? generateAcrPdf)(merged.html, {
  header: merged.header, footer: merged.footer, clientName, version: merged.version, dateText: merged.dateText,
});

/**
 * Build. With an HTML draft: the draft with every queued change merged in, as a PDF
 * (?format=html gives the merged HTML). With any other draft: the queued changes as a
 * dated PDF to apply by hand (?format=txt for plain text).
 */
admin.get('/clients/:id/acr/update', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const store = await getStore();
  const builtAt = new Date();
  const { acr, merged } = await mergedAcr(store, req.portal, req.params.id, builtAt);
  if (merged) {
    if (req.query.format === 'html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', contentDisposition(`${merged.base}.html`));
      return res.end(merged.html);
    }
    const pdf = await acrPdf(req, merged, acr.client.name);
    log.info('portal acr merged', { clientId: req.params.id, items: acr.queue.length, version: merged.version, bytes: pdf.length, by: req.portal.email });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader('Content-Disposition', contentDisposition(`${merged.base}.pdf`));
    return res.end(pdf);
  }
  const stamp = builtAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' }).replace(',', '');
  const name = `${acr.client.name} Evidence File Update ${stamp}`;
  if (req.query.format === 'txt') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`${name}.txt`));
    return res.end(acrUpdateText(acr, req.portal));
  }
  const pdf = await generateAcrUpdatePdf(acr, {
    builtAt,
    builtBy: req.portal.name || req.portal.email || 'Accessrank',
    conformance: CONFORMANCE_LEVELS,
    decisions: { approve: 'Approved', changes: 'Changes requested', comment: 'Comment' },
  });
  log.info('portal acr update built', { clientId: req.params.id, items: acr.queue.length, bytes: pdf.length, by: req.portal.email });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(pdf.length));
  res.setHeader('Content-Disposition', contentDisposition(`${name}.pdf`));
  res.end(pdf);
}));

/**
 * Publish the updated Evidence File to the client's Compliance files and mark the queued changes as applied.
 * With an HTML draft and no upload, the server merges and prints the Evidence File itself; otherwise the
 * uploaded file is published as it is.
 */
admin.post('/clients/:id/acr/publish', rawUpload, wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const store = await getStore();
  const uploaded = Buffer.isBuffer(req.body) && req.body.length > 0;
  if (!uploaded) {
    const { acr, merged } = await mergedAcr(store, req.portal, req.params.id);
    if (merged) {
      if (!acr.queue.length) throw new PortalError('No changes are queued, so there is nothing new to publish.', { code: 'acr_nothing_queued', status: 409 });
      const pdf = await acrPdf(req, merged, acr.client.name);
      const out = await publishMergedAcr(store, req.portal, req.params.id, {
        pdfName: `${merged.base}.pdf`, pdf, htmlName: `${merged.base}.html`, html: merged.html,
      });
      log.info('portal acr published', { clientId: req.params.id, fileId: out.file.id, applied: out.applied, version: merged.version, by: req.portal.email });
      await recordActivity(store, req.params.id, {
        kind: 'acr', title: `Evidence File Version ${merged.version} published to the client`,
        details: `${out.file.name}. ${out.applied} approved change${out.applied === 1 ? '' : 's'} added to the record.`,
        data: { version: merged.version, applied: out.applied }, by: req.portal,
      });
      return res.status(201).json({ ok: true, version: merged.version, ...out });
    }
  }
  const out = await publishAcr(store, req.portal, req.params.id, {
    filename: typeof req.query.name === 'string' ? req.query.name : '', data: uploadedBytes(req),
  });
  log.info('portal acr published', { clientId: req.params.id, fileId: out.file.id, applied: out.applied, by: req.portal.email });
  await recordActivity(store, req.params.id, { kind: 'acr', title: `Evidence File published to the client: ${out.file.name}`, data: { applied: out.applied }, by: req.portal });
  res.status(201).json({ ok: true, ...out });
}));

/* ----------------------------------------------------------- VPAT builder --- */
// Team only. Builds a client's VPAT (Accessibility Conformance Report) from their Evidence File
// and their human testing results. The client sees only the issued PDF, in their Compliance files.

admin.get('/clients/:id/vpat', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  res.json({ ok: true, ...(await clientVpat(await getStore(), req.params.id)) });
}));

admin.post('/clients/:id/vpat', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const store = await getStore();
  const out = await startVpat(store, req.portal, req.params.id);
  log.info('portal vpat draft started', { clientId: req.params.id, by: req.portal.email });
  await recordActivity(store, req.params.id, { kind: 'acr', title: 'VPAT draft started from the Evidence File', by: req.portal });
  res.status(201).json({ ok: true, ...out });
}));

admin.post('/clients/:id/vpat/refresh', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  res.json({ ok: true, ...(await refreshPrefill(await getStore(), req.portal, req.params.id)) });
}));

const vpatRowSchema = z.object({
  level: z.string().max(40).optional(),
  remarks: z.string().max(4000).optional(),
  evidence: z.string().max(800).optional(),
  flow: z.string().max(800).optional(),
}).strict();
const vpatSchema = z.object({
  meta: z.object(Object.fromEntries(Object.keys(META_FIELDS).map((k) => [k, z.string().max(8000).optional()]))).strict().optional(),
  rows: z.record(z.string().regex(/^\d\.\d{1,2}\.\d{1,2}$/), vpatRowSchema).optional(),
}).strict();

admin.put('/clients/:id/vpat', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const input = parseOrThrow(vpatSchema, req.body);
  if (input.rows && Object.keys(input.rows).length > 60) throw new PortalError('Too many rows in one save.', { code: 'too_many_rows' });
  res.json({ ok: true, ...(await saveVpat(await getStore(), req.portal, req.params.id, input)) });
}));

/** Import the testing vendor's results sheet (.xlsx or .csv). */
admin.post('/clients/:id/vpat/import', rawUpload, wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const store = await getStore();
  const { summary, vpat } = await importResults(store, req.portal, req.params.id, {
    filename: typeof req.query.name === 'string' ? req.query.name : '', data: uploadedBytes(req),
  });
  log.info('portal vpat results imported', { clientId: req.params.id, filled: summary.filled, skipped: summary.skipped.length, by: req.portal.email });
  await recordActivity(store, req.params.id, {
    kind: 'acr', title: `Human testing results imported into the VPAT draft: ${summary.filename}`,
    details: `${summary.filled} criteria filled${summary.skipped.length ? `, ${summary.skipped.length} rows skipped` : ''}.`, by: req.portal,
  });
  res.json({ ok: true, summary, ...vpat });
}));

/** The draft as a page, marked DRAFT. Self-contained: no script, no outside requests. */
admin.get('/clients/:id/vpat/preview', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const html = await vpatPreview(await getStore(), req.params.id);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
  res.end(html);
}));

admin.post('/clients/:id/vpat/issue', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const store = await getStore();
  const render = (html, { footer, clientName, dateText }) => (req.app.locals.renderAcrPdf ?? generateAcrPdf)(html, {
    header: '', footer, clientName, version: '', dateText,
  });
  const out = await issueVpat(store, req.portal, req.params.id, { render });
  log.info('portal vpat issued', { clientId: req.params.id, fileId: out.file.id, by: req.portal.email });
  await recordActivity(store, req.params.id, { kind: 'acr', title: `VPAT issued to the client: ${out.file.name}`, by: req.portal });
  res.status(201).json({ ok: true, file: out.file, htmlFile: out.htmlFile, ...out.vpat });
}));

admin.delete('/clients/:id/vpat', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const store = await getStore();
  const out = await discardVpat(store, req.params.id);
  await recordActivity(store, req.params.id, { kind: 'acr', title: 'VPAT draft discarded', by: req.portal });
  res.json({ ok: true, ...out });
}));

/* --------------------------------------------------------- activity log --- */
// One running record per client. Append-only: there is no route that edits or deletes an entry.

const activitySchema = z.object({
  kind: z.string().max(20),
  title: z.string().max(600),
  details: z.string().max(8000).optional(),
  happenedOn: z.string().max(10).optional().nullable(),
  source: z.enum(['operator', 'agent']).optional(),
  agent: z.string().max(160).optional(),
  correctsId: z.string().max(64).optional().nullable(),
  data: z.record(z.string(), z.any()).optional().nullable(),
});

/**
 * The log, newest first. ?format=csv downloads it as a spreadsheet; ?format=kit-rows gives the
 * remediation log in the shape the Evidence File kit reads (rows.json).
 */
admin.get('/clients/:id/activity', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const entries = await listActivity(await getStore(), req.params.id);
  if (req.query.format === 'csv') {
    const { client } = await clientAcr(await getStore(), req.params.id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`${client.name} Activity Log.csv`));
    return res.send(activityCsv(entries));
  }
  if (req.query.format === 'kit-rows') return res.json(kitRows(entries));
  res.json({ ok: true, kinds: ACTIVITY_KINDS, writable: WRITABLE_KINDS, evidenceTypes: EVIDENCE_TYPES, maxFileBytes: config.portal.maxFileMb * 1024 * 1024, ...withStates(entries) });
}));

/** Add one entry: an operator from the client's page, or an agent through an operator's session. */
admin.post('/clients/:id/activity', wrap(async (req, res) => {
  await assertClient(req, req.params.id);
  const input = parseOrThrow(activitySchema, req.body);
  const entry = await addActivity(await getStore(), req.portal, req.params.id, input);
  log.info('portal activity logged', { entryId: entry.id, clientId: req.params.id, kind: entry.kind, source: entry.source, by: req.portal.email });
  res.status(201).json({ ok: true, entry });
}));

/** Attach an entry's evidence file: raw bytes in the body, the name in the query. One file, once. */
admin.post('/activity/:entryId/file', rawUpload, wrap(async (req, res) => {
  const owner = await activityClientId(await getStore(), req.params.entryId);
  if (!owner) throw new PortalError('That entry no longer exists.', { code: 'not_found', status: 404 });
  await assertClient(req, owner);
  const entry = await attachEvidence(await getStore(), req.portal, req.params.entryId, {
    filename: typeof req.query.name === 'string' ? req.query.name : '', data: uploadedBytes(req),
  });
  log.info('portal activity file attached', { entryId: entry.id, clientId: entry.clientId, bytes: entry.file.size, by: req.portal.email });
  res.status(201).json({ ok: true, entry });
}));

/** Download an entry's evidence file. Always an attachment: nothing uploaded is rendered on this origin. */
admin.get('/activity/:entryId/file', wrap(async (req, res) => {
  const file = await getEvidence(await getStore(), req.params.entryId);
  if (!file) throw new PortalError('That file is no longer available.', { code: 'not_found', status: 404 });
  await assertClient(req, file.clientId);
  res.setHeader('Content-Type', file.type);
  res.setHeader('Content-Length', String(file.data.length));
  res.setHeader('Content-Disposition', contentDisposition(file.name));
  res.end(file.data);
}));

/* ------------------------------------------------------------ operators --- */

const operatorSchema = z.object({
  name: z.string().trim().max(120),
  email: z.string().trim().min(3, 'Enter the email address this operator will sign in with.').max(254),
  role: z.enum(['master', 'operator']).default('operator'),
});
const roleSchema = z.object({ role: z.enum(['master', 'operator']) });
const assignSchema = z.object({ clientIds: z.array(z.string().max(64)).max(500) });

/** Any operator may change their own password; the owner login has no password to change here. */
router.post('/operator/password', requireSession('staff'), wrap(async (req, res) => {
  if (req.portal.role !== 'operator') {
    throw new PortalError('The owner password is set in the server settings.', { code: 'not_operator', status: 400 });
  }
  const input = parseOrThrow(passwordSchema, req.body);
  await changeOwnOperatorPassword(await getStore(), req.portal, input);
  res.json({ ok: true });
}));

const operators = express.Router();
operators.use(requireSession('master'));

operators.get('/', wrap(async (req, res) => {
  res.json({ ok: true, ...(await listOperators(await getStore())) });
}));

operators.post('/', wrap(async (req, res) => {
  const input = parseOrThrow(operatorSchema, req.body);
  const created = await createOperator(await getStore(), input);
  log.info('portal operator created', { operatorId: created.operator.id, role: created.operator.role, by: req.portal.email });
  // The password is returned once, here, and is never retrievable again.
  res.status(201).json({ ok: true, ...created });
}));

operators.patch('/:id', wrap(async (req, res) => {
  const { role } = parseOrThrow(roleSchema, req.body);
  const operator = await setOperatorRole(await getStore(), req.portal, req.params.id, role);
  log.info('portal operator role changed', { operatorId: req.params.id, role, by: req.portal.email });
  res.json({ ok: true, operator });
}));

operators.post('/:id/reset', wrap(async (req, res) => {
  const reset = await resetOperatorPassword(await getStore(), req.params.id);
  log.info('portal operator password reset', { operatorId: req.params.id, by: req.portal.email });
  res.json({ ok: true, ...reset });
}));

operators.put('/:id/clients', wrap(async (req, res) => {
  const { clientIds } = parseOrThrow(assignSchema, req.body);
  const operator = await setOperatorClients(await getStore(), req.params.id, clientIds);
  log.info('portal operator clients assigned', { operatorId: req.params.id, count: operator.clientIds.length, by: req.portal.email });
  res.json({ ok: true, operator });
}));

operators.delete('/:id', wrap(async (req, res) => {
  await deleteOperator(await getStore(), req.portal, req.params.id);
  log.info('portal operator removed', { operatorId: req.params.id, by: req.portal.email });
  res.json({ ok: true });
}));

router.use('/operators', operators);

/* ------------------------------------------------- team repository --- */

/**
 * A shared drawer for master operators: add, download, delete. Nothing else.
 * Every route is master-only and answers 404 to anyone else, so a client login
 * or a regular operator cannot even confirm it exists.
 */
const teamFiles = express.Router();
teamFiles.use(requireSession('master'));

teamFiles.get('/', wrap(async (req, res) => {
  res.json({ ok: true, maxFileBytes: config.portal.maxFileMb * 1024 * 1024, files: await listTeamFiles(await getStore()) });
}));

teamFiles.post(
  '/',
  express.raw({ type: 'application/octet-stream', limit: `${config.portal.maxFileMb}mb` }),
  wrap(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) {
      if (req.is('application/octet-stream') !== false) throw new PortalError('That file is empty.', { code: 'file_empty' });
      throw new PortalError('Upload the file as application/octet-stream.', { code: 'bad_upload', status: 415 });
    }
    const file = await addTeamFile(await getStore(), req.portal, {
      filename: typeof req.query.name === 'string' ? req.query.name : '',
      data: req.body,
    });
    log.info('portal team file added', { fileId: file.id, bytes: file.size, by: req.portal.email });
    res.status(201).json({ ok: true, file });
  }),
);

teamFiles.get('/:id', wrap(async (req, res) => {
  const file = await getTeamFile(await getStore(), req.params.id);
  if (!file) throw new PortalError('That file is no longer available.', { code: 'not_found', status: 404 });
  const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
  res.setHeader('Content-Type', file.content_type);
  res.setHeader('Content-Length', String(data.length));
  // Always an attachment: nothing a person uploads is ever rendered on this origin.
  res.setHeader('Content-Disposition', contentDisposition(file.filename));
  res.end(data);
}));

teamFiles.put(
  '/:id',
  express.raw({ type: 'application/octet-stream', limit: `${config.portal.maxFileMb}mb` }),
  wrap(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) {
      if (req.is('application/octet-stream') !== false) throw new PortalError('That file is empty.', { code: 'file_empty' });
      throw new PortalError('Upload the file as application/octet-stream.', { code: 'bad_upload', status: 415 });
    }
    const file = await replaceTeamFile(await getStore(), req.portal, req.params.id, {
      filename: typeof req.query.name === 'string' ? req.query.name : '',
      data: req.body,
    });
    log.info('portal team file replaced', { fileId: file.id, bytes: file.size, by: req.portal.email });
    res.json({ ok: true, file });
  }),
);

teamFiles.delete('/:id', wrap(async (req, res) => {
  await deleteTeamFile(await getStore(), req.params.id);
  log.info('portal team file deleted', { fileId: req.params.id, by: req.portal.email });
  res.json({ ok: true });
}));

router.use('/team-files', teamFiles);

/** Team notes: master-only notes that sit under a file or a punch list task. Any master can edit or delete one. */
const teamNotes = express.Router();
teamNotes.use(requireSession('master'));

teamNotes.get('/', wrap(async (req, res) => {
  res.json({ ok: true, notes: await listTeamNotes(await getStore()) });
}));

teamNotes.post('/', wrap(async (req, res) => {
  const input = parseOrThrow(z.object({ fileId: z.string().max(64).optional(), taskId: z.string().max(64).optional(), body: z.string().max(4000) }), req.body);
  const note = await addTeamNote(await getStore(), req.portal, { fileId: input.fileId, taskId: input.taskId }, input.body);
  log.info('portal team note added', { noteId: note.id, fileId: note.fileId, taskId: note.taskId, by: req.portal.email });
  res.status(201).json({ ok: true, note });
}));

teamNotes.patch('/:id', wrap(async (req, res) => {
  const input = parseOrThrow(z.object({ body: z.string().max(4000) }), req.body);
  const note = await updateTeamNote(await getStore(), req.params.id, input.body);
  log.info('portal team note edited', { noteId: note.id, by: req.portal.email });
  res.json({ ok: true, note });
}));

teamNotes.delete('/:id', wrap(async (req, res) => {
  await deleteTeamNote(await getStore(), req.params.id);
  log.info('portal team note deleted', { noteId: req.params.id, by: req.portal.email });
  res.json({ ok: true });
}));

router.use('/team-notes', teamNotes);

/** The punch list: master-only tasks that anyone with that role can add, edit, tick off and delete. */
const teamTasks = express.Router();
teamTasks.use(requireSession('master'));

teamTasks.get('/', wrap(async (req, res) => {
  res.json({ ok: true, tasks: await listTeamTasks(await getStore()) });
}));

teamTasks.post('/', wrap(async (req, res) => {
  const input = parseOrThrow(z.object({ text: z.string().max(1000) }), req.body);
  const task = await addTeamTask(await getStore(), req.portal, input.text);
  log.info('portal team task added', { taskId: task.id, by: req.portal.email });
  res.status(201).json({ ok: true, task });
}));

teamTasks.patch('/:id', wrap(async (req, res) => {
  const input = parseOrThrow(z.object({ text: z.string().max(1000).optional(), done: z.boolean().optional() }), req.body);
  const task = await updateTeamTask(await getStore(), req.params.id, input);
  log.info('portal team task updated', { taskId: task.id, by: req.portal.email });
  res.json({ ok: true, task });
}));

teamTasks.delete('/:id', wrap(async (req, res) => {
  await deleteTeamTask(await getStore(), req.params.id);
  log.info('portal team task deleted', { taskId: req.params.id, by: req.portal.email });
  res.json({ ok: true });
}));

router.use('/team-tasks', teamTasks);

router.use('/admin', admin);

/* -------------------------------------------------------------- errors --- */

router.use((req, res) => {
  res.status(404).json({ ok: false, code: 'not_found', error: 'Not found.' });
});

router.use((err, req, res, _next) => {
  let status = err.status ?? 500;
  let message = err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  let code = err.code ?? 'error';

  // body-parser's "too large" error carries no public flag of its own.
  if (err.type === 'entity.too.large') {
    status = 413;
    code = 'file_too_large';
    message = `That file is over the ${config.portal.maxFileMb} MB limit.`;
  }
  // An expired or revoked session: drop the dead cookie so the browser stops sending it.
  if (code === 'signed_out') clearSessionCookie(res);

  if (status >= 500) {
    log.error('portal api error', { err: err.message, code, path: req.path, stack: err.stack?.split('\n')[1] });
  } else {
    log.info('portal api rejected', { code, path: req.path, status });
  }

  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
});

/* ------------------------------------------------------- report page --- */

/**
 * GET /portal/report/:id — the report itself, rendered in the browser.
 *
 * The owning client may open it, and so may the team. Anyone else, including a
 * client who guesses another client's id, gets the same 404 as a report that
 * does not exist. It is served from our origin so the page's own script can call
 * the portal API with the visitor's session; reportCsp() is what keeps that
 * script limited to the blocks that are in the document.
 */
export const reportPage = wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const session = await sessionFor(await getStore(), req);
  if (!session) return res.redirect(302, '/client-login');
  const report = await getReport(await getStore(), req.params.id);
  const allowed = report && (isStaff(session)
    ? await canAccessClient(await getStore(), session, report.client_id)
    : report.client_id === session.clientId);
  if (!allowed) {
    return res.status(404).type('text/plain').send('That report is no longer available.');
  }
  // Every report ends with a way back to the client's portal: the client to their own,
  // the team to that client's page in the operator portal.
  const page = withReturnLink(report.html, isStaff(session)
    ? { href: `/portal/client#client=${encodeURIComponent(report.client_id)}`, label: 'Return to this client\u2019s portal' }
    : { href: '/portal', label: 'Return to your client portal' });
  const base = res.getHeader('Content-Security-Policy');
  if (typeof base === 'string') res.setHeader('Content-Security-Policy', reportCsp(base, page));
  return res.type('text/html; charset=utf-8').send(page);
});

/* ---------------------------------------------------------- page gates --- */

/**
 * Guards the portal PAGES (not the API): /portal needs any session,
 * /portal/admin needs the admin one. Without it the visitor is sent to the
 * sign-in page rather than shown an empty shell.
 *
 * The pages hold no client data themselves — everything comes from the API
 * above, which checks the session again on every call — so this is about not
 * showing a broken page, and about keeping the admin screen's existence private.
 */
export const portalPageGate = wrap(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  res.setHeader('Cache-Control', 'private, no-store');

  let session = null;
  try {
    session = await sessionFor(await getStore(), req);
  } catch (err) {
    log.error('portal gate could not read the session', { err: err.message });
  }

  if (!session) return res.redirect(302, '/client-login');
  if (req.path === '/admin' || req.path === '/admin/') {
    return res.redirect(302, isStaff(session) ? '/portal/approvals' : '/portal');
  }
  const staffPage = /^\/(approvals|clients|client|vpat|repository|operators|social|social-post|blog|walk|nutrition|label-changes|client-blogs|reports|prospects)(\/|$)/.test(req.path);
  if (staffPage && !isStaff(session)) return res.redirect(302, '/portal');
  // Repository, Prospects and Operators are for master operators; everyone else lands on Approvals.
  if (/^\/(repository|operators|prospects)(\/|$)/.test(req.path) && !session.isMaster) {
    return res.redirect(302, '/portal/approvals');
  }
  // Staff open the client page only to look at it as a client does: /portal?as=<client id>.
  const viewingAs = (req.path === '/' || req.path === '') && typeof req.query.as === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.as);
  if (!staffPage && isStaff(session) && !viewingAs) return res.redirect(302, '/portal/approvals');
  return next();
});

/** Someone already signed in who opens the sign-in page goes straight to their portal. */
export const loginPageGate = wrap(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const session = await sessionFor(await getStore(), req);
    if (session) return res.redirect(302, isStaff(session) ? '/portal/approvals' : '/portal');
  } catch (err) {
    log.error('portal gate could not read the session', { err: err.message });
  }
  return next();
});

export default router;
