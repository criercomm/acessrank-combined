import { nutritionWords } from '../lib/nutrition-light.js';
import express from 'express';
import config, { readiness } from '../lib/config.js';
import { log } from '../lib/logger.js';
import { getStore, QuotaError, isUuid } from '../lib/store.js';
import { consumeScanQuota, reserveReport, releaseReport, quotaStatus } from '../lib/quota.js';
import { runScan, runAltCheck, ScanError, AXE_VERSION } from '../lib/scanner.js';
import { fetchLighthouseAccessibility } from '../lib/pagespeed.js';
import { isStaff } from '../lib/staff.js';
import { BlockedTargetError, normalizeTargetUrl } from '../lib/ssrf.js';
import { hashIp, clientIp, cleanText, normalizeEmail, InvalidEmailError } from '../lib/identity.js';
import {
  scanSchema, reportSchema, leadSchema, parseOrThrow, honeypotTripped, submittedTooFast,
  verifyTurnstile, normalizeContact, marketingContext, ValidationError, isTruthy,
} from '../lib/validate.js';
import { generateReportPdf, buildReportContext } from '../lib/pdf.js';
import { sendReport, notifySales } from '../lib/email.js';

const router = express.Router();

const CONSENT_TEXT =
  'I agree to Accessrank contacting me about this report and accept the privacy policy.';
/** The line under the homepage checker's button; giving an email and checking is the agreement. */
const CHECKER_CONSENT_TEXT =
  'Free. By checking, you agree to our privacy policy and to hear from us about your results.';
/** The line under the food page's opening form. It is a notice, not an agreement, so no consent time is saved with it. */
const CHECKER_NOTICE_SHORT = "Check your site’s accessibility, SEO and agentic visibility scores.";

/** Wrap an async handler so a rejected promise reaches the error middleware. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------------------------- health --- */

/**
 * Actually talk to the database, not just check that an address is set. Fly calls
 * /api/health every 30s, so this query also keeps a free-tier Supabase project from
 * being paused for inactivity (which silently broke the checker in Dec 2026).
 * Returns true, false (unreachable) or null (in-memory store, nothing to reach).
 */
async function databaseReachable() {
  try {
    const store = await getStore();
    if (store.kind !== 'postgres') return null;
    await Promise.race([
      store.query('SELECT 1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 3s')), 3000)),
    ]);
    return true;
  } catch (err) {
    log.error('health: database unreachable', { code: err.code, message: String(err.message).slice(0, 200) });
    return false;
  }
}

router.get('/health', wrap(async (req, res) => {
  const status = readiness();
  const dbReachable = await databaseReachable();
  // Status code stays tied to configuration so a database outage does not take the
  // marketing pages offline; the body says plainly whether the database answered.
  res.status(status.leadFunnel || !config.isProd ? 200 : 503).json({
    ok: dbReachable !== false,
    env: config.env,
    axe: AXE_VERSION,
    ...status,
    databaseReachable: dbReachable,
    // Never leak which variables are missing to the public internet.
    missing: config.isProd ? undefined : status.missing,
  });
}));

/* --------------------------------------------------------------- scan --- */

/**
 * POST /api/scan  { url, turnstileToken? }
 *
 * Runs the real audit and returns the result plus a scanId. The scanId is what
 * the lead-capture step exchanges for a PDF, so the visitor never re-submits a
 * URL and we never re-scan for the report.
 */
