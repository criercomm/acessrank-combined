import config from './config.js';
import { PortalError } from './portal.js';
import { crmRepo } from './crm-repo.js';

/**
 * Prospecting: the rules behind /portal/prospects.
 *
 * Ported from the Maybe portal's Prospecting mode (prospect list, pitch library, sending pace,
 * follow-ups a person approves, replies, opt-outs) and extended with the CRM parts: stages, owners,
 * notes and calls, last contact, next step. Email itself is in crm-graph.js; Claude is in crm-ai.js.
 *
 * Three rules hold everywhere:
 *   - Nothing is emailed without a person pressing Send or Approve on that exact email.
 *   - Only the person who connected a mailbox can send from it. Everyone can read and draft.
 *   - An address that asked us to stop is never emailed again, however it comes back.
 */

export const STAGES = [
  ['new', 'New'], ['hot', 'Hot list'], ['pitched', 'Pitched'], ['talking', 'In conversation'], ['call', 'Call booked'],
  ['client', 'Beta client'], ['no_response', 'No response'], ['not_now', 'Not now'],
];
const STAGE = Object.fromEntries(STAGES);
export const NOTE_KINDS = { note: 'Note', call: 'Call', meeting: 'Meeting', linkedin: 'LinkedIn message' };
export const PRIORITIES = ['A', 'B', 'C'];
export const TAGS = [
  ['{{first_name}}', 'First name, or “there” when there isn’t one'], ['{{company}}', 'Company'], ['{{website}}', 'Website, without https://'],
  ['{{widget}}', 'Their accessibility widget'], ['{{platform}}', 'Store platform'], ['{{intro}}', 'The custom intro. Left out when there isn’t one'],
  ['{{my_name}}', 'Sender’s full name'], ['{{my_first_name}}', 'Sender’s first name'], ['{{my_role}}', 'Sender’s role at Accessrank'],
];

const OPEN = ['draft', 'queued', 'failed'];
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'aol.com', 'me.com', 'proton.me', 'protonmail.com']);
const DAY = 86_400_000;

const bad = (message, code = 'invalid', field, status = 400) => new PortalError(message, { code, field, status });
const gone = (what) => bad(`That ${what} no longer exists.`, 'not_found', undefined, 404);
const line = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const block = (v, max = 12_000) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const who = (session) => session.name || session.email;

/* ============================================================== people === */

/** The two people whose mailboxes the toggle switches between. */
export const people = () => config.prospecting.people;
const person = (email) => people().find((p) => p.email === email) ?? null;
function cleanMailbox(raw, { optional = false } = {}) {
  const email = line(raw).toLowerCase();
  if (!email && optional) return '';
  if (!person(email)) throw bad('Choose whose mailbox this is.', 'bad_mailbox', 'mailbox');
  return email;
}

/* ============================================================ settings === */

const DEFAULTS = { address: '', daily: 20, weekly: 70, followUpDays: 4, maxTries: 3 };
export async function getSettings(store) {
  const saved = (await crmRepo(store).getKey('settings', 'sending'))?.value ?? {};
  return { ...DEFAULTS, address: config.email?.mailingAddress || '', ...saved };
}
export async function saveSettings(store, session, input) {
  const num = (v, min, max, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const now = await getSettings(store);
  const value = {
    address: input.address === undefined ? now.address : line(input.address, 300),
    daily: num(input.daily ?? now.daily, 1, 100, 20), weekly: num(input.weekly ?? now.weekly, 1, 400, 70),
    followUpDays: num(input.followUpDays ?? now.followUpDays, 1, 30, 4), maxTries: num(input.maxTries ?? now.maxTries, 1, 6, 3),
  };
  await crmRepo(store).putKey('settings', 'sending', { value, updated_by: who(session) });
  return value;
}
export function footerText(settings) {
  const from = ['Accessrank, Inc.', settings.address].filter(Boolean).join(', ').replace(/[.\s]*$/, '.').replace('Inc..', 'Inc.');
  return `${from} If you would rather not hear from us, reply with the word stop and we won’t write again.`;
}

/* ========================================================== signatures === */

const SIG_FIELDS = { name: 120, title: 160, phone: 60, email: 254, website: 200, line: 200, logo: 10 };
function defaultSignature(mailbox) {
  const p = person(mailbox);
  return { name: p?.name ?? '', title: p?.title ? `${p.title}, Accessrank, Inc.` : 'Accessrank, Inc.', phone: p?.phone ?? '', email: mailbox, website: 'https://accessrank.ai', line: '', logo: 'yes' };
}
export async function getSignature(store, mailbox) {
  const row = await crmRepo(store).getKey('signatures', mailbox);
  return { mailbox, saved: Boolean(row), updatedBy: row?.updated_by ?? '', ...defaultSignature(mailbox), ...(row?.fields ?? {}) };
}
export async function saveSignature(store, session, rawMailbox, input) {
  const mailbox = cleanMailbox(rawMailbox);
  const fields = {};
  for (const [k, max] of Object.entries(SIG_FIELDS)) fields[k] = line(input?.[k], max);
  if (!fields.name) throw bad('A signature needs a name.', 'name_required', 'name');
  if (fields.website && !safeUrl(fields.website)) throw bad('Enter the website as https://example.com.', 'bad_url', 'website');
  fields.logo = fields.logo === 'no' ? 'no' : 'yes';
  await crmRepo(store).putKey('signatures', mailbox, { fields, updated_by: who(session) });
  return getSignature(store, mailbox);
}

/* ======================================================= email as HTML === */

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function safeUrl(raw) {
  const v = String(raw ?? '').trim();
  const full = /^https?:\/\//i.test(v) ? v : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(v) ? `https://${v}` : '';
  try { const u = new URL(full); return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : ''; } catch { return ''; }
}
const bareSite = (v) => String(v ?? '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
const LINK = 'color:#5064B4;text-decoration:underline;';

/** **bold**, [text](address) and plain https addresses. Everything else is text. */
function inline(text) {
  const out = []; const re = /\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let at = 0; let m;
  while ((m = re.exec(text))) {
    out.push(esc(text.slice(at, m.index)));
    if (m[1]) out.push(`<strong>${esc(m[1])}</strong>`);
    else { const url = safeUrl(m[3] ?? m[4]); const label = m[2] ?? m[4]; out.push(url ? `<a href="${esc(url)}" style="${LINK}">${esc(label)}</a>` : esc(m[0])); }
    at = m.index + m[0].length;
  }
  out.push(esc(text.slice(at)));
  return out.join('');
}
export function bodyHtml(body) {
  return block(body).split(/\n\s*\n/).filter((p) => p.trim()).map((para) => {
    const parts = []; let list = [];
    const flush = () => { if (list.length) parts.push(`<ul style="margin:0 0 14px;padding-left:22px;">${list.map((i) => `<li style="margin:0 0 4px;">${inline(i)}</li>`).join('')}</ul>`); list = []; };
    let text = [];
    const flushText = () => { if (text.length) parts.push(`<p style="margin:0 0 14px;">${text.map(inline).join('<br>')}</p>`); text = []; };
    for (const l of para.split('\n')) { const item = /^\s*[-*•]\s+(.*)$/.exec(l); if (item) { flushText(); list.push(item[1]); } else { flush(); text.push(l.trim()); } }
    flushText(); flush();
    return parts.join('');
  }).join('');
}
/** The same message as plain text, for Outlook's compose link and the text copy. */
export const bodyText = (body) => block(body).replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, t, u) => (bareSite(u) === bareSite(t) ? t : `${t} (${u})`));

