import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The Blog tab for clients: write or have AI draft, check, approve. Nothing leaves the portal before the client
 * approves it, no client reaches another's posts, a store that refuses never loses an approval, and a draft's photo
 * is never public.
 */

process.env.NODE_ENV = 'test';
process.env.SCAN_ALLOW_PRIVATE = '1';
process.env.IP_HASH_SALT = 'test-salt-that-is-long-enough-to-be-valid-32';
process.env.PORTAL_ADMIN_EMAIL = 'Team@Accessrank.test';
process.env.PORTAL_ADMIN_PASSWORD = 'admin-password-for-tests';
process.env.LIMIT_API_BURST_PER_MIN = '5000';
process.env.LIMIT_PORTAL_LOGIN_BURST_PER_MIN = '5000';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
process.env.CLIENT_BLOG_SHOPIFY = JSON.stringify({ 'other.test': { shop: 'other.myshopify.com', token: 'shpat_x', blog: 'news' } });

const app = (await import('../../server/app.js')).default;
const { MemoryStore, _setStoreForTests } = await import('../../server/lib/store.js');
const { SESSION_COOKIE, createClient, createLogin } = await import('../../server/lib/portal.js');
const { nutritionRepo } = await import('../../server/lib/nutrition-store.js');
const { labelRepo } = await import('../../server/lib/label-changes.js');
const { watchWords, articleHtml, _setBlogFetchForTests } = await import('../../server/lib/client-blog.js');
const { _setClientBlogAiFetchForTests } = await import('../../server/lib/client-blog-ai.js');
const { _setTransportForTests } = await import('../../server/lib/email.js');
const PHOTO = `data:image/jpeg;base64,${fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'nutrition', 'label-vertical.jpg')).toString('base64')}`;
const LONG = 'Warm the sauce slowly while the pasta cooks, then loosen it with a little of the cooking water. '.repeat(4);
const LABEL = { servingSize: '1/2 cup (125g)', servingsPerContainer: '5', calories: 70, ingredients: 'Roasted Tomatoes, Olive Oil, Sea Salt', contains: '', nutrients: [{ key: 'sodium', amount: 320, unit: 'mg', lessThan: false, dailyValue: 14 }] };

let server; let base; let store; const clients = {}; const logins = {}; const mail = []; const asked = []; let answer = {}; const shop = []; let shopFails = false;
function browser() {
  let cookie = '';
  const call = async (method, pathname, json, raw) => {
    const res = await fetch(base + pathname, { method, redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.71', ...(cookie ? { Cookie: cookie } : {}), ...(json ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined });
    for (const set of res.headers.getSetCookie()) { const [pair] = set.split(';'); if (pair.startsWith(`${SESSION_COOKIE}=`)) cookie = pair.endsWith('=') ? '' : pair; }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() };
  };
  return { get: (p) => call('GET', p), post: (p, j) => call('POST', p, j ?? {}), raw: (p, j) => call('POST', p, j, true), put: (p, j) => call('PUT', p, j), del: (p) => call('DELETE', p) };
}
const as = async (email, password) => { const b = browser(); assert.equal((await b.post('/api/portal/login', { email, password })).status, 200); return b; };
const team = () => as('team@accessrank.test', 'admin-password-for-tests');
const client = (n) => as(logins[n].email, logins[n].password);
const B = '/api/portal/client-blog'; const T = '/api/portal/client-blog-team';
const ready = { title: 'A slow Sunday supper', summary: 'One jar and twenty minutes.', body: LONG, photoAlt: 'Pasta in a blue bowl', read: true, checked: true, stand: true };
async function approved(c, extra = {}) {
  const made = (await c.post(`${B}/posts`, ready)).body.post; await c.raw(`${B}/posts/${made.id}/photo`, { photo: PHOTO });
  return { id: made.id, res: await c.post(`${B}/posts/${made.id}/approve`, { ...ready, ...extra }) };
}

before(async () => {
  store = await MemoryStore.create(); _setStoreForTests(store);
  _setTransportForTests({ send: async (m) => { mail.push(m); return { id: 'x' }; } });
  _setClientBlogAiFetchForTests(async (_url, o) => { asked.push(JSON.parse(o.body)); return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'give_result', input: answer }] }), { status: 200 }); });
  _setBlogFetchForTests(async (url, o) => {
    const b = JSON.parse(o.body); shop.push({ url, ...b }); if (shopFails) return new Response('{}', { status: 403 });
    return new Response(JSON.stringify({ data: /articleCreate/.test(b.query) ? { articleCreate: { article: { id: 'a', handle: 'a-slow-sunday-supper' }, userErrors: [] } } : { blogs: { nodes: [{ id: 'gid://1', handle: 'recipes' }, { id: 'gid://2', handle: 'news' }] } } }), { status: 200 });
  });
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  for (const n of ['sauce', 'other', 'none']) { clients[n] = await createClient(store, `${n} foods`); const made = await createLogin(store, clients[n].id, { name: `${n} person`, email: `${n}@client.test` }); logins[n] = { email: `${n}@client.test`, password: made.password }; }
  const nutrition = nutritionRepo(store); const id = await nutrition.saveRead({ store: 'https://sauce.test', product: 'Roasted Tomato Sauce', handle: 'tomato', productUrl: 'https://sauce.test/products/tomato', imageUrl: 'https://sauce.test/a.jpg', position: 1, ocrConfidence: 90, read: {}, content: LABEL });
  await nutrition.setStatus(id, 'approved', 'Team'); await labelRepo(store).saveSettings(clients.sauce.id, { store: 'https://sauce.test', monthlyLimit: null, by: 'Team' });
});
after(async () => { _setTransportForTests(null); _setBlogFetchForTests(null); _setClientBlogAiFetchForTests(null); await new Promise((r) => server.close(r)); });