router.post('/scan', wrap(async (req, res) => {
  const input = parseOrThrow(scanSchema, req.body);
  const store = await getStore();
  const ip = clientIp(req);
  const ipHash = hashIp(ip);

  await verifyTurnstile(input.turnstileToken, ip);

  // Reject obviously bad input before spending a quota unit or a browser.
  let target;
  try {
    target = normalizeTargetUrl(input.url);
  } catch (err) {
    if (err instanceof BlockedTargetError) throw err;
    throw new ValidationError("That doesn't look like a valid web address.", { field: 'url' });
  }

  // The homepage checker: the work email is the lead. Recorded before the scan, so a scan that fails
  // still leaves us a contact, and a bad address is refused before a browser is spent on it.
  const checkerLead = input.from === 'checker' ? await captureCheckerLead(store, req, input, target, ipHash) : null;

  // Serving a cached result costs nothing, so it must not consume the quota.
  const cached = await store.findCachedScan(target.origin, config.scanner.cacheTtlHours);
  if (cached?.result) {
    log.info('scan served from cache', { origin: target.origin });
    // A cached result from before Lighthouse existed, or from the signup form (which skips it),
    // has no Lighthouse score: fetch it now so the checker never shows a cached scan without one.
    let cachedResult = typeof cached.result === 'string' ? JSON.parse(cached.result) : cached.result;
    if (input.lighthouse !== false && !cachedResult.lighthouse) {
      const lighthouse = await fetchLighthouseAccessibility(cachedResult.finalUrl ?? target.href);
      if (lighthouse) cachedResult = { ...cachedResult, lighthouse };
    }
    const row = await store.insertScan({
      requestedUrl: input.url,
      finalUrl: cached.final_url,
      origin: cached.origin,
      status: 'ok',
      scoreOverall: cached.score_overall,
      scoreA11y: cached.score_a11y,
      scoreSeo: cached.score_seo,
      violationsTotal: cached.violations_total,
      violationsCritical: cached.violations_critical,
      violationsSerious: cached.violations_serious,
      violationsModerate: cached.violations_moderate,
      violationsMinor: cached.violations_minor,
      pagesScanned: cached.pages_scanned,
      result: cachedResult,
      engineVersion: cached.engine_version,
      axeVersion: cached.axe_version,
      durationMs: 0,
      ipHash,
      userAgent: (req.get('user-agent') || '').slice(0, 400),
      servedFromCache: true,
      cachedFrom: cached.id,
    });
    res.json({ ok: true, scanId: row.id, cached: true, ...publicScan(cachedResult) });
    if (checkerLead) notifySales({ lead: checkerLead, result: cachedResult, kind: 'checker' });
    return;
  }

  // Staff browsers (server/lib/staff.js) skip the daily scan cap; the burst limit still applies.
  if (!isStaff(req)) await consumeScanQuota(store, ipHash);

  const started = Date.now();
  // Google's Lighthouse run happens in parallel with ours, so it adds little to the wait.
  // It never rejects (null on any failure), so it cannot fail the scan.
  // The signup form asks for lighthouse:false: it only shows the plan placement, so it should not wait on Google.
  const lighthousePending = input.lighthouse === false ? Promise.resolve(null) : fetchLighthouseAccessibility(target.href);
  let result;
  try {
    result = await runScan(input.url);
  } catch (err) {
    // Record the failure so repeated attempts against a dead domain are visible,
    // and so the visitor's quota unit is not silently spent on our error.
    await store.insertScan({
      requestedUrl: input.url,
      origin: target.origin,
      status: err instanceof BlockedTargetError ? 'blocked' : 'failed',
      errorCode: err.code ?? 'unknown',
      errorDetail: String(err.message).slice(0, 500),
      durationMs: Date.now() - started,
      ipHash,
      userAgent: (req.get('user-agent') || '').slice(0, 400),
    }).catch(() => {});
    throw err;
  }
  result.lighthouse = await lighthousePending;
  result.durationMs = Date.now() - started;

  const row = await store.insertScan({
    requestedUrl: result.requestedUrl,
    finalUrl: result.finalUrl,
    origin: result.origin,
    status: 'ok',
    scoreOverall: result.scores.overall,
    scoreA11y: result.scores.accessibility,
    scoreSeo: result.scores.seo,
    violationsTotal: result.accessibility.violationsTotal,
    violationsCritical: result.accessibility.counts.critical,
    violationsSerious: result.accessibility.counts.serious,
    violationsModerate: result.accessibility.counts.moderate,
    violationsMinor: result.accessibility.counts.minor,
    pagesScanned: result.pagesScanned,
    result,
    engineVersion: result.engineVersion,
    axeVersion: result.axeVersion,
    durationMs: result.durationMs,
    ipHash,
    userAgent: (req.get('user-agent') || '').slice(0, 400),
  });

  res.json({ ok: true, scanId: row.id, cached: false, ...publicScan(result) });
  if (checkerLead) notifySales({ lead: checkerLead, result, kind: 'checker' });
}));

