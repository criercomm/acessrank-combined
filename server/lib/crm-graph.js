import crypto from 'node:crypto';
import config from './config.js';
import { log } from './logger.js';
import { PortalError } from './portal.js';
import { crmRepo } from './crm-repo.js';
import { people, fileMessage, sendEmail, runFollowUps, releaseStuck } from './crm.js';

/**
 * Microsoft 365 for prospecting: sign a mailbox in, send from it, and file replies.
 *
 * Each person connects their own mailbox by signing in to Microsoft (OAuth authorization code with
 * PKCE, delegated permissions). Nobody types a mailbox password into the portal, and the portal can
 * only reach mailboxes whose owner signed in. Email sent here leaves from that mailbox, so it shows
 * in Outlook's Sent Items like any other.
 *
 * Reading is kept narrow: each check lists only who each new message is from and to. The text is
 * fetched and stored only when the other side is someone on the prospect list.
 *
 * Needs three Fly secrets: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET. Without them the rest of
 * prospecting works and emails go out by hand with "Open in Outlook".
 */

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'];
const defaultFetch = (...args) => fetch(...args);
let doFetch = defaultFetch;
/** Tests answer in Microsoft's place, so nothing leaves the machine. */
export function _setGraphFetchForTests(fn) { doFetch = fn || defaultFetch; access.clear(); }

const ms = () => config.prospecting.microsoft;
export const microsoftReady = () => Boolean(ms().tenantId && ms().clientId && ms().clientSecret);
const loginUrl = (p) => `https://login.microsoftonline.com/${encodeURIComponent(ms().tenantId)}/oauth2/v2.0/${p}`;
const redirectUri = () => `${config.siteUrl}/api/portal/prospects/mailbox/callback`;
const fail = (message, code, status = 409) => new PortalError(message, { code, status });

/* ----------------------------------------------------------- encryption --- */