test('signed out, not switched on, and not for clients', async () => {
  const anon = browser(); assert.equal((await anon.get(B)).status, 401); assert.equal((await anon.get(T)).status, 401); assert.equal((await anon.get('/portal/client-blogs')).status, 302);
  const c = await client('sauce'); assert.deepEqual((await c.get(B)).body, { ok: true, enabled: false }); assert.equal((await c.post(`${B}/posts`, ready)).status, 404); assert.equal((await c.get(T)).status, 404); assert.equal((await c.get('/portal/client-blogs')).status, 302);
});

test('the team switches it on', async () => {
  const t = await team(); assert.equal((await t.get('/portal/client-blogs')).status, 200);
  assert.equal((await t.put(`${T}/clients/${clients.sauce.id}`, { brand: 'Sauce', siteUrl: 'nope' })).body.field, 'siteUrl');
  assert.equal((await t.put(`${T}/clients/${clients.sauce.id}`, { brand: 'Sauce', siteUrl: 'sauce.test', monthlyLimit: '2', about: 'Small-batch sauce.' })).status, 200);
  const on = await t.put(`${T}/clients/${clients.other.id}`, { brand: 'Other', siteUrl: 'https://other.test', monthlyLimit: '' });
  assert.deepEqual(on.body.on.map((c) => c.direct), [true, false]);
  const d = (await (await client('sauce')).get(B)).body; assert.equal(d.allowance.limit, 2); assert.deepEqual(d.products, [{ key: 'tomato', product: 'Roasted Tomato Sauce' }]);
  assert.equal((await t.post(`${B}/posts?as=${clients.sauce.id}`, ready)).body.code, 'client_only'); assert.equal((await t.get(`${B}?as=${clients.sauce.id}`)).body.readOnly, true);
});

test('AI writes a hidden draft from the approved label', async () => {
  const c = await client('sauce'); assert.equal((await c.post(`${B}/draft`, { topic: ' ' })).body.field, 'topic');
  assert.equal((await c.put(`${B}/sources`, { sources: [{ title: 'Bad', url: 'javascript:alert(1)' }] })).body.field, 'sources');
  assert.equal((await c.put(`${B}/sources`, { sources: [{ title: 'USDA', url: 'https://www.usda.gov/' }] })).status, 200);
  answer = { title: 'Supper', summary: 'Short.', body: `## Start\n\n${LONG}<script>x</script>`, headlines: ['One', 'Two', 'Three'] };
  const r = await c.post(`${B}/draft`, { topic: 'Sunday supper', products: ['tomato', 'made-up'], kind: 'recipe', headlines: true });
  assert.equal(r.status, 201); assert.equal(r.body.post.status, 'draft'); assert.equal(r.body.post.ai, true); assert.deepEqual(r.body.post.products, ['tomato']); assert.equal(r.body.headlines.length, 3);
  assert.ok(!r.body.post.bodyHtml.includes('<script')); assert.match(asked.at(-1).messages[0].content, /Roasted Tomatoes, Olive Oil, Sea Salt/); assert.match(asked.at(-1).messages[0].content, /Sodium 320mg/);
  answer = { claims: [{ claim: 'It has 320mg of sodium', support: 'label', where: 'Roasted Tomato Sauce' }, { claim: 'Made in Maine', support: 'odd' }] };
  const k = await c.post(`${B}/assist`, { action: 'check', title: 'T', body: 'A low-sodium, nut-free sauce. It boosts your immune system.', products: ['tomato'] });
  assert.deepEqual(k.body.claims.map((x) => x.support), ['label', 'none']); assert.equal(k.body.watch.length, 3);
  assert.equal((await c.post(`${B}/assist`, { action: 'rewrite', title: 'T', body: 'Hello' })).body.field, 'direction');
});