/**
 * POST /api/alt-check  { url, turnstileToken? }
 * The free image-description check. Nothing is stored and no email is asked for; it spends the same
 * daily quota as a scan because it opens the same browser.
 */
router.post('/alt-check', wrap(async (req, res) => {
  const input = parseOrThrow(scanSchema, req.body);
  const ip = clientIp(req);
  await verifyTurnstile(input.turnstileToken, ip);
  try {
    normalizeTargetUrl(input.url);
  } catch (err) {
    if (err instanceof BlockedTargetError) throw err;
    throw new ValidationError("That doesn't look like a valid web address.", { field: 'url' });
  }
  if (!isStaff(req)) await consumeScanQuota(await getStore(), hashIp(ip));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...(await runAltCheck(input.url)) });
}));

/** Record the checker's email as a lead (no name yet: the closing form asks for it). */
async function captureCheckerLead(store, req, input, target, ipHash) {
  let identity;
  try {
    identity = normalizeEmail(input.email ?? '');
  } catch (err) {
    if (err instanceof InvalidEmailError) {
      const message = err.code === 'email_required' ? 'Enter your work email to run the check.' : err.message;
      throw new ValidationError(message, { field: 'email', code: err.code });
    }
    throw err;
  }
  const context = marketingContext(req);
  const lead = await store.tx((client) => store.upsertLead(client, {
    name: '',
    email: identity.email,
    emailNormalized: identity.normalized,
    emailDomain: identity.domain,
    website: cleanText(input.url, 400),
    websiteOrigin: target.origin,
    source: 'checker',
    ipHash,
    userAgent: context.userAgent,
    referer: context.referer,
    utm: context.utm,
    consentAt: input.notice === 'short' ? null : new Date().toISOString(),
    consentText: input.notice === 'short' ? CHECKER_NOTICE_SHORT : CHECKER_CONSENT_TEXT,
    marketingOptIn: false,
  }));
  log.info('checker lead captured', { leadId: lead.id, origin: target.origin });
  return lead;
}

/**
 * Shape the scan for the browser: enough to be genuinely useful and to motivate
 * the report request, without shipping the full node-level payload.
 */
function publicScan(result) {
  return {
    url: result.finalUrl ?? result.requestedUrl,
    origin: result.origin,
    pagesScanned: result.pagesScanned,
    scores: result.scores,
    accessibility: {
      criteriaEvaluated: result.accessibility.criteriaEvaluated,
      criteriaMet: result.accessibility.criteriaMet,
      criteriaFailed: result.accessibility.criteriaFailed,
      criteriaReview: result.accessibility.criteriaReview,
      failedCriteria: result.accessibility.failedCriteria,
      violationsTotal: result.accessibility.violationsTotal,
      counts: result.accessibility.counts,
      issues: (result.accessibility.issues ?? []).map((issue) => ({
        id: issue.id,
        impact: issue.impact,
        help: issue.help,
        nodes: issue.nodes,
        criteria: issue.criteria,
        level: issue.level,
        helpUrl: issue.helpUrl,
        where: (issue.sample ?? []).slice(0, 2).map((s) => String(s.snippet ?? '').slice(0, 300)).filter(Boolean),
      })),
      totalIssues: (result.accessibility.issues ?? []).length,
    },
    seo: {
      score: result.seo.score,
      passed: result.seo.passed,
      total: result.seo.total,
      checks: result.seo.checks,
    },
    // Absent on results cached before agent readiness existed; the dialog hides the section then.
    agent: result.agent ?? null,
    // Suggestions for AI assistants and Google. Never part of a score; absent on older cached results.
    aiTips: (result.aiTips ?? []).map((t) => ({ id: t.id, title: t.title, detail: t.detail })),
    // Google Lighthouse accessibility score (PageSpeed Insights). Null when unavailable; the dialog hides the bar.
    lighthouse: result.lighthouse ? { accessibility: result.lighthouse.accessibility } : null,
    // Null unless a food product page was opened; the dialog hides the section then.
    nutrition: result.nutrition ? { ...result.nutrition, words: nutritionWords(result.nutrition) } : null,
    profile: result.profile ?? null,
    placement: result.placement ?? null,
    axeVersion: result.axeVersion,
  };
}