// One key for tokens and one for the sign-in state, both derived from the client secret. Replacing
// the secret therefore disconnects the mailboxes, which is what replacing a secret should do.
const key = (purpose) => Buffer.from(crypto.hkdfSync('sha256', ms().clientSecret, 'accessrank-crm', purpose, 32));
function seal(purpose, value) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key(purpose), iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}
function open(purpose, sealed) {
  try {
    const b = Buffer.from(String(sealed), 'base64url'); const d = crypto.createDecipheriv('aes-256-gcm', key(purpose), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch { return null; }
}

/* -------------------------------------------------------------- sign-in --- */

/** Where to send the browser to sign `mailbox` in. The state is encrypted and tied to this portal session. */
export function connectUrl(session, mailbox) {
  if (!microsoftReady()) throw fail('Microsoft isn’t set up on the server yet. Setup lists the three steps.', 'ms_not_set_up');
  if (!people().some((p) => p.email === mailbox)) throw fail('Choose whose mailbox this is.', 'bad_mailbox', 400);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const url = new URL(loginUrl('authorize'));
  url.search = new URLSearchParams({
    client_id: ms().clientId, response_type: 'code', redirect_uri: redirectUri(), response_mode: 'query', scope: SCOPES.join(' '), login_hint: mailbox, prompt: 'select_account',
    state: seal('state', { mailbox, session: session.tokenHash, verifier, until: Date.now() + 15 * 60_000 }),
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

async function tokenRequest(params) {
  const res = await doFetch(loginUrl('token'), { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: ms().clientId, client_secret: ms().clientSecret, ...params }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) { const err = new Error(String(data.error || res.status)); err.oauth = String(data.error || ''); err.detail = String(data.error_description || '').split(/[\r\n]/)[0].slice(0, 300); throw err; }
  return data;
}

/** Finish the sign-in. Returns the outcome as a short word the page explains; never throws Microsoft's text at the browser. */
export async function finishConnect(store, session, query) {
  const state = open('state', query.state);
  if (!state || state.until < Date.now() || state.session !== session.tokenHash) return { outcome: 'expired' };
  if (query.error) {
    log.warn('microsoft sign-in refused', { error: String(query.error).slice(0, 80), detail: String(query.error_description || '').slice(0, 200) });
    return { outcome: /AADSTS(65001|90094|900941|90095)|consent_required|admin/i.test(`${query.error} ${query.error_description}`) ? 'admin' : 'refused' };
  }
  let tokens; let me;
  try {
    tokens = await tokenRequest({ grant_type: 'authorization_code', code: String(query.code || ''), redirect_uri: redirectUri(), code_verifier: state.verifier });
    const res = await doFetch(`${GRAPH}/me?$select=mail,userPrincipalName`, { signal: AbortSignal.timeout(20_000), headers: { authorization: `Bearer ${tokens.access_token}` } });
    me = await res.json(); if (!res.ok) throw new Error(`me ${res.status}`);
  } catch (err) { log.warn('microsoft sign-in failed', { err: err.message, detail: err.detail }); return { outcome: 'failed' }; }
  // Signing in as someone else must never attach their mailbox under this name.
  if (![me.mail, me.userPrincipalName].some((a) => String(a || '').toLowerCase() === state.mailbox)) return { outcome: 'wrong_account', mailbox: state.mailbox };
  if (!tokens.refresh_token) return { outcome: 'failed' };
  access.delete(state.mailbox);
  await crmRepo(store).putKey('mailboxes', state.mailbox, { connected_by: session.email, connected_at: new Date(), tokens: seal('tokens', { refresh: tokens.refresh_token }), synced_at: new Date(), error: '' });
  log.info('prospecting mailbox connected', { mailbox: state.mailbox, by: session.email });
  return { outcome: 'connected', mailbox: state.mailbox };
}
export async function disconnect(store, session, mailbox) {
  const box = await crmRepo(store).getKey('mailboxes', mailbox);
  if (box && box.connected_by !== session.email) throw fail('Only the person who connected this mailbox can disconnect it.', 'not_yours', 403);
  access.delete(mailbox); await crmRepo(store).removeKey('mailboxes', mailbox);
}

const access = new Map(); // mailbox -> { token, until, from }
async function accessToken(store, mailbox) {
  const repo = crmRepo(store); const box = await repo.getKey('mailboxes', mailbox);
  if (!box?.tokens) throw fail(`${mailbox} isn’t connected to Microsoft.`, 'not_connected');
  const had = access.get(mailbox); if (had && had.until > Date.now() && had.from === String(box.connected_at)) return had.token;
  const saved = microsoftReady() ? open('tokens', box.tokens) : null;
  const again = async () => { await repo.putKey('mailboxes', mailbox, { error: 'Microsoft needs a new sign-in for this mailbox.' }); return fail(`Microsoft needs ${mailbox} to sign in again. Reconnect it under Setup.`, 'sign_in_again'); };
  if (!saved?.refresh) throw await again();
  let t;
  try { t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: saved.refresh, scope: SCOPES.join(' ') }); }
  catch (err) { if (['invalid_grant', 'interaction_required', 'consent_required'].includes(err.oauth)) throw await again(); throw err; }
  if (t.refresh_token && t.refresh_token !== saved.refresh) await repo.putKey('mailboxes', mailbox, { tokens: seal('tokens', { refresh: t.refresh_token }) });
  access.set(mailbox, { token: t.access_token, until: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 5 * 60_000, from: String(box.connected_at) });
  return t.access_token;
}
async function graph(store, mailbox, method, path, body, prefer = []) {
  const token = await accessToken(store, mailbox);
  const res = await doFetch(path.startsWith('https://') ? path : `${GRAPH}${path}`, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${token}`, prefer: ['IdType="ImmutableId"', ...prefer].join(', '), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text(); let data = {}; try { data = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  if (!res.ok) { if (res.status === 401) access.delete(mailbox); const err = new Error(`Microsoft answered ${res.status}: ${String(data?.error?.message || data?.error?.code || 'no detail').slice(0, 200)}`); err.status502 = true; throw err; }
  return data;
}

/* -------------------------------------------------------------- sending --- */

/** Send through the mailbox's own account. A follow-up or reply joins the thread it belongs to. */
export const deliverWith = (store) => async (email, rendered, thread) => {
  const { mailbox } = email; const to = [{ emailAddress: { address: email.to_email } }];
  let draft;
  if (thread?.graph_id) {
    draft = await graph(store, mailbox, 'POST', `/me/messages/${encodeURIComponent(thread.graph_id)}/createReply`);
    const quoted = String(draft.body?.content ?? ''); const at = /<body[^>]*>/i.exec(quoted);
    const content = at ? quoted.slice(0, at.index + at[0].length) + rendered.html + quoted.slice(at.index + at[0].length) : rendered.html + quoted;
    // A "reply" to our own sent message would be addressed back to us, so the recipient is always set here.
    draft = { ...draft, ...(await graph(store, mailbox, 'PATCH', `/me/messages/${encodeURIComponent(draft.id)}`, { subject: rendered.subject, toRecipients: to, ccRecipients: [], bccRecipients: [], body: { contentType: 'HTML', content } })) };
  } else {
    draft = await graph(store, mailbox, 'POST', '/me/messages', { subject: rendered.subject, toRecipients: to, body: { contentType: 'HTML', content: rendered.html }, internetMessageHeaders: [{ name: 'x-accessrank-prospecting', value: String(email.id) }] });
  }
  await graph(store, mailbox, 'POST', `/me/messages/${encodeURIComponent(draft.id)}/send`);
  return { graphId: draft.id, internetId: draft.internetMessageId ?? '', conversationId: draft.conversationId ?? '', webLink: draft.webLink ?? '' };
};
/** A test of a pitch, to the person's own mailbox. Not recorded against any prospect. */
export async function sendTest(store, session, mailbox, rendered) {
  const box = await crmRepo(store).getKey('mailboxes', mailbox);
  if (!box?.connected_by) throw fail(`Connect ${mailbox} to Microsoft under Setup first.`, 'not_connected');
  if (box.connected_by !== session.email) throw fail('You can only send a test from your own mailbox.', 'not_yours', 403);
  await graph(store, mailbox, 'POST', '/me/sendMail', { message: { subject: `[Test] ${rendered.subject}`, body: { contentType: 'HTML', content: rendered.html }, toRecipients: [{ emailAddress: { address: mailbox } }] } });
}

/* -------------------------------------------------------------- reading --- */

const lower = (a) => String(a?.emailAddress?.address ?? '').toLowerCase();
/** Look through one mailbox for messages to or from prospects since the last check. Returns how many were filed. */
export async function syncMailbox(store, mailbox) {
  const repo = crmRepo(store); const box = await repo.getKey('mailboxes', mailbox); if (!box?.connected_by) return 0;
  const started = new Date(); let filed = 0;
  try {
    // Overlap the last check, since a message can show up a little after the time it carries.
    const since = new Date(new Date(box.synced_at ?? box.connected_at).getTime() - 15 * 60_000);
    let next = `/me/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since.toISOString().replace(/\.\d+Z/, 'Z')}`)}&$orderby=${encodeURIComponent('receivedDateTime asc')}&$top=50&$select=id,internetMessageId,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isDraft,webLink`;
    const found = [];
    for (let page = 0; next && page < 20; page++) { const d = await graph(store, mailbox, 'GET', next); found.push(...(d.value ?? [])); next = d['@odata.nextLink']?.startsWith(`${GRAPH}/`) ? d['@odata.nextLink'] : null; }
    if (found.length) {
      // Ask only about the people and threads in these messages. This runs every couple of minutes, all day,
      // so reading the whole prospect list here would add up to gigabytes a week.
      const addresses = new Set(); const threads = new Set();
      for (const m of found) {
        if (m.isDraft) continue;
        for (const a of [m.from, ...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])].map(lower)) if (a) addresses.add(a);
        if (m.conversationId) threads.add(m.conversationId);
      }
      const byEmail = new Map(); for (const p of await repo.prospectIdsByEmail([...addresses])) byEmail.set(p.email, p);
      const byThread = new Map(); for (const e of await repo.threadOwners(mailbox, [...threads])) byThread.set(e.conversation_id, { id: e.prospect_id });
      for (const m of found) {
        if (m.isDraft) continue;
        const from = lower(m.from); const out = from === mailbox;
        const others = out ? [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])].map(lower) : [from];
        // A colleague at the prospect may answer from another address, so an inbound message in a known thread counts too.
        const threadOwner = !out && byThread.has(m.conversationId) ? byThread.get(m.conversationId) : null;
        const matched = [...new Set([...others.map((a) => byEmail.get(a)).filter(Boolean), ...(others.some((a) => byEmail.has(a)) ? [] : [threadOwner].filter(Boolean))])];
        if (!matched.length || (!out && people().some((p) => p.email === from))) continue;
        const full = await graph(store, mailbox, 'GET', `/me/messages/${encodeURIComponent(m.id)}?$select=uniqueBody,body,internetMessageHeaders`, undefined, ['outlook.body-content-type="text"']);
        const auto = (full.internetMessageHeaders ?? []).some((h) => /^auto-submitted$/i.test(h.name) && !/^no$/i.test(h.value));
        for (const p of matched) {
          const fresh = await repo.get('prospects', p.id); if (!fresh) continue;
          const r = await fileMessage(store, { mailbox, direction: out ? 'out' : 'in', graphId: m.id, internetId: m.internetMessageId, conversationId: m.conversationId, from, fromName: m.from?.emailAddress?.name ?? '', subject: m.subject ?? '', text: full.uniqueBody?.content || full.body?.content || '', at: new Date(m.sentDateTime || m.receivedDateTime), webLink: m.webLink, auto }, fresh);
          if (r === 'filed') filed++;
        }
      }
    }
    await repo.putKey('mailboxes', mailbox, { synced_at: started, error: '' });
  } catch (err) {
    if (!err.public) await repo.putKey('mailboxes', mailbox, { error: `The last check didn’t finish: ${String(err.message).slice(0, 200)}` });
    throw err;
  }
  return filed;
}