export function signatureHtml(sig) {
  const tel = String(sig.phone || '').replace(/[^\d+]/g, '');
  const contact = [
    sig.phone && `<a href="tel:${esc(tel)}" style="color:#5064B4;text-decoration:none;">${esc(sig.phone)}</a>`,
    sig.email && `<a href="mailto:${esc(sig.email)}" style="color:#5064B4;text-decoration:none;">${esc(sig.email)}</a>`,
    safeUrl(sig.website) && `<a href="${esc(safeUrl(sig.website))}" style="color:#5064B4;text-decoration:none;">${esc(bareSite(sig.website))}</a>`,
  ].filter(Boolean).join(' &nbsp;|&nbsp; ');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#3A3A47;margin-top:20px;">
<div style="font-size:15px;font-weight:bold;color:#14142A;">${esc(sig.name)}</div>
${sig.title ? `<div>${esc(sig.title)}</div>` : ''}${contact ? `<div style="padding-top:2px;">${contact}</div>` : ''}${sig.line ? `<div style="padding-top:2px;color:#64647A;">${esc(sig.line)}</div>` : ''}
${sig.logo === 'no' ? '' : `<div style="padding-top:10px;"><a href="https://accessrank.ai"><img src="${esc(config.siteUrl)}/assets/img/accessrank-logo-tagline-for-mail.png" alt="Accessrank, Access &amp; Discovery Solutions" width="190" style="display:block;border:0;width:190px;height:auto;"></a></div>`}</div>`;
}
const signatureText = (sig) => [sig.name, sig.title, [sig.phone, sig.email, bareSite(sig.website)].filter(Boolean).join(' | '), sig.line].filter(Boolean).join('\n');

/** The whole email, as the prospect gets it. A reply in a live conversation leaves the opt-out footer off. */
export async function renderEmail(store, email) {
  const [sig, settings] = await Promise.all([getSignature(store, email.mailbox), getSettings(store)]);
  const footer = email.kind === 'reply' ? '' : footerText(settings);
  return {
    subject: email.subject,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1D1D1F;">${bodyHtml(email.body)}</div>${signatureHtml(sig)}${footer ? `<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.45;color:#6E6E80;margin-top:18px;">${esc(footer)}</div>` : ''}`,
    text: `${bodyText(email.body)}\n\n${signatureText(sig)}${footer ? `\n\n${footer}` : ''}`,
  };
}
export const emailPage = (html, title = 'Email preview') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body style="margin:0;padding:20px 22px;background:#fff;">${html}</body></html>`;

/* =========================================================== merge tags === */

export function fill(text, prospect, mailbox, intro = '') {
  const me = person(mailbox) ?? { name: '', first: '', title: '' };
  const map = {
    first_name: line(prospect.contact_name).split(' ')[0] || 'there', company: prospect.company, website: bareSite(prospect.website),
    widget: prospect.widget && !/^none/i.test(prospect.widget) ? prospect.widget : '', platform: prospect.platform,
    my_name: me.name, my_first_name: me.first, my_role: me.title ? me.title.replace(/^Co-Founder.*/i, 'co-founder') : '',
  };
  return String(text ?? '')
    .replace(/\{\{\s*intro\s*\}\}\n*/g, intro ? `${intro.trim().replace(/\$/g, '$$$$')}\n\n` : '')
    // A tag we have nothing for stays visible, so the email can't go out with a hole in it.
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in map && map[k] ? map[k] : m))
    .replace(/\n{3,}/g, '\n\n').trim();
}
/** Anything a person still has to fill in: {{tags}} and [BRACKETS] that aren't links. */
export function gaps(email) {
  const found = `${email.subject}\n${email.body}`.match(/\{\{[^}\n]*\}\}|\[[^\]\n]+\](?!\()/g) ?? [];
  return [...new Set(found)];
}

/* ======================================================= shapes for the page === */

const day = (d) => {
  if (!d) return null; if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const prospectOut = (p) => ({
  id: p.id, company: p.company, website: p.website, domain: p.domain, contactName: p.contact_name, contactTitle: p.contact_title, email: p.email, phone: p.phone,
  category: p.category, platform: p.platform, widget: p.widget, location: p.location, priority: p.priority, stage: p.stage, owner: p.owner, source: p.source,
  background: p.background, nextStep: p.next_step, nextStepOn: day(p.next_step_on), lastContactAt: iso(p.last_contact_at), lastContactBy: p.last_contact_by,
  lastContactHow: p.last_contact_how, tries: p.tries, followUpAt: iso(p.follow_up_at), doNotContact: p.do_not_contact, sample: p.sample, addedBy: p.added_by, createdAt: iso(p.created_at),
});
const pitchOut = (p) => ({ id: p.id, name: p.name, kind: p.kind, useFor: p.use_for, owner: p.owner, subject: p.subject, body: p.body, updatedAt: iso(p.updated_at), updatedBy: p.updated_by || p.created_by });
export const emailOut = (e) => ({
  id: e.id, prospectId: e.prospect_id, mailbox: e.mailbox, direction: e.direction, kind: e.kind, status: e.status, tryNumber: e.try_number, pitchId: e.pitch_id, replyToId: e.reply_to_id,
  fromEmail: e.from_email, fromName: e.from_name, toEmail: e.to_email, subject: e.subject, body: e.body, error: e.error, writtenBy: e.written_by, approvedBy: e.approved_by, via: e.via,
  sentAt: iso(e.sent_at), readAt: iso(e.read_at), createdAt: iso(e.created_at), updatedAt: iso(e.updated_at), webLink: e.web_link, gaps: OPEN.includes(e.status) ? gaps(e) : [],
});
const eventOut = (e) => ({ id: e.id, kind: e.kind, label: NOTE_KINDS[e.kind] ?? null, detail: e.detail, actor: e.actor, at: iso(e.happened_at), edited: Boolean(e.updated_at) });

/** May this person send from this mailbox? Only whoever signed it in to Microsoft. */
export const ownsMailbox = (box, session) => Boolean(box?.connected_by && box.connected_by === session.email);
export async function mailboxes(store, session) {
  const rows = await crmRepo(store).listKeys('mailboxes');
  return people().map((p) => {
    const b = rows.find((r) => r.mailbox === p.email);
    return { mailbox: p.email, name: p.name, first: p.first, connected: Boolean(b?.connected_by), mine: ownsMailbox(b, session), connectedBy: b?.connected_by ?? '', connectedAt: iso(b?.connected_at), syncedAt: iso(b?.synced_at), error: b?.error ?? '' };
  });
}

/** The Sent tab lists this many, newest first. Older ones stay on each prospect's record. */
export const SENT_SHOWN = 300;

/** Everything the page needs, in one round trip. Both people's work is always in it; the toggle filters on the page. */
export async function overview(store, session) {
  const repo = crmRepo(store);
  await seedPitches(store);
  const [prospects, pitches, emails, settings, boxes, signatures] = await Promise.all([
    repo.list('prospects'), repo.list('pitches'), repo.list('emails'), getSettings(store), mailboxes(store, session), Promise.all(people().map((p) => getSignature(store, p.email))),
  ]);
  const uses = {}; for (const e of emails) if (e.pitch_id && e.status === 'sent') uses[e.pitch_id] = (uses[e.pitch_id] ?? 0) + 1;
  const mine = people().find((p) => p.email === session.email || (session.name && line(session.name).toLowerCase() === p.name.toLowerCase())) ?? boxes.find((b) => b.mine);
  return {
    me: { email: session.email, name: session.name, mailbox: mine?.email ?? mine?.mailbox ?? '' },
    people: people(), stages: STAGES, noteKinds: NOTE_KINDS, tags: TAGS, settings: { ...settings, footer: footerText(settings), window: WINDOW_LABEL },
    prospects: prospects.map(prospectOut), pitches: pitches.map((p) => ({ ...pitchOut(p), used: uses[p.id] ?? 0 })),
    outbox: emails.filter((e) => e.direction === 'out' && [...OPEN, 'sending'].includes(e.status)).map(emailOut),
    sent: emails.filter((e) => e.direction === 'out' && e.status === 'sent').sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at)).slice(0, SENT_SHOWN).map(emailOut),
    replies: emails.filter((e) => e.direction === 'in').map(emailOut).reverse(),
    mailboxes: boxes, signatures, pace: Object.fromEntries(people().map((p) => [p.email, pace(emails, p.email, settings)])),
  };
}

export async function prospectDetail(store, id) {
  const repo = crmRepo(store);
  const p = await repo.get('prospects', id); if (!p) throw gone('prospect');
  const [events, emails, sameCompany, scan] = await Promise.all([
    repo.list('events', { prospect_id: id }), repo.list('emails', { prospect_id: id }),
    p.domain && !FREE_MAIL.has(p.domain) ? repo.list('prospects', { domain: p.domain }) : [],
    p.website && !p.sample ? repo.latestScan(origins(p.website)).catch(() => null) : null,
  ]);
  return {
    prospect: prospectOut(p), events: events.map(eventOut).sort((a, b) => b.at.localeCompare(a.at)), emails: emails.map(emailOut),
    others: sameCompany.filter((o) => o.id !== id).map((o) => ({ id: o.id, contactName: o.contact_name, contactTitle: o.contact_title, email: o.email, owner: o.owner, stage: o.stage, lastContactAt: iso(o.last_contact_at), lastContactBy: o.last_contact_by, doNotContact: o.do_not_contact })),
    scan: scan ? { at: iso(scan.created_at), score: scan.score_a11y ?? scan.score_overall, issues: scan.violations_total } : null,
  };
}
function origins(website) {
  try { const u = new URL(safeUrl(website)); const bare = u.hostname.replace(/^www\./, ''); return [`https://${bare}`, `https://www.${bare}`, `http://${bare}`, `http://www.${bare}`]; } catch { return []; }
}

