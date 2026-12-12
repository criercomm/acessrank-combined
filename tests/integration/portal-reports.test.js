import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * The approval report builder (/portal/reports, /api/portal/report-builder): team only. A draft is written as
 * structured content, previewed, and published into a client's portal, where the client answers it through
 * the same approvals API as a hand-written report.
 */

process.env.NODE_ENV = 'test';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.PORTAL_ADMIN_EMAIL = 'Team@Accessrank.test';
process.env.PORTAL_ADMIN_PASSWORD = 'admin-password-for-tests';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_PORTAL_LOGIN_BURST_PER_MIN = '5000';

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
const { SESSION_COOKIE } = await import('../../server/lib/portal.js');
const { inlineHashes } = await import('../../server/lib/reportCsp.js');

let server; let base;
before(async () => {
  _setStoreForTests(await MemoryStore.create());
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

function browser() {
  let cookie = '';
  const call = async (method, pathname, json, raw) => {
    const res = await fetch(base + pathname, {
      method, redirect: 'manual',
      headers: { 'X-Forwarded-For': '203.0.113.52', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair;
    }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, j) => call('POST', p, j ?? {}), raw: (m, p, j) => call(m, p, j, true), del: (p) => call('DELETE', p) };
}
// A 1x1 PNG, as a picture an operator might attach.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const B = '/api/portal/report-builder';

test('signed out, and a client login, get nothing', async () => {
  const anon = browser();
  assert.equal((await anon.get('/portal/reports')).status, 302);
  assert.equal((await anon.get(B)).status, 401);
  assert.equal((await anon.get('/portal/report-preview/00000000-0000-4000-8000-000000000000')).status, 302);
});

test('the team writes, previews and publishes a report; the client answers it', async () => {
  const team = browser();
  assert.equal((await team.post('/api/portal/login', { email: 'team@accessrank.test', password: 'admin-password-for-tests' })).status, 200);
  assert.equal((await team.get('/portal/reports')).status, 200);
  const client = (await team.post('/api/portal/admin/clients', { name: 'Harbor & Pine <Foods>' })).body.client;
  const login = (await team.post(`/api/portal/admin/clients/${client.id}/logins`, { name: "Jordan Rivera", email: "jordan@harborpine.test" })).body;

  const home = (await team.get(B)).body;
  assert.ok(home.clients.some((c) => c.id === client.id));
  assert.equal((await team.raw('POST', `${B}/drafts`, { clientId: client.id, title: '' })).body.code, 'title_required');
  const started = (await team.raw('POST', `${B}/drafts`, { clientId: client.id, title: 'Harbor & Pine: Status Update and Approvals', data: {} })).body.draft;
  assert.equal(started.status, 'draft');
  assert.ok(started.problems.length > 0);

  // Not ready: no opening section yet.
  assert.equal((await team.post(`${B}/drafts/${started.id}/publish`, { confirmed: true })).body.code, 'not_ready');

  const data = {
    date: '2026-12-12', intro: 'The first fixes are done.\n\nTwo decisions are waiting on you.',
    live: [{ change: 'Image descriptions', meaning: 'All product photos now have written descriptions.' }],
    draft: [{ change: 'Keyboard outline', meaning: 'A visible outline shows where the keyboard is.' }],
    decisions: [
      { title: 'Approve a visible keyboard outline <script>alert(1)</script>', why: 'Shoppers who use a keyboard need to see where they are.', kind: 'approve',
        before: { src: PNG, alt: 'Button with no outline' }, beforeNote: 'No outline today.', after: { src: PNG, alt: 'Button with a dark outline' }, afterNote: 'A dark outline.' },
      { title: 'Choose how to handle the slideshow', why: 'Moving content needs a way to stop it.', kind: 'choice', options: ['Add a pause button', 'Turn off auto-rotation'],
        before: { src: 'https://evil.example/x.png', alt: 'x' } },
    ],
    notice: ['A dark outline when using the Tab key.'], next: ['We publish once you approve.'],
    extra: 'dropped',
  };
  const saved = (await team.raw('PUT', `${B}/drafts/${started.id}`, { title: started.title, data })).body.draft;
  assert.deepEqual(saved.problems, []);
  assert.deepEqual(saved.data.decisions.map((d) => [d.key, d.kind, d.options.length, !!d.before, !!d.after]), [['d1', 'approve', 0, true, true], ['d2', 'choice', 2, false, false]]);
  assert.equal(saved.data.extra, undefined);

  // The preview is the page the client will get, with a policy that allows only its own script and style.
  const preview = await team.get(`/portal/report-preview/${saved.id}`);
  assert.equal(preview.status, 200);
  assert.match(preview.body, /Preview\. The client has not seen this/);
  assert.ok(preview.body.includes(client.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')));
  assert.match(preview.body, /Approve a visible keyboard outline &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(preview.body, /evil\.example/);
  const csp = preview.headers.get('content-security-policy');
  for (const hash of inlineHashes(preview.body).script) assert.ok(csp.includes(hash));
  assert.equal(inlineHashes(preview.body).script.length, 1);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);

  // Publishing needs the confirmation, then puts it in the client's portal and locks the draft.
  assert.equal((await team.post(`${B}/drafts/${saved.id}/publish`, {})).body.code, 'confirm_required');
  const published = (await team.post(`${B}/drafts/${saved.id}/publish`, { confirmed: true })).body;
  assert.equal(published.draft.status, 'published');
  assert.equal((await team.raw('PUT', `${B}/drafts/${saved.id}`, { title: 'x y', data })).body.code, 'published');
  assert.equal((await team.del(`${B}/drafts/${saved.id}`)).body.code, 'published');

  // The client sees it, answers both decisions, and the answers are recorded under the builder's keys.
  const person = browser();
  assert.equal((await person.post('/api/portal/login', { email: 'jordan@harborpine.test', password: login.password })).status, 200);
  assert.equal((await person.get(B)).status, 404);
  assert.equal((await person.get(`/portal/report-preview/${saved.id}`)).status, 404);
  const reports = (await person.get('/api/portal/reports')).body.reports;
  assert.equal(reports[0].id, published.report.id);
  const page = await person.get(`/portal/report/${published.report.id}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /data-item="d1"/);
  assert.match(page.body, /Turn off auto-rotation/);
  const answered = await person.post(`/api/portal/reports/${published.report.id}/approvals`, { name: 'Jordan Pine', items: [
    { key: 'd1', title: 'Approve a visible keyboard outline', decision: 'approve', choice: '', comment: '' },
    { key: 'd2', title: 'Choose how to handle the slideshow', decision: 'approve', choice: 'Add a pause button', comment: 'Keep it subtle.' },
  ] });
  assert.equal(answered.status, 201);
  assert.equal(answered.body.saved, 2);
  const seen = (await team.get(`/api/portal/reports/${published.report.id}/approvals`)).body.items;
  assert.deepEqual(seen.map((a) => [a.key, a.decision, a.choice]).sort(), [['d1', 'approve', ''], ['d2', 'approve', 'Add a pause button']]);
});