/* ------------------------------------------------------------ scheduler --- */

/** Every couple of minutes: read the mailboxes, then draft follow-ups that are due. It never sends anything. */
export async function tick(store, now = new Date()) {
  await releaseStuck(store, now);
  // Read first: someone who has just replied or asked us to stop must not get a follow-up drafted.
  for (const b of await crmRepo(store).listKeys('mailboxes')) {
    if (!b.connected_by) continue;
    try { await syncMailbox(store, b.mailbox); } catch (err) { log.warn('prospecting mailbox check failed', { mailbox: b.mailbox, err: err.message }); }
  }
  const drafted = await runFollowUps(store, now);
  return { drafted };
}
let timer = null; let running = false;
export function startProspectingScheduler(getStore) {
  if (timer || !config.prospecting.schedulerEnabled) return;
  const run = async () => {
    if (running) return; running = true;
    try { const r = await tick(await getStore()); if (r.drafted) log.info('prospecting scheduler ran', r); }
    catch (err) { log.error('prospecting scheduler error', { err: err.message }); } finally { running = false; }
  };
  timer = setInterval(run, Math.max(30, config.prospecting.tickSeconds) * 1000); timer.unref?.();
}
export function stopProspectingScheduler() { if (timer) clearInterval(timer); timer = null; }