/* ============================================================ prospects === */

const domainOf = (website, email) => { const u = safeUrl(website); if (u) return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); return String(email ?? '').split('@')[1]?.toLowerCase() ?? ''; };
function cleanProspect(input, base = {}) {
  const out = {}; const has = (k) => input[k] !== undefined;
  const map = { company: 'company', contactName: 'contact_name', contactTitle: 'contact_title', phone: 'phone', category: 'category', platform: 'platform', widget: 'widget', location: 'location', source: 'source', nextStep: 'next_step' };
  for (const [k, col] of Object.entries(map)) if (has(k)) out[col] = line(input[k], 300);
  if (has('background')) out.background = block(input.background, 4000);
  if (has('website')) { const raw = line(input.website, 300); out.website = raw ? safeUrl(raw).replace(/\/$/, '') : ''; if (raw && !out.website) throw bad('Enter the website as example.com or https://example.com.', 'bad_url', 'website'); }
  if (has('email')) { out.email = line(input.email, 254).toLowerCase(); if (out.email && !EMAIL_RE.test(out.email)) throw bad('That doesn’t look like an email address.', 'bad_email', 'email'); }
  if (has('priority')) out.priority = PRIORITIES.includes(input.priority) ? input.priority : 'B';
  if (has('owner')) out.owner = cleanMailbox(input.owner, { optional: true });
  if (has('stage')) { if (!STAGE[input.stage]) throw bad('Choose a stage.', 'bad_stage', 'stage'); out.stage = input.stage; }
  if (has('nextStepOn')) { const d = line(input.nextStepOn, 10); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw bad('Choose a date.', 'bad_date', 'nextStepOn'); out.next_step_on = d || null; }
  if (out.website !== undefined || out.email !== undefined) out.domain = domainOf(out.website ?? base.website, out.email ?? base.email);
  return out;
}
const logEvent = (repo, prospectId, session, kind, detail, at) => repo.insert('events', { prospect_id: prospectId, kind, detail, actor: session ? who(session) : 'Portal', actor_email: session?.email ?? '', ...(at ? { happened_at: at } : {}) });