/* ------------------------------------------------------------- report --- */

/**
 * POST /api/report  { scanId, name, email, phone, consent, ... }
 *
 * The lead-capture step. Enforces both quotas, records the lead with the full
 * scan result, then generates the PDF and emails it.
 *
 * The PDF is never returned in the response. Delivering only by email is what
 * makes "one report per email address" self-enforcing — a throwaway address
 * yields no report — and it is the entire point of the capture.
 */
router.post('/report', wrap(async (req, res) => {
  const input = parseOrThrow(reportSchema, req.body);
  const store = await getStore();
  const ip = clientIp(req);
  const ipHash = hashIp(ip);

  // The honeypot gates: a filled hidden field means automation, and revealing
  // the trap would only teach the next attempt. Timing does NOT gate — see
  // submittedTooFast — because autofill would cost us real leads silently.
  if (honeypotTripped(input)) {
    log.warn('report request rejected by honeypot', { ipHash });
    return res.json({ ok: true, status: 'sent' });
  }
  if (submittedTooFast(input)) log.warn('report submitted suspiciously fast', { ipHash });

  await verifyTurnstile(input.turnstileToken, ip);

  const contact = normalizeContact(input, { requirePhone: false });

  if (!isUuid(input.scanId)) {
    throw new ValidationError('That scan has expired — run the check again.', { field: 'scanId', code: 'scan_missing' });
  }
  const scan = await store.getScan(input.scanId);
  if (!scan || scan.status !== 'ok' || !scan.result) {
    throw new ValidationError('That scan has expired — run the check again.', { field: 'scanId', code: 'scan_missing' });
  }

  const result = typeof scan.result === 'string' ? JSON.parse(scan.result) : scan.result;
  const context = marketingContext(req);

  const staff = isStaff(req);
  const { lead, report } = await reserveReport(store, {
    identity: contact.identity,
    ipHash,
    staff,
    scan,
    lead: {
      name: contact.name,
      email: contact.identity.email,
      emailNormalized: contact.identity.normalized,
      emailDomain: contact.identity.domain,
      phone: contact.phone,
      website: result.finalUrl ?? result.requestedUrl,
      websiteOrigin: result.origin,
      source: 'audit_report',
      ipHash,
      userAgent: context.userAgent,
      referer: context.referer,
      utm: context.utm,
      consentAt: new Date().toISOString(),
      consentText: CONSENT_TEXT,
      marketingOptIn: isTruthy(input.marketingOptIn),
    },
  });

  // Everything below is delivery. A failure here refunds the quota so the
  // visitor is not charged their single allowed report for our outage.
  try {
    const pdf = await generateReportPdf(
      buildReportContext({ scan, result, lead, reportId: report.id }),
    );
    const sent = await sendReport({ lead, result, pdf });
    await store.markReportSent(report.id, {
      provider: sent.provider, providerId: sent.id, pdfBytes: pdf.length,
    });
    log.info('report delivered', { reportId: report.id, origin: result.origin });
    notifySales({ lead, result, kind: 'audit_report' });
  } catch (err) {
    log.error('report delivery failed', { err: err.message, reportId: report.id });
    await releaseReport(store, { report, ipHash: staff ? null : ipHash, reason: err.message });
    const failure = new Error("We couldn't email your report just now. Please try again in a few minutes.");
    failure.public = true;
    failure.status = 502;
    failure.code = 'delivery_failed';
    throw failure;
  }

  res.json({
    ok: true,
    status: 'sent',
    // Echo the domain, not the address, so a shoulder-surfer learns nothing.
    deliveredTo: contact.identity.email.replace(/^(.).*(@.*)$/, '$1***$2'),
  });
}));

