import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * Prospecting (/portal/prospects): who can open it, the list, pitches and signatures, sending
 * through Microsoft 365 (played here by a stand-in), replies, opt-outs and the Claude help.
 * Runs on the in-memory store, or on Postgres when TEST_DATABASE_URL is set.
 */

process.env.NODE_ENV = 'test';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.PORTAL_ADMIN_EMAIL = 'Team@Accessrank.test';
process.env.PORTAL_ADMIN_PASSWORD = 'admin-password-for-tests';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_PORTAL_LOGIN_BURST_PER_MIN = '5000';
process.env.MS_TENANT_ID = 'tenant'; process.env.MS_CLIENT_ID = 'client'; process.env.MS_CLIENT_SECRET = 'a-client-secret-for-tests';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
process.env.MAILING_ADDRESS = '';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests, getStore } = await import('../../server/lib/store.js');
const { SESSION_COOKIE } = await import('../../server/lib/portal.js');
const { crmRepo } = await import('../../server/lib/crm-repo.js');
const crm = await import('../../server/lib/crm.js');
const graph = await import('../../server/lib/crm-graph.js');
const ai = await import('../../server/lib/crm-ai.js');

let server; let base; let store;
const JP = 'jp@accessrank.ai'; const CARLOS = 'carlos@accessrank.ai';
// A weekday, 11 am in New York.
const OFFICE_HOURS = new Date('2027-01-13T16:00:00Z');

/* ---- Microsoft, played here ---- */
const outlook = { signedInAs: JP, calls: [], messages: [], sent: [], n: 0, failNextSend: false };
const json = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
graph._setGraphFetchForTests(async (url, options = {}) => {
  const u = new URL(url); const method = options.method ?? 'GET'; const token = String(options.headers?.authorization ?? '').replace('Bearer ', '');
  outlook.calls.push({ method, path: u.pathname, body: options.body, token });
  if (u.hostname === 'login.microsoftonline.com') {
    const p = new URLSearchParams(options.body);
    if (p.get('grant_type') === 'authorization_code') { assert.ok(p.get('code_verifier')); return json({ access_token: `at:${outlook.signedInAs}`, refresh_token: `rt:${outlook.signedInAs}`, expires_in: 3600 }); }
    if (outlook.revoked) return json({ error: 'invalid_grant', error_description: 'revoked' }, 400);
    return json({ access_token: p.get('refresh_token').replace('rt:', 'at:'), expires_in: 3600 });
  }
  assert.equal(u.hostname, 'graph.microsoft.com');
  const mailbox = token.replace('at:', '');
  if (u.pathname === '/v1.0/me') return json({ mail: mailbox, userPrincipalName: mailbox });
  if (u.pathname === '/v1.0/me/sendMail') { outlook.sent.push({ test: true, mailbox, ...JSON.parse(options.body).message }); return json(null, 202); }
  const draft = (extra) => { const id = `m${++outlook.n}`; const m = { id, mailbox, isDraft: true, internetMessageId: `<${id}@x>`, conversationId: `c${outlook.n}`, webLink: `https://outlook.office365.com/${id}`, ...extra }; outlook.messages.push(m); return m; };
  if (method === 'POST' && u.pathname === '/v1.0/me/messages') return json(draft(JSON.parse(options.body)), 201);
  const one = /^\/v1\.0\/me\/messages\/([^/]+)(\/\w+)?$/.exec(u.pathname);
  if (one) {
    const m = outlook.messages.find((x) => x.id === decodeURIComponent(one[1])); if (!m) return json({ error: { message: 'not found' } }, 404);
    if (one[2] === '/createReply') return json(draft({ conversationId: m.conversationId, toRecipients: [{ emailAddress: { address: mailbox } }], body: { contentType: 'html', content: '<html><body><p>quoted</p></body></html>' } }), 201);
    if (one[2] === '/send') { if (outlook.failNextSend) { outlook.failNextSend = false; return json({ error: { message: 'mailbox is full' } }, 507); } m.isDraft = false; m.from = { emailAddress: { address: mailbox } }; m.sentDateTime = new Date().toISOString(); outlook.sent.push(m); return json(null, 202); }
    if (method === 'PATCH') { Object.assign(m, JSON.parse(options.body)); return json(m); }
    return json({ uniqueBody: { content: m.text ?? 'sent' }, internetMessageHeaders: m.headers ?? [] });
  }
  if (u.pathname === '/v1.0/me/messages') return json({ value: outlook.messages.filter((m) => m.mailbox === mailbox).map(({ text, ...m }) => m) });
  return json({ error: { message: `unexpected ${u.pathname}` } }, 500);
});
/** Someone writes to a mailbox. */
function arrives(mailbox, from, subject, text, extra = {}) {
  const id = `in${++outlook.n}`; const at = new Date().toISOString();
  outlook.messages.push({ id, mailbox, isDraft: false, internetMessageId: `<${id}@y>`, conversationId: `new${outlook.n}`, webLink: 'https://outlook.office365.com/x', from: { emailAddress: { address: from, name: extra.name ?? '' } }, toRecipients: [{ emailAddress: { address: mailbox } }], subject, text, receivedDateTime: at, sentDateTime: at, ...extra }); return id;
}