export async function addProspect(store, session, input) {
  const repo = crmRepo(store);
  const f = cleanProspect(input);
  if (!f.company && !f.contact_name) throw bad('Enter the company.', 'company_required', 'company');
  if (f.email && (await repo.list('prospects', { email: f.email })).length) throw bad('Someone with that email address is already on the list.', 'duplicate', 'email', 409);
  if (f.email && await repo.getKey('suppressed', f.email)) { f.do_not_contact = true; }
  const p = await repo.insert('prospects', { ...f, added_by: who(session) });
  await logEvent(repo, p.id, session, 'added', f.source ? `Source: ${f.source}` : '');
  return prospectOut(p);
}
export async function updateProspect(store, session, id, input) {
  const repo = crmRepo(store);
  const p = await repo.get('prospects', id); if (!p) throw gone('prospect');
  const f = cleanProspect(input, p);
  if (f.email && f.email !== p.email) {
    if ((await repo.list('prospects', { email: f.email })).some((o) => o.id !== id)) throw bad('Someone with that email address is already on the list.', 'duplicate', 'email', 409);
    if (await repo.getKey('suppressed', f.email)) f.do_not_contact = true;
    // A sample row becomes a real prospect once it has a real address.
    if (p.sample && !f.email.endsWith('.example')) f.sample = false;
    for (const e of await repo.list('emails', { prospect_id: id, status: ['draft', 'failed'] })) await repo.update('emails', e.id, { to_email: f.email });
    for (const e of await repo.list('emails', { prospect_id: id, status: 'queued' })) await repo.update('emails', e.id, { to_email: f.email, status: 'draft', approved_by: '' });
  }
  if (['not_now', 'client', 'talking', 'call'].includes(f.stage)) f.follow_up_at = null;
  const next = await repo.update('prospects', id, f);
  if (f.stage && f.stage !== p.stage) await logEvent(repo, id, session, 'stage', `${STAGE[p.stage] ?? p.stage} → ${STAGE[f.stage]}`);
  if (f.owner !== undefined && f.owner !== p.owner) await logEvent(repo, id, session, 'owner', f.owner ? `Assigned to ${person(f.owner).name}` : 'Unassigned');
  if ((f.next_step !== undefined && f.next_step !== p.next_step) || (f.next_step_on !== undefined && f.next_step_on !== day(p.next_step_on))) {
    const by = day(next.next_step_on); const text = [next.next_step, by && new Date(`${by}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })].filter(Boolean).join(', by ');
    await logEvent(repo, id, session, 'next', text ? `Next step: ${text}` : 'Next step done');
  }
  return prospectOut(next);
}
export async function deleteProspects(store, ids) {
  let n = 0; for (const id of ids.slice(0, 2000)) n += await crmRepo(store).remove('prospects', id); return n;
}
export async function bulkProspects(store, session, ids, change) {
  const list = [...new Set(ids)].slice(0, 500);
  if (!list.length) throw bad('Tick at least one prospect.', 'none_selected');
  for (const id of list) await updateProspect(store, session, id, change);
  return list.length;
}

/** Never email this address again, on any list, by either person. */
export async function setDoNotContact(store, session, id, on, reason = '') {
  const repo = crmRepo(store);
  const p = await repo.get('prospects', id); if (!p) throw gone('prospect');
  if (on) {
    if (p.email) await repo.putKey('suppressed', p.email, { reason: line(reason) || 'Marked by the team' });
    const same = p.email ? await repo.list('prospects', { email: p.email }) : [p];
    for (const o of same) {
      await repo.update('prospects', o.id, { do_not_contact: true, follow_up_at: null });
      for (const e of await repo.list('emails', { prospect_id: o.id, status: ['draft', 'queued', 'failed'] })) await repo.remove('emails', e.id);
      await logEvent(repo, o.id, session, 'stop', reason || 'Marked do not contact');
    }
  } else {
    if (p.email) await repo.removeKey('suppressed', p.email);
    await repo.update('prospects', id, { do_not_contact: false });
    await logEvent(repo, id, session, 'stop', 'Do not contact removed');
  }
  return prospectOut(await repo.get('prospects', id));
}

/* ================================================================ notes === */

export async function addNote(store, session, id, { kind, detail, on }) {
  const repo = crmRepo(store);
  const p = await repo.get('prospects', id); if (!p) throw gone('prospect');
  if (!NOTE_KINDS[kind]) throw bad('Choose what to record.', 'bad_kind', 'kind');
  const text = block(detail, 6000); if (!text) throw bad('Write the note first.', 'note_required', 'detail');
  const at = on && /^\d{4}-\d{2}-\d{2}$/.test(on) && on !== pacificDay(new Date()) ? new Date(`${on}T20:00:00Z`) : new Date();
  if (at > new Date()) throw bad('That date is in the future. Use Next step for something still to do.', 'future', 'on');
  await logEvent(repo, id, session, kind, text, at);
  // A call, meeting or LinkedIn message counts as contact; a note to ourselves doesn't.
  if (kind !== 'note' && (!p.last_contact_at || at > new Date(p.last_contact_at))) await repo.update('prospects', id, { last_contact_at: at, last_contact_by: who(session), last_contact_how: NOTE_KINDS[kind] });
}
export async function editNote(store, eventId, detail) {
  const repo = crmRepo(store); const e = await repo.get('events', eventId);
  if (!e || !NOTE_KINDS[e.kind]) throw gone('note');
  const text = block(detail, 6000); if (!text) throw bad('Write the note first.', 'note_required', 'detail');
  await repo.update('events', eventId, { detail: text, updated_at: new Date() });
}
export async function deleteNote(store, eventId) {
  const repo = crmRepo(store); const e = await repo.get('events', eventId);
  if (!e || !NOTE_KINDS[e.kind]) throw gone('note'); await repo.remove('events', eventId);
}
const pacificDay = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

/* ================================================================== csv === */

export function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  const src = String(text).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; }
    else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
const HEADERS = {
  company: ['company', 'companyname', 'brand', 'store', 'business', 'organization', 'account'], website: ['website', 'url', 'site', 'domain', 'storeurl', 'web', 'websiteurl'],
  contactName: ['contactname', 'contact', 'name', 'fullname', 'person', 'decisionmaker'], first: ['firstname', 'first'], last: ['lastname', 'last', 'surname'],
  contactTitle: ['title', 'jobtitle', 'role', 'position', 'contacttitle'], email: ['email', 'emailaddress', 'contactemail', 'workemail'], phone: ['phone', 'phonenumber', 'telephone', 'mobile'],
  category: ['category', 'industry', 'sells', 'products', 'vertical'], platform: ['platform', 'cms', 'ecommerceplatform'], widget: ['accessibilitywidget', 'widget', 'overlay', 'accessibilityoverlay', 'overlayvendor'],
  location: ['location', 'city', 'citystate', 'hq'], priority: ['priority', 'tier'], owner: ['owner', 'assignedto', 'rep'], source: ['source', 'leadsource'], background: ['background', 'notes', 'note', 'comments', 'description'],
};
export async function importCsv(store, session, { text, owner = '', filename = '', sample = false }) {
  const repo = crmRepo(store);
  const rows = parseCsv(text);
  const head = (rows.shift() ?? []).map((h) => h.toLowerCase().replace(/[^a-z]/g, ''));
  const col = Object.fromEntries(Object.entries(HEADERS).map(([k, names]) => [k, head.findIndex((h) => names.includes(h))]).filter(([, i]) => i >= 0));
  if (col.company === undefined && col.email === undefined && col.website === undefined) throw bad('No prospects found. The first row needs column names such as Company, Website, Contact name and Email.', 'bad_csv');
  if (!rows.length) throw bad('That file has column names but no rows under them.', 'empty_csv');
  if (rows.length > 2000) throw bad('That file has more than 2,000 rows. Split it and import the parts.', 'too_many');
  const existing = await repo.list('prospects');
  const key = (p) => (p.email ? `e:${p.email}` : `c:${p.company.toLowerCase()}|${p.contact_name.toLowerCase()}`);
  const seen = new Set(existing.map(key));
  const stopped = new Set((await repo.listKeys('suppressed')).map((s) => s.email));
  const result = { added: 0, duplicates: 0, skipped: [], stopped: 0, noEmail: 0 };
  for (const [i, r] of rows.entries()) {
    const g = (k) => (col[k] === undefined ? '' : (r[col[k]] ?? '').trim());
    const input = { company: g('company'), website: g('website'), contactName: g('contactName') || [g('first'), g('last')].filter(Boolean).join(' '), contactTitle: g('contactTitle'), email: g('email'), phone: g('phone'), category: g('category'), platform: g('platform'), widget: g('widget'), location: g('location'), priority: g('priority').toUpperCase().slice(0, 1) || 'B', source: g('source') || filename.replace(/\.csv$/i, ''), background: g('background') };
    const rowOwner = g('owner').toLowerCase(); const match = people().find((p) => rowOwner && (p.email === rowOwner || p.first.toLowerCase() === rowOwner.split(' ')[0]));
    let f; try { f = cleanProspect({ ...input, owner: match ? match.email : sample ? '' : owner }); } catch (err) { result.skipped.push(`Row ${i + 2}: ${err.message}`); continue; }
    if (!f.company && !f.contact_name && !f.email) { result.skipped.push(`Row ${i + 2}: no company, name or email.`); continue; }
    if (!f.company) f.company = f.domain || f.contact_name || f.email;
    if (seen.has(key(f))) { result.duplicates++; continue; }
    seen.add(key(f));
    if (f.email && stopped.has(f.email)) { f.do_not_contact = true; result.stopped++; }
    if (!f.email) result.noEmail++;
    const p = await repo.insert('prospects', { ...f, sample: sample || f.email.endsWith('.example') || f.domain.endsWith('.example'), added_by: who(session) });
    await logEvent(repo, p.id, session, 'added', sample ? 'From the sample file' : `Imported from ${filename || 'a CSV file'}`);
    result.added++;
  }
  return result;
}
export async function removeSamples(store) {
  const rows = await crmRepo(store).list('prospects', { sample: true });
  return deleteProspects(store, rows.map((r) => r.id));
}
export async function exportCsv(store) {
  // A cell that starts like a formula is prefixed, so opening the file in Excel can't run it.
  const cell = (v) => { const t = String(v ?? ''); return `"${(/^[=+\-@\t\r]/.test(t) && !/^\+?[\d\s().-]+$/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`; };
  const rows = (await crmRepo(store).list('prospects')).map(prospectOut);
  const cols = [['Company', 'company'], ['Website', 'website'], ['Contact name', 'contactName'], ['Title', 'contactTitle'], ['Email', 'email'], ['Phone', 'phone'], ['Category', 'category'], ['Platform', 'platform'], ['Accessibility widget', 'widget'], ['Location', 'location'], ['Priority', 'priority'], ['Owner', 'owner'], ['Stage', 'stage'], ['Last contact', 'lastContactAt'], ['Last contact by', 'lastContactBy'], ['Tries', 'tries'], ['Next step', 'nextStep'], ['Next step date', 'nextStepOn'], ['Do not contact', 'doNotContact'], ['Source', 'source'], ['Background', 'background']];
  return `﻿${[cols.map((c) => c[0]), ...rows.map((r) => cols.map(([, k]) => (k === 'stage' ? STAGE[r.stage] ?? r.stage : k === 'doNotContact' ? (r[k] ? 'Yes' : '') : r[k])))].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

/* ============================================================== pitches === */

const STARTERS = [
  { name: 'Beta client: lawsuit risk', kind: 'pitch', subject: 'Free beta spot for {{company}}', body: `Hi {{first_name}},

{{intro}}

I’m {{my_name}}, {{my_role}} of [Accessrank](https://accessrank.ai), a website accessibility and discovery company that helps online stores avoid [predatory ADA lawsuits](https://accessrank.ai/deck/). We’re in beta, plan to launch in Q1, and would like to invite {{company}} to join our free beta program.

We’ll raise your accessibility scores, fix what the scores miss, and improve your on-page SEO and your visibility to AI shopping assistants. We’ll also add an accessibility statement to your site, and when we’re done you’ll have an Accessibility Evidence File on hand.

In exchange, we only ask for a small mention of Accessrank as your accessibility and discovery partner in your website footer, and to list you as a beta client on our own site.

You can see where {{website}} stands now with our [free check](https://accessrank.ai/home#audit). Do you have 15 minutes this week to talk it through?

Best,
{{my_first_name}}` },
  { name: 'Beta client: accessibility widget on the store', kind: 'pitch', subject: 'The accessibility widget on {{website}}', body: `Hi {{first_name}},

{{intro}}

The accessibility tool on {{website}} is a script that sits on top of your store while the code underneath stays as it is. About a quarter of website accessibility lawsuits now target stores that already run one.

I’m {{my_first_name}}, {{my_role}} of [Accessrank](https://accessrank.ai). We fix the problems in your store’s own code, not with a widget, so every shopper can read your labels, browse and buy. [Here’s how that works](https://accessrank.ai/overlays).

We’re taking a few beta clients before our launch in Q1, at no cost. In return we ask for a short footer mention as your accessibility and discovery partner.

Do you have 20 minutes this week?

Best,
{{my_first_name}}` },
  { name: 'Beta client: nutrition facts in photos', kind: 'pitch', subject: 'Visually impaired shoppers can’t read your labels', body: `Hi {{first_name}},

{{intro}}

Shoppers who use a screen reader can’t find out what’s in your products on {{website}}. [CONFIRM IN THE NUTRITION TAB: your nutrition facts and ingredients appear only in photos, which screen readers can’t read.]

That’s lost sales, and missing image descriptions are cited in close to half of website accessibility lawsuits.

I’m {{my_first_name}}, {{my_role}} of [Accessrank](https://accessrank.ai). We turn those photos into real text on the page and fix the rest in your store’s code. Google and AI shopping assistants can then read your labels too.

We’re taking a few beta clients before our launch in Q1, at no cost. Do you have 20 minutes this week?

Best,
{{my_first_name}}` },
  { name: 'First follow-up', kind: 'followup', use_for: '1', body: `Hi {{first_name}},

I wanted to put my note below back in front of you. The offer is simple: we fix the accessibility problems in {{website}}’s code at no cost while we’re in beta, and you get a dated record of the work.

Is there someone else at {{company}} I should be talking to?

Best,
{{my_first_name}}` },
  { name: 'Second follow-up', kind: 'followup', use_for: '2', body: `Hi {{first_name}},

If a call is too much right now, our [free check](https://accessrank.ai/home#audit) takes about a minute and shows what shoppers with disabilities run into on {{website}}. I’m glad to walk you through the results by email.

Best,
{{my_first_name}}` },
  { name: 'Last note', kind: 'followup', use_for: 'last', body: `Hi {{first_name}},

This is my last note, so I’ll stop filling your inbox. If accessibility moves up the list at {{company}}, I’m easy to find.

Thanks for your time.

Best,
{{my_first_name}}` },
];
/** The starter library, added once. Deleted ones stay deleted. */
export async function seedPitches(store) {
  const repo = crmRepo(store);
  if (await repo.getKey('settings', 'pitches_seeded')) return;
  await repo.putKey('settings', 'pitches_seeded', { value: true, updated_by: 'Portal' });
  for (const p of STARTERS) await repo.insert('pitches', { subject: '', use_for: '', ...p, created_by: 'Starter library' });
}
function cleanPitch(input) {
  const f = { name: line(input.name, 120), kind: input.kind === 'followup' ? 'followup' : 'pitch', owner: cleanMailbox(input.owner, { optional: true }), subject: line(input.subject, 250), body: block(input.body) };
  f.use_for = f.kind === 'followup' && ['1', '2', 'last'].includes(input.useFor) ? input.useFor : '';
  if (!f.name) throw bad('Give the pitch a name.', 'name_required', 'name');
  if (f.kind === 'pitch' && !f.subject) throw bad('Write the subject line.', 'subject_required', 'subject');
  if (!f.body) throw bad('Write the email.', 'body_required', 'body');
  return f;
}
export async function savePitch(store, session, id, input) {
  const repo = crmRepo(store); const f = cleanPitch(input);
  const row = id ? await repo.update('pitches', id, { ...f, updated_by: who(session) }) : await repo.insert('pitches', { ...f, created_by: who(session) });
  if (!row) throw gone('pitch'); return pitchOut(row);
}
export async function deletePitch(store, id) { if (!(await crmRepo(store).remove('pitches', id))) throw gone('pitch'); }

/* =============================================================== emails === */

async function emailAndProspect(store, id) {
  const repo = crmRepo(store); const email = await repo.get('emails', id); if (!email) throw gone('email');
  return { repo, email, prospect: await repo.get('prospects', email.prospect_id) };
}
/** Start an email from a pitch (or blank). One open draft per prospect and mailbox, so two clicks never make two. */
export async function draftEmail(store, session, prospectId, { pitchId = null, mailbox: rawMailbox, intro = '' }) {
  const repo = crmRepo(store);
  const p = await repo.get('prospects', prospectId); if (!p) throw gone('prospect');
  if (p.do_not_contact) throw bad(`${p.contact_name || p.company} is marked do not contact.`, 'do_not_contact', undefined, 409);
  const mailbox = cleanMailbox(rawMailbox || p.owner);
  const pitch = pitchId ? await repo.get('pitches', pitchId) : null;
  if (pitchId && !pitch) throw gone('pitch');
  const had = (await repo.list('emails', { prospect_id: prospectId, mailbox, status: ['draft', 'failed'] })).find((e) => e.kind === 'pitch');
  const fields = { pitch_id: pitch?.id ?? null, subject: pitch ? fill(pitch.subject, p, mailbox) : '', body: pitch ? fill(pitch.body, p, mailbox, intro) : `Hi ${line(p.contact_name).split(' ')[0] || 'there'},\n\n`, to_email: p.email, from_email: mailbox, written_by: who(session), status: 'draft', error: '' };
  const row = had ? await repo.update('emails', had.id, fields) : await repo.insert('emails', { ...fields, prospect_id: prospectId, mailbox, kind: 'pitch', try_number: p.tries + 1 });
  if (!p.owner) await repo.update('prospects', p.id, { owner: mailbox });
  return emailOut(row);
}
export async function draftReply(store, session, emailId) {
  const { repo, email, prospect } = await emailAndProspect(store, emailId);
  if (email.direction !== 'in') throw bad('That isn’t a reply.', 'not_a_reply');
  const had = (await repo.list('emails', { prospect_id: prospect.id, status: ['draft', 'queued', 'failed'] })).find((e) => e.reply_to_id === emailId);
  if (had) return emailOut(had);
  const first = (email.from_name || prospect.contact_name || '').split(' ')[0] || 'there';
  return emailOut(await repo.insert('emails', { prospect_id: prospect.id, mailbox: email.mailbox, kind: 'reply', status: 'draft', reply_to_id: emailId, to_email: email.from_email, from_email: email.mailbox,
    subject: /^re:/i.test(email.subject) ? email.subject : `Re: ${email.subject}`, body: `Hi ${first},\n\n\n\nBest,\n${person(email.mailbox)?.first ?? ''}`, written_by: who(session) }));
}
export async function editEmail(store, session, id, input) {
  const { repo, email, prospect } = await emailAndProspect(store, id);
  if (!OPEN.includes(email.status)) throw bad('That email has already gone out.', 'already_sent', undefined, 409);
  const f = { written_by: who(session) };
  if (input.subject !== undefined) f.subject = line(input.subject, 250);
  if (input.body !== undefined) f.body = block(input.body);
  if (input.mailbox !== undefined && email.kind === 'pitch') { f.mailbox = cleanMailbox(input.mailbox); f.from_email = f.mailbox; }
  const changed = ['subject', 'body', 'mailbox'].some((k) => f[k] !== undefined && f[k] !== email[k]);
  // Approval covers the exact words: an edit puts the email back to draft.
  if (changed && email.status === 'queued') { f.status = 'draft'; f.approved_by = ''; }
  if (email.status === 'failed') f.status = 'draft';
  if (prospect && email.kind !== 'reply') f.to_email = prospect.email;
  const row = changed || email.status === 'failed' ? await repo.update('emails', id, f) : email;
  return emailOut(row);
}
export async function deleteEmail(store, id) {
  const { repo, email } = await emailAndProspect(store, id);
  if (!OPEN.includes(email.status)) throw bad('Only drafts can be deleted.', 'already_sent', undefined, 409);
  await repo.remove('emails', id);
}

/** Why this email can't go out, in words, or null. */
export async function blocked(store, email, prospect) {
  if (!prospect) return 'That prospect no longer exists.';
  if (prospect.do_not_contact || (email.to_email && await crmRepo(store).getKey('suppressed', email.to_email))) return `${prospect.contact_name || prospect.company} asked not to be contacted.`;
  if (prospect.sample) return 'This is a sample prospect with a made-up address. Add a real one to send.';
  if (!EMAIL_RE.test(email.to_email)) return 'There’s no email address for this prospect yet.';
  if (!email.subject) return 'Write the subject line first.';
  if (!email.body) return 'Write the email first.';
  const left = gaps(email); if (left.length) return `Fill in or remove ${left.slice(0, 3).join(', ')} first.`;
  return null;
}
async function mayUse(store, session, email) {
  const box = await crmRepo(store).getKey('mailboxes', email.mailbox); const name = person(email.mailbox)?.first ?? email.mailbox;
  if (!box?.connected_by) throw bad(`${email.mailbox} isn’t connected to Microsoft yet. Connect it under Setup, or use Open in Outlook.`, 'not_connected', undefined, 409);
  if (!ownsMailbox(box, session)) throw bad(`Only ${name} can send from ${email.mailbox}. Your changes are saved for ${name} to send.`, 'not_yours', undefined, 403);
}
export async function approveEmail(store, session, id) {
  const { repo, email, prospect } = await emailAndProspect(store, id);
  const why = await blocked(store, email, prospect); if (why) throw bad(why, 'blocked', undefined, 409);
  await mayUse(store, session, email);
  const row = await repo.claimEmail(id, ['draft', 'failed'], 'queued'); if (!row) throw bad('That email is already on its way.', 'already_sent', undefined, 409);
  return emailOut(await repo.update('emails', id, { approved_by: who(session) }));
}
export async function unqueueEmail(store, id) {
  const row = await crmRepo(store).claimEmail(id, ['queued'], 'draft'); if (!row) throw bad('That email is already on its way.', 'already_sent', undefined, 409);
  return emailOut(await crmRepo(store).update('emails', id, { approved_by: '' }));
}

/**
 * Send one email now. `deliver(email, rendered, thread)` is the mail connector; it returns the
 * message's Microsoft ids. The row is claimed first, so a double click or a second machine can't send twice.
 */
export async function sendEmail(store, session, id, deliver) {
  const { repo, email, prospect } = await emailAndProspect(store, id);
  const why = await blocked(store, email, prospect); if (why) throw bad(why, 'blocked', undefined, 409);
  if (session) await mayUse(store, session, email);
  const claimed = await repo.claimEmail(id, session ? OPEN : ['queued'], 'sending');
  if (!claimed) throw bad('That email is already on its way.', 'already_sent', undefined, 409);
  try {
    const history = await repo.list('emails', { prospect_id: prospect.id, mailbox: email.mailbox });
    const thread = email.kind === 'reply' ? history.find((e) => e.id === email.reply_to_id)
      : email.kind === 'followup' ? history.filter((e) => e.direction === 'out' && e.status === 'sent' && e.graph_id).pop() : null;
    const ids = await deliver(claimed, await renderEmail(store, claimed), thread ?? null);
    return await markSent(store, claimed, prospect, { via: 'portal', ...ids }, session);
  } catch (err) {
    await repo.update('emails', id, { status: 'failed', error: String(err.public ? err.message : err.message || err).slice(0, 400) });
    throw err.public ? err : bad(`It didn’t send: ${String(err.message || err).slice(0, 200)}`, 'send_failed', undefined, 502);
  }
}
/** The person sent it themselves from Outlook; record it here. */
export async function markSentByHand(store, session, id) {
  const { repo, email, prospect } = await emailAndProspect(store, id);
  if (!(await repo.claimEmail(id, OPEN, 'sending'))) throw bad('That email has already gone out.', 'already_sent', undefined, 409);
  return markSent(store, email, prospect, { via: 'hand' }, session);
}
async function markSent(store, email, prospect, ids, session) {
  const repo = crmRepo(store); const at = new Date();
  const row = await repo.update('emails', email.id, { status: 'sent', sent_at: at, error: '', via: ids.via, graph_id: ids.graphId ?? '', internet_id: ids.internetId ?? '', conversation_id: ids.conversationId ?? '', web_link: ids.webLink ?? '' });
  await contacted(store, prospect, { at, by: person(email.mailbox)?.name ?? email.mailbox, how: 'Email', counts: email.kind !== 'reply' });
  await logEvent(repo, prospect.id, session, 'email_out', email.subject, at);
  return emailOut(row);
}
/** Record that we reached out: last contact, the stage, and when the next follow-up is due. */
export async function contacted(store, prospect, { at, by, how, counts }) {
  const repo = crmRepo(store); const settings = await getSettings(store);
  const f = {};
  if (!prospect.last_contact_at || at >= new Date(prospect.last_contact_at)) Object.assign(f, { last_contact_at: at, last_contact_by: by, last_contact_how: how });
  if (counts) {
    f.tries = prospect.tries + 1;
    if (['new', 'hot', 'no_response'].includes(prospect.stage)) f.stage = 'pitched';
    if (['new', 'hot', 'pitched', 'no_response'].includes(prospect.stage)) f.follow_up_at = new Date(at.getTime() + settings.followUpDays * DAY);
  }
  await repo.update('prospects', prospect.id, f);
}

/* ============================================================ follow-ups === */

/** Draft the follow-ups that have come due. They wait in the Outbox for a person; nothing is sent here. */
export async function runFollowUps(store, now = new Date()) {
  const repo = crmRepo(store); const settings = await getSettings(store); let drafted = 0;
  for (let i = 0; i < 50; i++) {
    const p = await repo.claimFollowUp(now); if (!p) break;
    if (p.stage !== 'pitched') continue;
    if (p.tries >= settings.maxTries) {
      await repo.update('prospects', p.id, { stage: 'no_response' });
      await logEvent(repo, p.id, null, 'stage', `${STAGE.pitched} → ${STAGE.no_response} after ${p.tries} tries`); continue;
    }
    const emails = await repo.list('emails', { prospect_id: p.id });
    const last = emails.filter((e) => e.direction === 'out' && e.status === 'sent').pop();
    if (!last || emails.some((e) => [...OPEN, 'sending'].includes(e.status))) continue;
    const want = p.tries + 1 >= settings.maxTries ? 'last' : String(p.tries);
    const all = (await repo.list('pitches', { kind: 'followup' })).filter((t) => !t.owner || t.owner === last.mailbox);
    const t = all.find((x) => x.use_for === want && x.owner) ?? all.find((x) => x.use_for === want) ?? all.find((x) => !x.use_for);
    const body = fill(t?.body ?? 'Hi {{first_name}},\n\nI wanted to put my note below back in front of you. Is this something {{company}} would like to talk about?\n\nBest,\n{{my_first_name}}', p, last.mailbox);
    await repo.insert('emails', { prospect_id: p.id, mailbox: last.mailbox, kind: 'followup', status: 'draft', try_number: p.tries + 1, pitch_id: t?.id ?? null, to_email: p.email, from_email: last.mailbox,
      subject: /^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`, body, written_by: t ? `Template: ${t.name}` : 'Portal' });
    drafted++;
  }
  return drafted;
}

/* ================================================================= pace === */

// Sending hours follow the stores' working day on the East Coast, as in the Maybe portal.
const TZ = 'America/New_York'; const OPENS = 8; const CLOSES = 17;
export const WINDOW_LABEL = 'Monday to Friday, 8 am to 5 pm Eastern';
function eastern(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23', weekday: 'short' }).formatToParts(date).map((x) => [x.type, x.value]));
  return { wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), h: +p.hour, sinceMidnight: (+p.hour * 3600 + +p.minute * 60 + +p.second) * 1000 };
}
export function pace(emails, mailbox, settings, now = new Date()) {
  const e = eastern(now); const midnight = now.getTime() - e.sinceMidnight; const monday = midnight - ((e.wd + 6) % 7) * DAY;
  const sent = emails.filter((x) => x.mailbox === mailbox && x.status === 'sent' && x.via === 'portal' && x.kind !== 'reply').map((x) => new Date(x.sent_at).getTime());
  return { today: sent.filter((t) => t >= midnight).length, week: sent.filter((t) => t >= monday).length, daily: settings.daily, weekly: settings.weekly, waiting: emails.filter((x) => x.mailbox === mailbox && x.status === 'queued').length, last: sent.length ? Math.max(...sent) : 0, open: e.wd >= 1 && e.wd <= 5 && e.h >= OPENS && e.h < CLOSES };
}
/** The next approved email each mailbox may send right now: within hours, limits, and spaced across the day. */
export async function nextToSend(store, now = new Date()) {
  const repo = crmRepo(store); const [emails, settings] = await Promise.all([repo.list('emails', { direction: 'out' }), getSettings(store)]);
  const out = [];
  for (const { email: mailbox } of people()) {
    const p = pace(emails, mailbox, settings, now);
    if (!p.waiting || !p.open || p.today >= p.daily || p.week >= p.weekly) continue;
    if (p.last && now.getTime() - p.last < ((CLOSES - OPENS) * 3_600_000) / p.daily) continue;
    const queued = emails.filter((e) => e.mailbox === mailbox && e.status === 'queued').sort((a, b) => (b.kind === 'followup') - (a.kind === 'followup') || new Date(a.updated_at) - new Date(b.updated_at));
    out.push(queued[0].id);
  }
  return out;
}
/** An email left "sending" by a restart may or may not have gone out; say so rather than send it twice. */
export async function releaseStuck(store, now = new Date()) {
  const repo = crmRepo(store);
  for (const e of await repo.list('emails', { status: 'sending' })) if (now - new Date(e.updated_at) > 10 * 60_000) await repo.update('emails', e.id, { status: 'failed', error: 'The server restarted while this was going out. Check Sent Items in Outlook before sending it again.' });
}

/* ============================================================== incoming === */

const STOP = /\b(unsubscribe|remove me|take me off|opt(ing)?[- ]?out|stop (emailing|writing|sending|contacting)|(do not|don['’]t) (contact|email|write))\b/i;
const asksToStop = (text) => { const top = String(text || '').split(/\n\s*(?:>|On .{0,120}wrote:|-{2,}\s*Original|From:|_{5,})/)[0].trim().slice(0, 800); return /^\W*(please\s+)?stop\W*$/i.test(top.split('\n')[0] ?? '') || STOP.test(top); };

/**
 * File one message Microsoft gave us. Returns 'filed' or why not.
 * msg: { mailbox, direction, graphId, internetId, conversationId, from, fromName, to[], subject, text, at, webLink, auto }
 */
export async function fileMessage(store, msg, prospect) {
  const repo = crmRepo(store);
  const known = await repo.list('emails', { prospect_id: prospect.id, mailbox: msg.mailbox });
  if (known.some((e) => e.graph_id === msg.graphId || (e.internet_id && e.internet_id === msg.internetId))) return 'known';
  const out = msg.direction === 'out';
  // Sent from the portal a moment ago, but Microsoft gave the saved copy a new id.
  if (out && known.some((e) => e.via === 'portal' && e.status === 'sent' && e.subject === msg.subject && Math.abs(new Date(e.sent_at) - msg.at) < 5 * 60_000)) return 'known';
  const bounced = !out && /^(postmaster|mailer-daemon|microsoftexchange)/i.test(msg.from);
  const auto = !out && !bounced && (msg.auto || /^(automatic reply|auto(matic)?[- ]?(reply|response)|out of (the )?office)/i.test(msg.subject));
  const row = await repo.insert('emails', { prospect_id: prospect.id, mailbox: msg.mailbox, direction: msg.direction, kind: auto || bounced ? 'other' : out ? 'other' : 'reply', status: bounced ? 'bounced' : out ? 'sent' : 'received', from_email: msg.from, from_name: line(msg.fromName), to_email: out ? prospect.email : msg.mailbox,
    subject: line(msg.subject, 250), body: block(msg.text, 20_000), via: 'outlook', sent_at: msg.at, graph_id: msg.graphId, internet_id: msg.internetId ?? '', conversation_id: msg.conversationId ?? '', web_link: msg.webLink ?? '', read_at: out ? msg.at : null });
  if (!row) return 'known';
  const at = msg.at; const name = msg.fromName || prospect.contact_name || msg.from;
  if (out) {
    await contacted(store, prospect, { at, by: person(msg.mailbox)?.name ?? msg.mailbox, how: 'Email from Outlook', counts: !known.some((e) => e.direction === 'in') });
    await logEvent(repo, prospect.id, null, 'email_out', `${msg.subject} (sent from Outlook by ${person(msg.mailbox)?.first ?? msg.mailbox})`, at); return 'filed';
  }
  if (bounced) {
    await repo.update('prospects', prospect.id, { follow_up_at: null, next_step: prospect.next_step || 'Find a working email address' });
    await logEvent(repo, prospect.id, null, 'bounced', `Email to ${prospect.email} bounced`, at); return 'filed';
  }
  await logEvent(repo, prospect.id, null, auto ? 'auto_reply' : 'email_in', `${name}: ${line(msg.subject, 200)}`, at);
  if (auto) return 'filed';
  if (asksToStop(msg.text)) {
    await setDoNotContact(store, null, prospect.id, true, `${name} asked us to stop. Nothing more will be sent.`);
    await repo.update('prospects', prospect.id, { stage: 'not_now' }); return 'filed';
  }
  const f = { follow_up_at: null, last_contact_at: at, last_contact_by: name, last_contact_how: 'Replied' };
  if (['new', 'hot', 'pitched', 'no_response', 'not_now'].includes(prospect.stage)) f.stage = 'talking';
  await repo.update('prospects', prospect.id, f);
  // They answered, so an unsent follow-up is now the wrong email.
  for (const e of await repo.list('emails', { prospect_id: prospect.id, status: ['draft', 'queued', 'failed'] })) {
    if (e.kind === 'followup') await repo.remove('emails', e.id); else if (e.status === 'queued') await repo.claimEmail(e.id, ['queued'], 'draft');
  }
  return 'filed';
}
export async function markRead(store, id, read = true) {
  const row = await crmRepo(store).update('emails', id, { read_at: read ? new Date() : null }); if (!row) throw gone('email'); return emailOut(row);
}