/* --------------------------------------------------------------- lead --- */

/** POST /api/lead — signup and contact-sales forms. No scan attached. */
router.post('/lead', wrap(async (req, res) => {
  const input = parseOrThrow(leadSchema, req.body);
  const store = await getStore();
  const ipHash = hashIp(clientIp(req));

  if (honeypotTripped(input)) {
    log.warn('lead request rejected by honeypot', { ipHash });
    return res.json({ ok: true, status: 'received' });
  }
  if (submittedTooFast(input)) log.warn('lead submitted suspiciously fast', { ipHash });

  await verifyTurnstile(input.turnstileToken, clientIp(req));

  const fullName = [input.firstName, input.lastName].filter(Boolean).join(' ');
  const contact = normalizeContact(
    { name: fullName, email: input.email, phone: input.phone },
    { requirePhone: false },
  );
  const context = marketingContext(req);

  let websiteOrigin = null;
  try {
    if (input.website) websiteOrigin = normalizeTargetUrl(input.website).origin;
  } catch { /* a mistyped store URL should not block a sales enquiry */ }

  const lead = await store.tx((client) => store.upsertLead(client, {
    name: contact.name,
    email: contact.identity.email,
    emailNormalized: contact.identity.normalized,
    emailDomain: contact.identity.domain,
    phone: contact.phone,
    company: cleanText(input.company, 160) || null,
    website: input.website ? cleanText(input.website, 400) : null,
    websiteOrigin,
    source: input.source,
    intent: input.intent ? cleanText(input.intent, 60) : null,
    plan: input.plan ?? null,
    platform: input.platform ? cleanText(input.platform, 60) : null,
    // The signup page's first-scan placement rides along in the message so sales sees it without opening the scan.
    message: [
      input.source === 'beta' && input.widget ? `Accessibility widget: ${cleanText(input.widget, 80)}` : '',
      input.source === 'beta' && input.demandLetter ? `Received a demand letter: ${cleanText(input.demandLetter, 10)}` : '',
      ...(input.source === 'beta' ? [
        ['Year founded', input.yearFounded], ['Site launched', input.siteLaunched],
        ['Direct-to-consumer share of sales (%)', input.dtcShare], ['Distribution footprint', input.footprint], ['States', input.footprintStates],
      ].filter(([, v]) => v).map(([label, v]) => `${label}: ${cleanText(v, 300)}`) : []),
      input.message ? cleanText(input.message, 4000) : '', input.placementNote ? `First-scan placement: ${cleanText(input.placementNote, 400)}` : '']
      .filter(Boolean).join('\n\n') || null,
    ipHash,
    userAgent: context.userAgent,
    referer: context.referer,
    utm: context.utm,
    consentAt: new Date().toISOString(),
    consentText: CONSENT_TEXT,
    marketingOptIn: isTruthy(input.marketingOptIn),
  }));

  log.info('lead captured', { source: input.source, leadId: lead.id });

  // A signup with a plan already chosen (e.g. /signup?plan=scale) skips the visitor-facing scan, so
  // nothing checked the store for an overlay. Scan it here, after answering the visitor, and put what
  // was found (overlay, score, store profile) in the sales email instead of on their screen.
  const scanInBackground = input.source === 'signup' && websiteOrigin && !input.placementNote;
  res.json({ ok: true, status: 'received' });

  if (!scanInBackground) {
    notifySales({ lead, kind: input.source });
    return;
  }
  const result = await backgroundStoreScan(store, input.website, websiteOrigin);
  notifySales({ lead, kind: input.source, result });
}));

