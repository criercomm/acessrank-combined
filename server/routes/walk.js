import express from 'express';
import crypto from 'node:crypto';
import { log } from '../lib/logger.js';
import { getStore } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, clearSessionCookie } from '../lib/portal.js';
import { runWalkthrough, WALK_VERSION } from '../lib/walkthrough.js';

/**
 * Team API for the keyboard walk-through (server/lib/walkthrough.js), mounted at /api/portal/walk.
 * Internal only for now: every route needs a team session (the owner or any operator), and clients
 * get "not found". The public free check (/api/scan) is untouched.
 *
 * A walk takes one to two minutes, longer than a request should stay open, so starting one returns
 * an id at once and the page asks for its progress. Runs are kept in memory (the last 30, for a
 * day): they are working results for the team, and a restart clears them.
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

const KEEP = 30;
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_RUNNING = 3; // the walk-through itself shares the scanner's concurrency limit; this caps the queue
const runs = new Map(); // id -> run, newest last

function prune() {
  const cutoff = Date.now() - KEEP_MS;
  for (const [id, r] of runs) if (r.status !== 'running' && Date.parse(r.startedAt) < cutoff) runs.delete(id);
  while (runs.size > KEEP) {
    const oldest = [...runs.values()].find((r) => r.status !== 'running');
    if (!oldest) break;
    runs.delete(oldest.id);
  }
}

const summary = (r) => ({
  id: r.id, url: r.url, product: r.product || null, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt || null,
  startedBy: r.startedBy, counts: r.result?.counts || null, findings: r.result ? r.result.findings.length : null, error: r.error || null,
});

/** Tidy what someone typed into an address; the walk-through itself does the real safety checks. */
function cleanUrl(raw) {
  let v = String(raw ?? '').trim();
  if (!v) throw new PortalError('Enter the store\'s address.', { code: 'url_required', field: 'url', status: 400 });
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  return v.slice(0, 500);
}
function cleanProduct(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  let path = v;
  try { path = new URL(v, 'https://x.invalid').pathname; } catch { /* keep as typed */ }
  if (!/^\/[\w\-./%]*$/.test(path)) throw new PortalError('The product should be a page on the same store, like /products/some-product.', { code: 'bad_product', field: 'product', status: 400 });
  return path.slice(0, 300);
}

export const walk = express.Router();
walk.use(staffOnly);

walk.get('/', wrap(async (req, res) => {
  prune();
  res.json({ ok: true, version: WALK_VERSION, runs: [...runs.values()].reverse().map(summary) });
}));

walk.post('/', wrap(async (req, res) => {
  prune();
  const url = cleanUrl(req.body?.url);
  const product = cleanProduct(req.body?.product);
  const running = [...runs.values()].filter((r) => r.status === 'running').length;
  if (running >= MAX_RUNNING) {
    throw new PortalError(`${running} walk-throughs are already running. Try again in a couple of minutes.`, { code: 'busy', status: 429 });
  }
  const run = {
    id: crypto.randomUUID(), url, product, status: 'running', startedAt: new Date().toISOString(),
    startedBy: String(req.portal.name || req.portal.email || 'Accessrank team').slice(0, 120), result: null, error: null,
  };
  runs.set(run.id, run);
  log.info('walk-through started', { url, by: run.startedBy });
  // Runs in the background; the page asks for progress with GET /:id.
  runWalkthrough(url, { product })
    .then((result) => { run.result = result; run.status = 'done'; })
    .catch((err) => {
      run.status = 'failed';
      run.error = err.public ? err.message : 'The walk-through stopped with an error on our side.';
      if (!err.public) log.error('walk-through failed', { url, err: err.message });
    })
    .finally(() => { run.finishedAt = new Date().toISOString(); });
  res.status(202).json({ ok: true, run: summary(run) });
}));

walk.get('/:id', wrap(async (req, res) => {
  const run = runs.get(String(req.params.id));
  if (!run) throw new PortalError('That walk-through is no longer here. Runs are kept for a day.', { code: 'not_found', status: 404 });
  res.json({ ok: true, run: { ...summary(run), result: run.result } });
}));

walk.use((err, req, res, _next) => {
  const status = err.status ?? 500;
  const message = err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  const code = err.code ?? 'error';
  if (code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('walk api error', { err: err.message, code, path: req.path });
  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
});

/** For tests: forget every run. */
export function _clearRunsForTests() { runs.clear(); }

export default walk;