test('article and social warnings survive reopening, clear on correction and use no AI or allowance', async () => {
  const c = await client('sauce'); const t = await team();
  const before = [asked.length, mail.length, shop.length];
  const fields = { title: 'Soup', body: 'A **low sodium** soup.', social: 'Low sodium and made without peanuts.', products: ['tomato'] };
  const post = (await c.post(B + '/posts', fields)).body.post;
  const url = B + '/posts/' + post.id;
  assert.deepEqual(post.watch.map(w => [w.field, w.words]), [['article', 'low sodium'], ['social', 'Low sodium'], ['social', 'without peanuts']]);
  assert.deepEqual((await c.get(url)).body.post.watch, post.watch);
  const teamView = url + '?as=' + clients.sauce.id;
  assert.equal((await t.get(teamView)).body.post.social, fields.social);
  assert.equal((await t.put(teamView, fields)).status, 403);
  assert.deepEqual((await c.put(url, { ...fields, body: LONG, social: 'A quick dinner.' })).body.post.watch, []);
  assert.equal((await c.get(B)).body.allowance.used, 0);
  assert.deepEqual([asked.length, mail.length, shop.length], before);
});

test('AI checks social copy only on request and only suggests selected links', async () => {
  const c = await client('sauce');
  answer = { claims: [
    { field: 'social', claim: 'Made in Maine', support: 'source', where: 'USDA' },
    { field: 'social', claim: 'Organic', support: 'source', where: 'https://unlisted.test/' },
    { field: 'social', claim: 'No peanuts', support: 'label', where: 'Unselected' },
  ] };
  const social = 'Made in Maine. Organic. No peanuts.';
  const result = await c.post(B + '/assist', { action: 'check', social, sources: ['https://www.usda.gov/'] });
  assert.equal(result.status, 200);
  assert.ok(asked.at(-1).messages[0].content.includes(social));
  assert.deepEqual(result.body.claims.map(c => c.support), ['source', 'none', 'none']);
  assert.equal(result.body.claims[0].url, 'https://www.usda.gov/');
  assert.equal(result.body.claims[0].field, 'social');
  assert.ok(result.body.watch.every(w => w.field === 'social'));
  assert.equal(result.body.watch.length, 2);
  const unselected = await c.post(B + '/assist', { action: 'check', body: LONG, social });
  assert.ok(unselected.body.claims.every(c => c.support === 'none' && !c.url));
  answer = { items: ['Dinner'] };
  await c.post(B + '/assist', { action: 'headlines', body: LONG, social });
  assert.ok(!asked.at(-1).messages[0].content.includes(social));
});