/* ---- Claude, played here ---- */
const claude = { asked: [], answer: { intro: 'Your variety pack caught my eye.', based_on: 'background' } };
ai._setCrmAiFetchForTests(async (url, options) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) throw new Error('no network in tests');
  claude.asked.push(JSON.parse(options.body)); return json({ content: [{ type: 'tool_use', name: 'give_text', input: claude.answer }], stop_reason: 'tool_use' });
});

function browser() {
  let cookie = '';
  const call = async (method, pathname, body, raw) => {
    const res = await fetch(base + pathname, { method, redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.60', ...(cookie ? { Cookie: cookie } : {}), ...(raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
    for (const set of res.headers.getSetCookie()) { const [pair] = set.split(';'); if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair; }
    const type = res.headers.get('content-type') || ''; return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
  };
  const at = '/api/portal/prospects';
  return { call, page: (p) => call('GET', p), get: (p = '') => call('GET', at + p), post: (p, b) => call('POST', at + p, b ?? {}), put: (p, b) => call('PUT', at + p, b), del: (p) => call('DELETE', at + p), upload: (p, t) => call('POST', at + p, null, Buffer.from(t)), login: (email, password) => call('POST', '/api/portal/login', { email, password }) };
}
const good = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 300)); return r.body; };

let owner; let jp; let carlos; let plain;
before(async () => {
  if (process.env.TEST_DATABASE_URL) { store = await getStore(); await store.migrate(); await store.query('TRUNCATE crm_prospects, crm_events, crm_pitches, crm_emails, crm_signatures, crm_mailboxes, crm_suppressed, crm_settings, portal_operators, portal_clients CASCADE'); }
  else { store = await MemoryStore.create(); _setStoreForTests(store); }
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  owner = browser(); good(await owner.login('team@accessrank.test', 'admin-password-for-tests'));
  const make = async (name, email, role) => { const { password } = good(await owner.call('POST', '/api/portal/operators', { name, email, role }), 201); const b = browser(); good(await b.login(email, password)); return b; };
  jp = await make('JP Lincoln', JP, 'master'); carlos = await make('Carlos Marruffo', 'carlos.m@else.test', 'master'); plain = await make('Plain Operator', 'op@else.test', 'operator');
});
after(async () => { await new Promise((r) => server.close(r)); if (store.close) await store.close(); });

const connect = async (b, mailbox, as = mailbox) => {
  outlook.signedInAs = as; const start = await b.get(`/mailbox/connect?mailbox=${encodeURIComponent(mailbox)}`); assert.equal(start.status, 303);
  const to = new URL(start.headers.get('location')); assert.equal(to.hostname, 'login.microsoftonline.com'); assert.match(to.searchParams.get('scope'), /Mail\.Send/);
  return { to, back: (who = b) => who.get(`/mailbox/callback?code=abc&state=${encodeURIComponent(to.searchParams.get('state'))}`) };
};
const add = async (b, over) => good(await b.post('', { company: 'Real Store', website: 'realstore.com', contactName: 'Pat Lee', email: 'pat@realstore.com', owner: JP, ...over })).prospect;
const find = async (id) => good(await jp.get(`/${id}`));

