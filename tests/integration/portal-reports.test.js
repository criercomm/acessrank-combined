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

test('product text: the client corrects values in the report and the corrections reach the team as a list', async () => {
  const team = browser();
  await team.post('/api/portal/login', { email: 'team@accessrank.test', password: 'admin-password-for-tests' });
  const client = (await team.post('/api/portal/admin/clients', { name: 'Tin & Tide' })).body.client;
  const login = (await team.post(`/api/portal/admin/clients/${client.id}/logins`, { name: 'Sam Tide', email: 'sam@tintide.test' })).body;
  const started = (await team.raw('POST', `${B}/drafts`, { clientId: client.id, title: 'Tin & Tide: Nutrition Text Review', data: {} })).body.draft;
  const data = {
    kind: 'nutrition', intro: 'Please check the text for each product.',
    panels: [
      { product: 'Smoked  Trout "Classic"', serving_size: '1 can (120g)', servings: '1', calories: '230', photo: 'https://cdn.example.com/label.jpg', note: 'Label prints 40g.\nWe show 40mg.',
        rows: [{ label: 'Total Fat', amount: '17g', dv: '22%', bold: true }, { label: 'Sodium', amount: '340mg', dv: '15%', bold: true }, { label: 'Sodium', amount: '1mg', dv: '', indent: 9 }],
        ingredients: 'Trout, Water,\n  Salt <b>', contains: 'Fish (Trout)' },
      { product: 'Plain Sardines', rows: [], photo: 'javascript:alert(1)', image: { src: PNG, alt: '' } },
      { product: 'Odd Picture', rows: [], image: { src: 'https://evil.example/x.png' } },
      { product: '', rows: [{ label: 'x', amount: '1g' }] },
    ],
  };
  const saved = (await team.raw('PUT', `${B}/drafts/${started.id}`, { title: started.title, data })).body.draft;
  assert.deepEqual(saved.problems, []);
  assert.deepEqual(saved.data.panels.map((p) => [p.key, p.product, p.rows.length, p.photo]), [['p1', 'Smoked Trout "Classic"', 3, 'https://cdn.example.com/label.jpg'], ['p2', 'Plain Sardines', 0, ''], ['p3', 'Odd Picture', 0, '']]);
  assert.deepEqual(saved.data.panels[0].rows.map((r) => [r.label, r.indent]), [['Total Fat', 0], ['Sodium', 0], ['Sodium (2)', 2]]);
  assert.equal(saved.data.panels[0].ingredients, 'Trout, Water, Salt <b>');
  assert.equal(saved.data.panels[0].servingSize, '1 can (120g)');
  assert.equal(saved.data.kind, 'nutrition');

  // A label photo is kept only as embedded picture data, and shown above the boxes.
  assert.deepEqual(saved.data.panels.map((p) => !!p.image), [false, true, false]);
  // The photo address in this test can't be reached, so no picture is added and nothing breaks.
  const tried = (await team.post(`${B}/drafts/${started.id}/photos`, {})).body;
  assert.equal(tried.ok, true);
  assert.equal(tried.added, 0);
  assert.deepEqual(tried.missing, ['Smoked Trout "Classic"', 'Odd Picture']);

  // No approved panels for that store: nothing is added, and the draft is untouched.
  assert.equal((await team.post(`${B}/drafts/${started.id}/nutrition`, { store: 'https://nowhere.example' })).body.code, 'nothing');

  const preview = await team.get(`/portal/report-preview/${saved.id}`);
  assert.equal(preview.status, 200);
  assert.match(preview.body, /<details class="panel" open data-item="p1" data-kind="panel" data-title="Smoked Trout &quot;Classic&quot;"/);
  assert.match(preview.body, /<a href="#h-p2">Plain Sardines<\/a>/);
  // A product with a question from us starts opened and comes first; one without starts closed.
  assert.match(preview.body, /<details class="panel" data-item="p2" data-kind="panel"/);
  assert.match(preview.body, /One product has something we need you to check/);
  assert.ok(preview.body.indexOf('data-item="p1"') < preview.body.indexOf('data-item="p2"'));
  assert.match(preview.body, /data-field="Sodium amount" data-orig="340mg" value="340mg"/);
  assert.match(preview.body, /data-field="Ingredients" data-orig="Trout, Water, Salt &lt;b&gt;">Trout, Water, Salt &lt;b&gt;<\/textarea>/);
  assert.match(preview.body, /<b>Please check:<\/b> Label prints 40g\.<br>We show 40mg\./);
  assert.match(preview.body, /href="https:\/\/cdn\.example\.com\/label\.jpg" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(preview.body, /javascript:/);
  assert.match(preview.body, /<figure class="label"><img src="data:image\/png;base64,[^"]+" alt="Photo of the label for Plain Sardines">/);
  assert.doesNotMatch(preview.body, /evil\.example/);
  const csp = preview.headers.get('content-security-policy');
  assert.equal(inlineHashes(preview.body).script.length, 1);
  for (const hash of inlineHashes(preview.body).script) assert.ok(csp.includes(hash));

  const published = (await team.post(`${B}/drafts/${saved.id}/publish`, { confirmed: true })).body;
  const person = browser();
  await person.post('/api/portal/login', { email: 'sam@tintide.test', password: login.password });
  const comment = 'Corrections:\nSodium amount: \u201c340mg\u201d \u2192 \u201c350mg\u201d\nNote: New label from March.';
  const answered = await person.post(`/api/portal/reports/${published.report.id}/approvals`, { name: 'Sam Tide', items: [
    { key: 'p1', title: 'Smoked Trout "Classic"', decision: 'changes', choice: '', comment },
    { key: 'p2', title: 'Plain Sardines', decision: 'approve', choice: '', comment: '' },
  ] });
  assert.equal(answered.status, 201);
  const seen = (await team.get(`/api/portal/reports/${published.report.id}/approvals`)).body.items;
  assert.deepEqual(seen.map((a) => [a.key, a.decision, a.comment]).sort(), [['p1', 'changes', comment], ['p2', 'approve', '']]);
});