test('editor autosaves the latest revision, refreshes warnings and keeps a failed save editable', {
  skip: !fs.existsSync(new URL('../../dist/portal/index.html', import.meta.url)) && 'Run npm run build first',
}, async t => {
  const { getBrowser, closeBrowser } = await import('../../server/lib/browser.js');
  t.after(closeBrowser);
  const page = await (await getBrowser()).newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const auth = await page.request.post(base + '/api/portal/login', { data: logins.sauce });
  assert.ok(auth.ok());
  await page.goto(base + '/portal#blog');
  const btn = name => page.getByRole('button', { name, exact: true });
  const headline = page.getByLabel('Headline', { exact: true });
  const social = page.getByLabel('Words for your social accounts (optional)');
  const saved = page.getByText('All changes saved. Nothing has been published.');
  const calls = [asked.length, shop.length, mail.length];
  await btn('Start writing').click();
  await page.getByText(/authorized Accessrank team can read/).waitFor();
  // Hold the first response until after a second edit. There must only be one draft.
  const gate = Promise.withResolvers();
  let creates = 0;
  await page.route('**/client-blog/posts', async route => {
    creates++;
    const response = await route.fetch();
    await gate.promise;
    await route.fulfill({ response });
  });
  await headline.fill('Testing the editor');
  await page.getByText('Saving…', { exact: true }).waitFor();
  await social.fill('Made without peanuts. Low sodium.');
  gate.resolve();
  await saved.waitFor();
  assert.equal(creates, 1);
  assert.deepEqual([asked.length, shop.length, mail.length], calls);
  await page.getByText('Social post — “without peanuts”').waitFor();
  await page.reload();
  await btn('Open “Testing the editor”').click();
  assert.equal(await social.inputValue(), 'Made without peanuts. Low sodium.');
  await page.getByText('Social post — “Low sodium”').waitFor();
  await page.getByLabel('USDA', { exact: true }).check();
  answer = { claims: [{ claim: 'Low sodium', field: 'social', support: 'source', where: 'USDA' }] };
  await btn('Check my claims').click();
  await page.getByText('Suggested source. Verification required.').waitFor();
  assert.equal(await page.getByRole('link', { name: 'USDA (opens in a new tab)' }).getAttribute('href'), 'https://www.usda.gov/');
  await page.getByLabel('I’ve read the whole post').check();
  await page.route('**/client-blog/posts/*', route => route.abort(), { times: 1 });
  await social.fill('A simple tomato sauce.');
  assert.equal(await page.getByLabel('I’ve read the whole post').isChecked(), false);
  assert.equal(await saved.isVisible(), false);
  await page.getByText('The draft changed. Check the claims again.').waitFor();
  await page.getByText(/Changes not saved/).waitFor();
  assert.equal(await social.inputValue(), 'A simple tomato sauce.');
  await btn('Save draft').click();
  await saved.waitFor();
  assert.equal(await page.getByText('Look again at this wording').count(), 0);
  assert.ok(await btn('Approve and post').isDisabled());
  // Simulate a slow review. A response for old copy must never replace newer advice.
  const review = Promise.withResolvers();
  await page.route('**/client-blog/assist', async route => {
    await review.promise;
    await route.fulfill({ json: { ok: true, kind: 'check', claims: [], watch: [] } });
  });
  await btn('Check my claims').click();
  await page.getByLabel('Summary', { exact: true }).fill('Updated after saving');
  await page.getByText('Unsaved changes', { exact: true }).waitFor();
  review.resolve();
  await page.getByText('The draft changed. Try again with the latest text.').waitFor();
  await page.getByRole('textbox', { name: 'Post', exact: true }).fill(LONG);
  await social.fill('No peanuts. [ADD FACT: source]');
  await saved.waitFor();
  await page.getByText('Social post — “No peanuts”').waitFor();
  await page.getByText(/the \[ADD FACT\] gaps filled in/).waitFor();
  await social.fill('Try our sauce with pasta.');
  await saved.waitFor();
  assert.equal(await page.getByText('Look again at this wording').count(), 0);
  assert.equal(await page.getByText(/the \[ADD FACT\] gaps filled in/).count(), 0);
  assert.equal(creates, 1);
  await btn('Back to your posts').click();
  await page.getByText(/0 of 2 posts approved/).waitFor();
  await btn('Open “Testing the editor”').click();
  assert.equal(await page.getByLabel('Summary', { exact: true }).inputValue(), 'Updated after saving');
  assert.equal(await social.inputValue(), 'Try our sauce with pasta.');
  assert.equal(await btn('Approve and post').isDisabled(), true);
  assert.deepEqual([shop.length, mail.length], calls.slice(1));
  assert.deepEqual(errors, []);
});