test('only master operators can open it', async () => {
  const anon = browser();
  assert.equal((await anon.page('/portal/prospects')).status, 302); assert.equal((await anon.get()).status, 401);
  assert.equal((await plain.page('/portal/prospects')).headers.get('location'), '/portal/approvals');
  for (const [m, p] of [['get', ''], ['get', '/export.csv'], ['post', '/sample'], ['post', '/ai/intro'], ['get', '/mailbox/connect?mailbox=jp@accessrank.ai']]) assert.equal((await plain[m](p)).status, 404, p);
  assert.equal((await jp.page('/portal/prospects')).status, 200);
});

test('the sample list loads once, is shared, and can never be emailed', async () => {
  assert.equal(good(await jp.post('/sample')).result.added, 12); assert.equal(good(await jp.post('/sample')).result.duplicates, 12);
  const o = good(await carlos.get()); assert.equal(o.prospects.length, 12); assert.equal(o.me.mailbox, CARLOS, 'matched by name when the login email differs');
  assert.ok(o.prospects.some((p) => p.owner === JP) && o.prospects.some((p) => p.owner === CARLOS));
  assert.equal(o.pitches.filter((p) => p.kind === 'pitch').length, 3);
  const p = o.prospects.find((x) => x.company === 'Bramble Bay Preserves'); const email = good(await jp.post(`/${p.id}/draft`, { pitchId: o.pitches[0].id, mailbox: JP })).email;
  assert.match(email.body, /^Hi Nora,/); assert.match(email.body, /Best,\nJP$/); assert.doesNotMatch(email.body, /\{\{/);
  assert.match((await jp.post(`/emails/${email.id}/send`)).body.error, /sample prospect/);
  const north = o.prospects.filter((x) => x.company === 'Northfork Trail Snacks'); assert.equal((await find(north[0].id)).others.length, 1);
  assert.equal(good(await jp.del('/sample')).removed, 12); assert.equal(good(await jp.get()).prospects.length, 0);
});

test('CSV import: headers matched, repeats skipped, bad rows reported; export is safe to open in Excel', async () => {
  const csv = '﻿Brand,URL,First Name,Last Name,E-mail,Notes,Owner\r\n"Acme, Inc.",acme-foods.com,Ann,"O""Neil",ann@acme-foods.com,"line one\nline two",Carlos\r\nAcme again,acme-foods.com,Ann,ONeil,ANN@acme-foods.com,,\r\nBad,bad.com,Bo,,not-an-email,,\r\n=HYPERLINK(1),evil.com,Eve,,eve@evil.com,,\r\n';
  const r = good(await jp.upload(`/import?name=list.csv&owner=${JP}`, csv.replace('E-mail', 'Email'))).result;
  assert.deepEqual([r.added, r.duplicates, r.skipped.length], [2, 1, 1]); assert.match(r.skipped[0], /Row 4/);
  const acme = good(await jp.get()).prospects.find((p) => p.company === 'Acme, Inc.'); assert.deepEqual([acme.contactName, acme.owner, acme.website, acme.background], ['Ann O"Neil', CARLOS, 'https://acme-foods.com', 'line one\nline two']);
  const out = (await jp.get('/export.csv')).body; assert.ok(out.includes('"\'=HYPERLINK(1)"')); assert.ok(out.includes('"Acme, Inc."'));
  assert.equal((await jp.upload('/import?name=x.csv', 'a,b\n1,2')).status, 400); assert.equal((await jp.upload('/import?name=x.xlsx', 'PK\u0003\u0004zz')).status, 415);
  await jp.post('/bulk-delete', { ids: good(await jp.get()).prospects.map((p) => p.id) });
});

test('notes, calls, next step and stage keep the record and the last contact date', async () => {
  const p = await add(jp, { company: 'Notes Co', email: 'n@notesco.com', website: 'notesco.com' });
  good(await carlos.post(`/${p.id}/notes`, { kind: 'note', detail: 'Met at Expo West.' })); assert.equal((await find(p.id)).prospect.lastContactAt, null, 'a note to ourselves is not contact');
  good(await carlos.post(`/${p.id}/notes`, { kind: 'call', detail: 'Left a message.', on: '2026-12-01' }));
  let d = await find(p.id); assert.equal(d.prospect.lastContactBy, 'Carlos Marruffo'); assert.ok(d.prospect.lastContactAt.startsWith('2026-12-01'));
  good(await jp.put(`/${p.id}`, { nextStep: 'Send results', nextStepOn: '2027-01-20', stage: 'hot' })); d = await find(p.id); assert.deepEqual([d.prospect.nextStepOn, d.prospect.stage], ['2027-01-20', 'hot']);
  const note = d.events.find((e) => e.kind === 'note'); good(await jp.put(`/notes/${note.id}`, { detail: 'Met at Expo East.' })); good(await jp.del(`/notes/${d.events.find((e) => e.kind === 'call').id}`));
  d = await find(p.id); assert.ok(d.events.some((e) => e.detail === 'Met at Expo East.' && e.edited)); assert.ok(!d.events.some((e) => e.kind === 'call'));
  assert.equal((await jp.put(`/notes/${d.events.find((e) => e.kind === 'stage').id}`, { detail: 'x' })).status, 404, 'history lines can’t be edited');
  assert.equal((await jp.post('', { company: 'Twin', email: 'N@notesco.com' })).status, 409);
});

test('pitches and signatures: edited by either person, rendered safely', async () => {
  const made = good(await carlos.post('/pitches', { name: 'Mine', kind: 'pitch', subject: 'Hi {{company}}', body: 'Hi {{first_name}},\n\n**Bold** <script>alert(1)</script> [ok](https://accessrank.ai) [bad](javascript:alert(1))\n\n- one\n- two', owner: CARLOS })).pitch;
  good(await jp.put(`/pitches/${made.id}`, { ...made, name: 'Ours', owner: '' }));
  good(await jp.put(`/signatures/${CARLOS}`, { name: 'Carlos <b>M</b>', title: 'CTO', email: CARLOS, website: 'accessrank.ai', logo: 'no' }));
  assert.equal((await jp.put('/signatures/someone@else.com', { name: 'x' })).status, 400); assert.equal((await jp.put(`/signatures/${JP}`, { name: 'x', website: 'javascript:alert(1)' })).status, 400);
  const r = good(await jp.post('/render', { subject: made.subject, body: made.body, mailbox: CARLOS }));
  assert.equal(r.subject, 'Hi Bramble Bay Preserves'); assert.match(r.html, /<strong>Bold<\/strong>/); assert.match(r.html, /<li[^>]*>one<\/li>/); assert.doesNotMatch(r.html, /<script|href="javascript/i); assert.match(r.html, /Carlos &lt;b&gt;/); assert.match(r.html, /reply with the word stop/);
  const pv = await jp.post('/preview', { body: 'x', mailbox: JP }); assert.match(pv.headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
  good(await jp.del(`/pitches/${made.id}`));
});

test('connecting a mailbox: only your own Microsoft account, only from your own session', async () => {
  let c = await connect(jp, JP, 'someone@else.com'); assert.match((await c.back()).headers.get('location'), /mailbox=wrong_account/);
  c = await connect(jp, JP); assert.match((await c.back(carlos)).headers.get('location'), /mailbox=expired/, 'another session can’t finish it');
  assert.match((await jp.get('/mailbox/callback?code=abc&state=forged')).headers.get('location'), /mailbox=expired/);
  assert.match((await jp.get(`/mailbox/callback?error=access_denied&error_description=AADSTS90094&state=${encodeURIComponent(c.to.searchParams.get('state'))}`)).headers.get('location'), /mailbox=admin/);
  assert.match((await c.back()).headers.get('location'), /mailbox=connected#setup$/);
  const box = await crmRepo(store).getKey('mailboxes', JP); assert.ok(!box.tokens.includes('rt:')); assert.ok(!Buffer.from(box.tokens, 'base64url').toString('latin1').includes('rt:'), 'the token is encrypted at rest');
  const o = good(await carlos.get()); assert.equal(o.mailboxes[0].connected, true); assert.equal(o.mailboxes[0].mine, false); assert.ok(!JSON.stringify(o).includes(box.tokens)); assert.equal((await carlos.post('/mailbox/disconnect', { mailbox: JP })).status, 403);
});

test('sending: gaps stop it, only the mailbox’s owner can, and it goes out once', async () => {
  const p = await add(jp, {}); const e = good(await carlos.post(`/${p.id}/draft`, { mailbox: JP })).email;
  good(await carlos.put(`/emails/${e.id}`, { subject: 'Hello', body: 'Hi Pat,\n\n[ADD FACT: their score]' })); assert.match((await jp.post(`/emails/${e.id}/send`)).body.error, /Fill in or remove \[ADD FACT/);
  good(await carlos.put(`/emails/${e.id}`, { body: 'Hi Pat,\n\nSee [our site](https://accessrank.ai).' }));
  const no = await carlos.post(`/emails/${e.id}/send`); assert.equal(no.status, 403); assert.match(no.body.error, /Only JP can send/);
  outlook.failNextSend = true; assert.equal((await jp.post(`/emails/${e.id}/send`)).status, 502); assert.match((await find(p.id)).emails[0].error, /mailbox is full/);
  const two = await Promise.all([jp.post(`/emails/${e.id}/send`), jp.post(`/emails/${e.id}/send`)]); assert.deepEqual(two.map((r) => r.status).sort(), [200, 409]);
  const out = outlook.sent.filter((m) => !m.test); assert.equal(out.length, 1); assert.equal(out[0].toRecipients[0].emailAddress.address, 'pat@realstore.com'); assert.match(out[0].body.content, /JP Lincoln/);
  const d = await find(p.id); assert.deepEqual([d.prospect.stage, d.prospect.tries, d.prospect.lastContactBy], ['pitched', 1, 'JP Lincoln']); assert.ok(d.prospect.followUpAt);
});

test('Send goes out at once, at any hour and past the guide; nothing else ever sends', async () => {
  const p = await add(jp, { company: 'Queue Co', email: 'q@queueco.com', website: 'queueco.com' }); const e = good(await jp.post(`/${p.id}/draft`, { mailbox: JP })).email; good(await jp.put(`/emails/${e.id}`, { subject: 'S', body: 'Body' }));
  // One approved under the old queue is an ordinary draft now, and the scheduler leaves it alone even in office hours.
  await crmRepo(store).update('emails', e.id, { status: 'queued' }); const before = outlook.sent.length;
  assert.equal(good(await jp.get()).outbox.find((x) => x.id === e.id).status, 'draft'); await graph.tick(store, OFFICE_HOURS); assert.equal(outlook.sent.length, before);
  assert.equal((await jp.post(`/emails/${e.id}/approve`)).status, 404);
  good(await jp.put('/settings', { daily: 1, weekly: 1 })); good(await jp.post(`/emails/${e.id}/send`)); assert.equal(outlook.sent.length, before + 1); assert.equal((await find(p.id)).emails[0].status, 'sent');
  const pace = good(await jp.get()).pace[JP]; assert.ok(pace.today >= 1 && pace.daily === 1); good(await jp.put('/settings', { daily: 20, weekly: 70 }));
});

test('a follow-up is drafted when due, joins the thread, and is never sent on its own', async () => {
  const p = (await jp.get()).body.prospects.find((x) => x.company === 'Real Store'); await crmRepo(store).update('prospects', p.id, { follow_up_at: new Date('2026-12-01') });
  const before = outlook.sent.length; await graph.tick(store, OFFICE_HOURS); let d = await find(p.id); const f = d.emails.find((e) => e.kind === 'followup');
  assert.equal(f.status, 'draft'); assert.equal(f.subject, 'Re: Hello'); assert.match(f.body, /someone else at Real Store/); assert.equal(outlook.sent.length, before);
  good(await jp.post(`/emails/${f.id}/send`)); const m = outlook.sent.at(-1); assert.equal(m.toRecipients[0].emailAddress.address, 'pat@realstore.com', 'not back to ourselves'); assert.match(m.body.content, /quoted/); assert.equal(m.conversationId, outlook.sent.find((x) => x.subject === 'Hello').conversationId);
  d = await find(p.id); assert.equal(d.prospect.tries, 2); await crmRepo(store).update('prospects', p.id, { tries: 3, follow_up_at: new Date('2026-12-01') }); await crm.runFollowUps(store, OFFICE_HOURS); assert.equal((await find(p.id)).prospect.stage, 'no_response');
});

test('replies: only prospects’ mail is read and filed; a reply cancels what was queued', async () => {
  const p = (await jp.get()).body.prospects.find((x) => x.company === 'Real Store'); const thread = outlook.sent.find((x) => x.subject === 'Hello').conversationId;
  const priv = arrives(JP, 'friend@personal.com', 'Dinner', 'private words'); arrives(JP, 'assistant@realstore.com', 'Re: Hello', 'Pat asked me to set up a call.', { conversationId: thread, name: 'Sam Assistant' });
  const draft = good(await jp.post(`/${p.id}/draft`, { mailbox: JP })).email; good(await jp.put(`/emails/${draft.id}`, { subject: 'again', body: 'again' })); await crmRepo(store).update('emails', draft.id, { status: 'queued' });
  outlook.calls.length = 0; assert.equal(good(await jp.post('/mailbox/check')).filed >= 1, true); assert.ok(!outlook.calls.some((c) => c.path.includes(priv)), 'a stranger’s message is never opened');
  const o = good(await carlos.get()); const r = o.replies.find((e) => e.fromEmail === 'assistant@realstore.com'); assert.equal(r.body, 'Pat asked me to set up a call.'); assert.equal(r.readAt, null); assert.ok(!JSON.stringify(o).includes('private words'));
  const d = await find(p.id); assert.equal(d.prospect.stage, 'talking'); assert.equal(d.prospect.followUpAt, null); assert.equal(d.emails.find((e) => e.id === draft.id).status, 'draft', 'taken back out of the queue');
  assert.equal(good(await jp.post('/mailbox/check')).filed, 0, 'filed once');
  const reply = good(await jp.post(`/emails/${r.id}/reply`)).email; assert.deepEqual([reply.toEmail, reply.subject], ['assistant@realstore.com', 'Re: Hello']); good(await jp.put(`/emails/${reply.id}`, { body: 'Hi Sam,\n\nTuesday works.' })); good(await jp.post(`/emails/${reply.id}/send`)); assert.doesNotMatch(outlook.sent.at(-1).body.content, /word stop/);
});

test('email sent from Outlook itself counts as contact, and an out-of-office doesn’t count as a reply', async () => {
  const p = await add(jp, { company: 'Outlook Co', email: 'o@outlookco.com', website: 'outlookco.com' }); arrives(JP, JP, 'Direct note', 'hi', { toRecipients: [{ emailAddress: { address: 'O@outlookco.com' } }] });
  await graph.syncMailbox(store, JP); let d = await find(p.id); assert.deepEqual([d.prospect.stage, d.prospect.tries, d.prospect.lastContactHow], ['pitched', 1, 'Email from Outlook']);
  arrives(JP, 'o@outlookco.com', 'Automatic reply: Direct note', 'I am away.'); await graph.syncMailbox(store, JP); d = await find(p.id); assert.equal(d.prospect.stage, 'pitched'); assert.ok(d.prospect.followUpAt);
});

test('“stop” ends all email to that address for good, even after a re-import', async () => {
  const p = (await jp.get()).body.prospects.find((x) => x.company === 'Queue Co'); arrives(JP, 'q@queueco.com', 'Re: S', 'Stop.\n\nOn Wed, JP wrote:\n> hello'); await graph.syncMailbox(store, JP);
  const d = await find(p.id); assert.equal(d.prospect.doNotContact, true); assert.equal(d.prospect.stage, 'not_now'); assert.equal((await carlos.post(`/${p.id}/draft`, { mailbox: CARLOS })).status, 409);
  await jp.post('/bulk-delete', { ids: [p.id] }); const r = good(await carlos.upload('/import?name=b.csv', 'Company,Email\nQueue Co,q@queueco.com')).result; assert.equal(r.stopped, 1); assert.ok((await jp.get()).body.prospects.find((x) => x.email === 'q@queueco.com').doNotContact);
  // Our own footer, quoted back in an ordinary answer, must not read as a request to stop.
  const k = await add(jp, { company: 'Keen Co', email: 'k@keenco.com', website: 'keenco.com' }); arrives(JP, 'k@keenco.com', 'Re: Hi', 'Yes please, call me.\n\nOn Tue, Jan 5, 2027 at 9:00 AM JP Lincoln <jp@accessrank.ai> wrote:\n> reply with the word stop'); await graph.syncMailbox(store, JP); assert.equal((await find(k.id)).prospect.doNotContact, false);
});

test('the Sent tab lists what went out, newest first, and never drafts or incoming mail', async () => {
  const p = await add(jp, { company: 'Sent Co', email: 's@sentco.com', website: 'sentco.com' }); const e = good(await jp.post(`/${p.id}/draft`, { mailbox: JP })).email; good(await jp.put(`/emails/${e.id}`, { subject: 'Newest', body: 'Hi' }));
  assert.ok(!good(await jp.get()).sent.some((x) => x.id === e.id), 'a draft isn’t sent'); good(await jp.post(`/emails/${e.id}/send`));
  const o = good(await carlos.get()); assert.equal(o.sent[0].id, e.id); assert.deepEqual([o.sent[0].toEmail, o.sent[0].via], ['s@sentco.com', 'portal']); assert.ok(!o.outbox.some((x) => x.id === e.id));
  assert.ok(o.sent.every((x) => x.direction === 'out' && x.status === 'sent')); assert.deepEqual(o.sent.map((x) => x.sentAt), o.sent.map((x) => x.sentAt).sort().reverse());
});

test('a mailbox Microsoft has signed out asks to be reconnected, and its drafts stay put', async () => {
  graph._setGraphFetchForTests(async () => json({ error: 'invalid_grant' }, 400));
  const p = await add(jp, { company: 'Held Co', email: 'h@heldco.com', website: 'heldco.com' }); const e = good(await jp.post(`/${p.id}/draft`, { mailbox: JP })).email; good(await jp.put(`/emails/${e.id}`, { subject: 'S', body: 'B' }));
  await graph.tick(store, OFFICE_HOURS); assert.match(good(await jp.get()).mailboxes[0].error, /new sign-in/); assert.equal((await find(p.id)).emails[0].status, 'draft');
});

test('Claude: suggestions only, given the facts, and drafts for several at once', async () => {
  const p = await add(jp, { company: 'Intro Co', email: 'i@introco.com', website: '', background: 'Launched a variety pack.' }); const i = good(await jp.post('/ai/intro', { prospectId: p.id, mailbox: JP, body: 'Hi' })); assert.equal(i.intro, 'Your variety pack caught my eye.');
  const asked = claude.asked.at(-1); assert.match(asked.messages[0].content, /Launched a variety pack/); assert.match(asked.system, /Never invent/); assert.equal((await find(p.id)).emails.length, 0, 'nothing is saved by asking');
  const pitch = good(await jp.get()).pitches.find((x) => x.kind === 'pitch'); const r = good(await jp.post('/bulk-draft', { ids: [p.id], pitchId: pitch.id, mailbox: CARLOS, intros: true })).result; assert.equal(r.drafted, 1);
  const body = (await find(p.id)).emails[0].body; assert.match(body, /^Hi Pat,\n\nYour variety pack caught my eye\.\n\nI’m Carlos Marruffo, co-founder of/);
  assert.equal((await jp.post('/ai/rewrite', { subject: 's', body: 'b', direction: '' })).status, 400); claude.answer = { body: 'Shorter.' }; assert.deepEqual(good(await jp.post('/ai/rewrite', { subject: 'Keep', body: 'b', direction: 'shorter', target: 'body', mailbox: JP })), { ok: true, subject: 'Keep', body: 'Shorter.' });
});

test('sent by hand from Outlook is recorded without a connected mailbox', async () => {
  const p = (await jp.get()).body.prospects.find((x) => x.company === 'Intro Co'); const e = (await find(p.id)).emails[0]; assert.equal(e.mailbox, CARLOS); assert.match((await carlos.post(`/emails/${e.id}/send`)).body.error, /Fill in or remove \{\{website\}\}/); good(await carlos.put(`/emails/${e.id}`, { subject: 'Hello', body: 'Hi Pat' })); assert.match((await carlos.post(`/emails/${e.id}/send`)).body.error, /isn’t connected/);
  good(await carlos.post(`/emails/${e.id}/mark-sent`)); const d = await find(p.id); assert.deepEqual([d.prospect.stage, d.prospect.lastContactBy, d.emails[0].via], ['pitched', 'Carlos Marruffo', 'hand']); assert.equal((await carlos.post(`/emails/${e.id}/mark-sent`)).status, 409);
});