/**
 * Best-effort scan for a signup that skipped the visitor-facing one. Reuses a recent cached
 * result for the origin when there is one. Never throws: a failed scan still sends the lead.
 */
async function backgroundStoreScan(store, website, origin) {
  try {
    const cached = await store.findCachedScan(origin, config.scanner.cacheTtlHours);
    if (cached?.result) return typeof cached.result === 'string' ? JSON.parse(cached.result) : cached.result;
    const result = await runScan(website);
    log.info('background signup scan done', { origin, overlays: result.profile?.overlays?.length ?? 0 });
    return result;
  } catch (err) {
    log.warn('background signup scan failed', { origin, err: err.message });
    return null;
  }
}

/* -------------------------------------------------------------- quota --- */

/** Lets the UI show remaining allowance before someone fills in a form. */
router.get('/quota', wrap(async (req, res) => {
  const store = await getStore();
  const status = await quotaStatus(store, hashIp(clientIp(req)));
  res.json({ ok: true, quota: status });
}));

/* -------------------------------------------------------------- admin --- */

function requireAdmin(req, res, next) {
  const token = config.security.adminToken;
  if (!token) return res.status(503).json({ ok: false, error: 'Admin API is not configured.' });

  const header = req.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  // Length-first comparison avoids the timing-unsafe path in timingSafeEqual.
  if (provided.length !== token.length) return res.status(401).json({ ok: false, error: 'Unauthorized' });

  let equal = 0;
  for (let i = 0; i < token.length; i += 1) equal |= provided.charCodeAt(i) ^ token.charCodeAt(i);
  if (equal !== 0) return res.status(401).json({ ok: false, error: 'Unauthorized' });

  return next();
}

/** GET /api/admin/leads?format=csv — everything the brief asked to be recorded. */
router.get('/admin/leads', requireAdmin, wrap(async (req, res) => {
  const store = await getStore();
  const limit = Math.min(Number(req.query.limit) || 500, 5000);
  const rows = await store.listLeads({ limit });

  if (req.query.format === 'csv') {
    const columns = [
      'created_at', 'client_name', 'email', 'phone', 'company', 'website', 'source',
      'score_overall', 'score_accessibility', 'score_seo',
      'violations_total', 'violations_critical', 'violations_serious', 'pages_scanned',
      'marketing_opt_in', 'consent_at', 'report_status', 'report_delivered_at',
    ];
    const escape = (v) => {
      if (v == null) return '';
      const s = String(v);
      // Neutralise spreadsheet formula injection in a file an operator will open.
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const csv = [columns.join(','), ...rows.map((r) => columns.map((c) => escape(r[c])).join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="accessrank-leads-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(csv);
  }

  res.json({ ok: true, count: rows.length, leads: rows });
}));

/* ------------------------------------------------------------- errors --- */

router.use((err, req, res, _next) => {
  const status = err.status ?? (err instanceof QuotaError ? 429 : err instanceof ScanError ? 400 : 500);
  const isPublic = err.public === true;

  if (status >= 500) {
    log.error('api error', { err: err.message, code: err.code, path: req.path, stack: err.stack?.split('\n')[1] });
  } else {
    log.info('api rejected', { code: err.code, path: req.path, status });
  }

  res.status(status).json({
    ok: false,
    code: err.code ?? 'error',
    field: err.field ?? undefined,
    // A non-public error message may contain internals; never echo it.
    error: isPublic ? err.message : 'Something went wrong on our side. Please try again.',
    ...(err.details?.retryAt ? { retryAt: err.details.retryAt } : {}),
  });
});

export default router;