test('approval needs everything, then waits for the team when we have no access to the store', async () => {
  const c = await client('sauce'); const made = (await c.post(`${B}/posts`, ready)).body.post; const go = (x) => c.post(`${B}/posts/${made.id}/approve`, { ...ready, ...x });
  assert.equal((await go({})).body.field, 'photo'); assert.equal((await c.raw(`${B}/posts/${made.id}/photo`, { photo: 'data:image/png;base64,AAAA' })).body.field, 'photo');
  assert.equal((await c.raw(`${B}/posts/${made.id}/photo`, { photo: PHOTO })).status, 200); assert.equal((await browser().get(`/api/client-blog-photo/${made.id}`)).status, 404);
  for (const [x, f] of [[{ title: '' }, 'title'], [{ summary: '' }, 'summary'], [{ body: 'Hi' }, 'body'], [{ body: `${LONG} [ADD FACT: oven time]` }, 'body'], [{ photoAlt: '' }, 'photoAlt'], [{ checked: false }, 'checks']]) assert.equal((await go(x)).body.field, f);
  const ok = await go({}); assert.equal(ok.body.post.status, 'approved'); assert.equal((await browser().get(`/api/client-blog-photo/${made.id}`)).status, 200);
  assert.equal((await c.put(`${B}/posts/${made.id}`, ready)).body.code, 'not_draft'); assert.equal((await c.del(`${B}/posts/${made.id}`)).status, 409);
  for (let i = 0; i < 50 && !mail.length; i++) await new Promise((r) => setTimeout(r, 20));
  const t = await team(); const p = (await t.get(`${T}/posts/${made.id}`)).body.post; assert.match(p.html, /Warm the sauce/); assert.equal(p.approvedBy, 'sauce person');
  assert.equal((await t.post(`${T}/posts/${made.id}/live`, { url: '' })).body.field, 'url'); assert.equal((await t.post(`${T}/posts/${made.id}/live`, { url: 'https://sauce.test/blogs/news/supper' })).status, 200);
  assert.equal((await c.get(B)).body.posts.find((x) => x.id === made.id).liveUrl, 'https://sauce.test/blogs/news/supper');
});

test('the monthly limit counts approvals, and reopening gives one back', async () => {
  const c = await client('sauce'); const two = await approved(c); assert.equal(two.res.status, 200);
  const three = await approved(c); assert.equal(three.res.body.code, 'limit_reached');
  const t = await team(); assert.equal((await t.post(`${T}/posts/${two.id}/reopen`)).status, 200); assert.equal((await c.post(`${B}/posts/${three.id}/approve`, ready)).status, 200);
});

test('with access, approval puts it on the store; a refusal keeps the approval', async () => {
  const c = await client('other'); const a = await approved(c, { ai: true });
  assert.equal(a.res.body.post.status, 'live'); assert.equal(a.res.body.post.liveUrl, 'https://other.test/blogs/news/a-slow-sunday-supper');
  const sent = shop.at(-1).variables.article; assert.equal(sent.blogId, 'gid://2'); assert.match(sent.body, /Written with AI, reviewed by other person/); assert.match(sent.image.url, new RegExp(a.id));
  shopFails = true; const b = await approved(c); assert.equal(b.res.status, 200); assert.equal(b.res.body.post.status, 'approved');
  assert.match((await (await team()).get(T)).body.on.find((x) => x.clientId === clients.other.id).waiting[0].error, /refused our access/);
});

test('no client reaches another client\u2019s posts', async () => {
  const c = await client('sauce'); const id = (await c.post(`${B}/posts`, ready)).body.post.id; const o = await client('other');
  for (const r of [await o.get(`${B}/posts/${id}`), await o.put(`${B}/posts/${id}`, ready), await o.del(`${B}/posts/${id}`), await o.post(`${B}/posts/${id}/approve`, ready), await o.raw(`${B}/posts/${id}/photo`, { photo: PHOTO }), await o.get(`${B}/posts/${id}/photo`)]) assert.equal(r.status, 404);
  assert.equal((await (await team()).get(`${T}/posts/${id}`)).status, 404); // only approved posts enter the publishing queue
});

test('wording to look at again', () => {
  for (const claim of ['Made without peanuts', 'No peanuts', 'Peanut‑free', 'Free from tree nuts', 'Does not contain milk', 'Doesn’t contain any eggs']) {
    assert.equal(watchWords(claim).length, 1, claim);
  }
  assert.equal(watchWords('Nut-free', 'Peanut-free').length, 1);
  assert.equal(watchWords('No peanuts', 'No peanuts').length, 0);
  assert.deepEqual(watchWords('Cook without oil. No nutmeg. Serve without eggplant.'), []);
  assert.deepEqual(watchWords('A plain tomato sauce with olive oil. Treats for a cold evening.'), []);
  assert.equal(watchWords('Our gluten-free crackers.', 'Gluten Free crackers').length, 0); assert.equal(watchWords('Our gluten-free crackers.').length, 1);
  assert.equal(watchWords('It prevents heart disease.').length, 1); assert.equal(watchWords('High in protein and low sodium.').length, 2);
  assert.match(articleHtml({ body_md: 'Hi', ai: false, sources: [{ title: '<b>', url: 'https://a.test/' }] }, { site_url: 'https://a.test', byline: '' }), /&lt;b&gt;/);
});
