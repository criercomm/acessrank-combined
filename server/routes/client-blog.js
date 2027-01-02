import express from 'express';
import config from '../lib/config.js';
import { log } from '../lib/logger.js';
import { getStore, isUuid } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, clearSessionCookie, clientScope, canAccessClient, adminOverview } from '../lib/portal.js';
import { recordActivity } from '../lib/activity.js';
import { notifyClientPost } from '../lib/email.js';
import { nutritionRepo } from '../lib/nutrition-store.js';
import { labelRepo, approvedLabels, monthName, readPhoto, PHOTO_MAX_BYTES } from '../lib/label-changes.js';
import { renderMarkdown, markdownToText } from '../lib/markdown.js';
import { blogRepo, usedThisMonth, watchWords, articleHtml, aiLabel, blogAccess, sendToStore } from '../lib/client-blog.js';
import { blogAiReady, writeDraft, assist, labelText, ASSISTS, KINDS, LENGTHS, VOICES, AUDIENCES } from '../lib/client-blog-ai.js';

/**
 * The Blog tab for clients (server/lib/client-blog.js).
 *
 *   clientBlog      /api/portal/client-blog       a client's own posts: write, get help, check, approve
 *   clientBlogTeam  /api/portal/client-blog-team  the team: who has the tab, and approved posts to put on a store
 *   blogPhoto       /api/client-blog-photo/:id    the photo of an approved post, public so a store can fetch it
 *
 * A client only ever reaches their own posts. The team may look (?as=<client id>) but not write for them.
 */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const line = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const block = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
/** The article for the editor. Heading ids are left off: they could clash with the portal page's own. */
const editorHtml = (md) => renderMarkdown(md).html.replace(/(<h[23]) id="[^"]*"/g, '$1');
const bad = (message, field, code = 'bad_value', status = 400) => new PortalError(message, { code, field, status });
const notHere = () => new PortalError('That post is no longer here.', { code: 'not_found', status: 404 });

const signedIn = wrap(async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await sessionFor(await getStore(), req);
  if (!session) throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  req.portal = session; next();
});
const onError = (err, req, res, _next) => {
  const tooLarge = err.type === 'entity.too.large';
  const status = err.status ?? (tooLarge ? 413 : 500);
  const message = tooLarge ? 'That photo is too large. Use a smaller one.' : err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  if (err.code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('client blog api error', { err: err.message, code: err.code, path: req.path });
  res.status(status).json({ ok: false, code: err.code ?? 'error', field: err.field ?? undefined, error: message });
};
function sendImage(res, { photo, photo_type: type }) {
  res.setHeader('Content-Type', type); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(Buffer.isBuffer(photo) ? photo : Buffer.from(photo));
}
const who = (req) => line(req.portal.name || req.portal.email || 'Accessrank team', 120);
function webAddress(v) {
  const t = line(v, 500); if (!t) return '';
  try { const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`); return ['http:', 'https:'].includes(u.protocol) && u.hostname.includes('.') && !u.username ? u.href : ''; } catch { return ''; }
}
function cleanSources(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, 40).map((s) => ({ title: line(s?.title, 160), url: line(s?.url, 500) })).filter((s) => s.title || s.url).map((s) => {
    const url = webAddress(s.url); if (!url) throw bad(`Add a full web address for \u201c${s.title || s.url}\u201d.`, 'sources');
    return { title: s.title || new URL(url).hostname, url };
  });
}

/* ================================================================== the client === */

async function load(clientId) {
  const store = await getStore(); const repo = blogRepo(store);
  const settings = await repo.settings(clientId);
  if (!settings) return null;
  const posts = await repo.posts(clientId);
  // Products come from the client's approved labels, when they have a Labels tab. Packs carry no label of their own.
  const on = await labelRepo(store).settings(clientId); const nutrition = nutritionRepo(store);
  const labels = on ? approvedLabels(await nutrition.list({ store: on.store }), await nutrition.packs(on.store)).filter((l) => !l.pack).map(({ key, product, content }) => ({ key, product, content })) : [];
  return { repo, settings, posts, labels };
}
async function mine(req) { const d = await load(req.portal.clientId); if (!d) throw notHere(); return d; }
const chosen = (d, keys) => { const want = new Set((Array.isArray(keys) ? keys : []).map(String)); return d.labels.filter((l) => want.has(l.key)); };
const brief = (p) => ({ id: p.id, status: p.status, title: p.title || 'Untitled post', ai: p.ai, updatedAt: p.updated_at, approvedAt: p.approved_at, liveUrl: p.live_url });
function wording(p, labels) {
  const approved = labels.map(labelText).join('\n');
  // Keep the two lists independent so a repeated claim is visible in both places.
  const article = [p.title, p.summary, markdownToText(p.body_md)].join('\n');
  return [...watchWords(article, approved).map(w => ({ ...w, field: 'article' })),
    ...watchWords(p.social, approved).map(w => ({ ...w, field: 'social' }))];
}
const full = (d, p) => ({ ...brief(p), title: p.title, summary: p.summary, bodyHtml: editorHtml(p.body_md), social: p.social, products: p.products, sources: p.sources, hasPhoto: p.has_photo, photoAlt: p.photo_alt, approvedBy: p.approved_by,
  watch: wording(p, chosen(d, p.products)) });
const overview = (d, req) => ({ ok: true, enabled: true, readOnly: isStaff(req.portal), ai: blogAiReady(), brand: d.settings.brand, byline: d.settings.byline, site: d.settings.site_url, aiLabel: aiLabel(isStaff(req.portal) ? d.settings.byline || d.settings.brand : who(req)),
  direct: Boolean(blogAccess(d.settings.site_url)), sources: d.settings.sources, products: d.labels.map((l) => ({ key: l.key, product: l.product })),
  allowance: { month: monthName(), used: usedThisMonth(d.posts), limit: d.settings.monthly_limit }, posts: d.posts.map(brief),
  choices: Object.fromEntries(Object.entries({ kinds: KINDS, lengths: LENGTHS, voices: VOICES, audiences: AUDIENCES }).map(([k, v]) => [k, Object.entries(v).map(([id, x]) => ({ id, label: x[0] }))])) });

export const clientBlog = express.Router();
clientBlog.use(signedIn);
async function whose(req) {
  if (!isStaff(req.portal)) return req.portal.clientId;
  const id = String(req.query.as ?? '');
  if (!isUuid(id) || !(await canAccessClient(await getStore(), req.portal, id))) throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  return id;
}
async function ownPost(req, clientId = req.portal.clientId) {
  const p = isUuid(req.params.id) ? await blogRepo(await getStore()).get(req.params.id) : null;
  if (!p || p.client_id !== clientId) throw notHere();
  return p;
}

clientBlog.get('/', wrap(async (req, res) => { const d = await load(await whose(req)); res.json(d ? overview(d, req) : { ok: true, enabled: false }); }));
clientBlog.get('/posts/:id', wrap(async (req, res) => { const id = await whose(req); const p = await ownPost(req, id); const d = await load(id); if (!d) throw notHere(); res.json({ ok: true, post: full(d, p) }); }));
clientBlog.get('/posts/:id/photo', wrap(async (req, res) => { const p = await ownPost(req, await whose(req)); const photo = await blogRepo(await getStore()).photo(p.id); if (!photo) throw notHere(); sendImage(res, photo); }));

clientBlog.use((req, _res, next) => next(isStaff(req.portal) ? new PortalError('Only the client can write their posts.', { code: 'client_only', status: 403 }) : undefined));

/** What the editor sends, cleaned. Products and sources can only be ones on the client's own lists. */
function readPost(d, b) {
  const known = new Map(d.settings.sources.map((s) => [s.url, s]));
  return { title: line(b.title, 160), summary: line(b.summary, 400), body_md: block(b.body, 60_000), social: block(b.social, 600), photo_alt: line(b.photoAlt, 300), ai: b.ai === true,
    products: chosen(d, b.products).map((l) => l.key), sources: (Array.isArray(b.sources) ? b.sources : []).map((u) => known.get(String(u))).filter(Boolean) };
}
clientBlog.post('/draft', wrap(async (req, res) => {
  const d = await mine(req); const b = req.body ?? {};
  const topic = block(b.topic, 1000); if (!topic) throw bad('Say what the post is about.', 'topic');
  const pick = (v, from, or) => (Object.hasOwn(from, String(v)) ? String(v) : or);
  const labels = chosen(d, b.products); const sources = d.settings.sources;
  const out = await writeDraft(req.portal.clientId, d.settings, { topic, notes: block(b.notes, 3000), search: line(b.search, 200), kind: pick(b.kind, KINDS, 'use'), length: pick(b.length, LENGTHS, 'standard'), voice: pick(b.voice, VOICES, 'warm'),
    audience: pick(b.audience, AUDIENCES, 'new'), faq: b.faq === true, headlines: b.headlines === true, labels, sources });
  // Only sources the draft really links to are ticked to start with; the client adds the rest.
  const post = await d.repo.add(req.portal.clientId, who(req), { title: out.title, summary: out.summary, body_md: out.body, ai: true, products: labels.map((l) => l.key), sources: sources.filter((s) => out.body.includes(s.url)) });
  log.info('client blog draft written', { id: post.id, clientId: req.portal.clientId });
  res.status(201).json({ ok: true, post: full(d, post), headlines: out.headlines });
}));

clientBlog.post('/assist', wrap(async (req, res) => {
  const d = await mine(req); const b = req.body ?? {}; const p = readPost(d, b);
  if (!ASSISTS.includes(b.action)) throw bad('Choose what you\u2019d like help with.', 'action');
  const canStart = (b.action === 'check' && (p.title || p.summary || p.social)) || (p.title && ['headlines', 'outline'].includes(b.action));
  if (!p.body_md && !canStart) throw bad(['headlines', 'outline'].includes(b.action) ? 'Add a headline or a few words first.' : 'Write something first.', 'body');
  const direction = block(b.direction, 1500); if (b.action === 'rewrite' && !direction) throw bad('Say what you\u2019d like changed.', 'direction');
  const labels = chosen(d, p.products);
  const out = await assist(req.portal.clientId, d.settings, b.action, { title: p.title, summary: p.summary, body: p.body_md, social: p.social }, { labels, sources: p.sources, direction });
  if (out.kind === 'body') { out.bodyHtml = editorHtml(out.body); delete out.body; }
  res.json({ ok: true, ...out, ...(out.kind === 'check' ? { watch: wording(p, labels) } : {}) });
}));

clientBlog.post('/posts', wrap(async (req, res) => {
  const d = await mine(req); const p = readPost(d, req.body ?? {});
  if (!p.title && !p.body_md) throw bad('Add a headline or some text first.', 'title');
  res.status(201).json({ ok: true, post: full(d, await d.repo.add(req.portal.clientId, who(req), p)) });
}));
const closed = () => new PortalError('This post has already been approved, so it can\u2019t be changed here. Email info@accessrank.ai for a correction.', { code: 'not_draft', status: 409 });
clientBlog.put('/posts/:id', wrap(async (req, res) => {
  const d = await mine(req); const was = await ownPost(req); const p = await d.repo.update(was.id, 'draft', readPost(d, req.body ?? {}));
  if (!p) throw closed(); res.json({ ok: true, post: full(d, p) });
}));
clientBlog.delete('/posts/:id', wrap(async (req, res) => { const d = await mine(req); const p = await ownPost(req); if (!(await d.repo.remove(p.id))) throw closed(); res.json({ ok: true }); }));

// A photo is sent as a raw body: the site-wide JSON limit is far smaller.
clientBlog.post('/posts/:id/photo', express.raw({ type: 'application/octet-stream', limit: '5mb' }), wrap(async (req, res) => {
  const d = await mine(req); const was = await ownPost(req);
  let src; try { src = JSON.parse(req.body.toString('utf8')).photo; } catch { /* answered below */ }
  const photo = readPhoto(src); if (!photo) throw bad('Use a JPEG, PNG or WebP photo.', 'photo');
  if (photo.data.length > PHOTO_MAX_BYTES) throw bad('That photo is too large. Use a smaller one.', 'photo', 'photo_too_large', 413);
  const p = await d.repo.update(was.id, 'draft', { photo: photo.data, photo_type: photo.type });
  if (!p) throw closed(); res.json({ ok: true, post: full(d, p) });
}));

/** The client's sign-off. Everything a post needs is checked again here, whatever the page showed. */
clientBlog.post('/posts/:id/approve', wrap(async (req, res) => {
  const d = await mine(req); const was = await ownPost(req); const b = req.body ?? {};
  if (was.status !== 'draft') throw closed();
  const p = { ...was, ...readPost(d, b) };
  if (!p.title) throw bad('Add a headline.', 'title');
  if (!p.summary) throw bad('Add a summary.', 'summary');
  if (markdownToText(p.body_md).length < 200) throw bad('The article is too short to publish.', 'body');
  if (/\[ADD FACT/i.test(`${p.title} ${p.summary} ${p.body_md} ${p.social}`)) throw bad('The article still has an [ADD FACT] gap. Fill it in or take that sentence out.', 'body');
  if (!p.has_photo) throw bad('Add a photo.', 'photo');
  if (!p.photo_alt) throw bad('Describe the photo for shoppers who can\u2019t see it.', 'photoAlt');
  if (b.read !== true || b.checked !== true || b.stand !== true) throw bad('Tick the three checks first.', 'checks');
  const limit = d.settings.monthly_limit;
  if (limit !== null && usedThisMonth(d.posts) >= limit) throw new PortalError(`You\u2019ve approved ${limit} ${limit === 1 ? 'post' : 'posts'} in ${monthName()}, your plan\u2019s limit. Keep this one as a draft and approve it next month, or email info@accessrank.ai to add more.`, { code: 'limit_reached', status: 409 });
  const by = who(req);
  // The sign-off is saved first. A store that is slow or refuses never loses it: the post waits for the team instead.
  let post = await d.repo.update(was.id, 'draft', { ...readPost(d, b), status: 'approved', approved_by: by, approved_at: new Date().toISOString(), error: '' });
  if (!post) throw closed();
  const access = blogAccess(d.settings.site_url);
  if (access) {
    try { const url = await sendToStore(access, post, d.settings, `${config.siteUrl}/api/client-blog-photo/${post.id}`); post = (await d.repo.update(post.id, 'approved', { status: 'live', live_url: url })) ?? post; }
    catch (err) { log.error('client blog post not sent', { id: post.id, err: err.message }); post = (await d.repo.update(post.id, 'approved', { error: line(err.message, 300) })) ?? post; }
  }
  log.info('client blog post approved', { id: post.id, clientId: req.portal.clientId, status: post.status });
  await recordActivity(await getStore(), req.portal.clientId, { kind: 'approval', title: `Client approved a blog post: ${post.title}`, details: [post.live_url, post.ai ? aiLabel(by) : ''].filter(Boolean).join('\n'), data: { clientBlogPostId: post.id }, by: { name: by, email: req.portal.email } });
  void notifyClientPost({ clientName: req.portal.clientName, title: post.title, by, email: req.portal.email, liveUrl: post.live_url, error: post.error });
  res.json({ ok: true, post: full(d, post) });
}));

/** The client's own list of sources: the pages their facts come from. */
clientBlog.put('/sources', wrap(async (req, res) => {
  const d = await mine(req); const s = d.settings; const sources = cleanSources(req.body?.sources);
  await d.repo.saveSettings(req.portal.clientId, { brand: s.brand, siteUrl: s.site_url, about: s.about, byline: s.byline, monthlyLimit: s.monthly_limit, sources, by: who(req) });
  res.json({ ok: true, sources });
}));
clientBlog.use((req, res) => res.status(404).json({ ok: false, code: 'not_found', error: 'Not found.' }));
clientBlog.use(onError);

/* ================================================================== the team === */

export const clientBlogTeam = express.Router();
clientBlogTeam.use(signedIn, (req, res, next) => next(isStaff(req.portal) ? undefined : new PortalError('Not found.', { code: 'not_found', status: 404 })));
async function mayReach(req, clientId) { if (!isUuid(clientId) || !(await canAccessClient(await getStore(), req.portal, clientId))) throw bad('Choose a client.', 'clientId', 'client_required'); }

async function teamView(req) {
  const store = await getStore(); const repo = blogRepo(store);
  const clients = (await adminOverview(store, await clientScope(store, req.portal))).map((c) => ({ id: c.id, name: c.name })); const names = new Map(clients.map((c) => [c.id, c.name]));
  const on = [];
  for (const s of (await repo.allSettings()).filter((x) => names.has(x.client_id))) {
    const posts = await repo.posts(s.client_id);
    on.push({ clientId: s.client_id, clientName: names.get(s.client_id), brand: s.brand, site: s.site_url, about: s.about, byline: s.byline, monthlyLimit: s.monthly_limit, direct: Boolean(blogAccess(s.site_url)),
      used: usedThisMonth(posts), drafts: posts.filter((p) => p.status === 'draft').length, waiting: posts.filter((p) => p.status === 'approved').map((p) => ({ ...brief(p), approvedBy: p.approved_by, error: p.error })), live: posts.filter((p) => p.status === 'live').slice(0, 10).map(brief) });
  }
  on.sort((a, b) => a.clientName.localeCompare(b.clientName));
  return { ok: true, ai: blogAiReady(), clients, on };
}
clientBlogTeam.get('/', wrap(async (req, res) => res.json(await teamView(req))));

clientBlogTeam.put('/clients/:clientId', wrap(async (req, res) => {
  const id = req.params.clientId; await mayReach(req, id);
  const b = req.body ?? {}; const repo = blogRepo(await getStore());
  const brand = line(b.brand, 120); if (!brand) throw bad('Add the brand name.', 'brand');
  const siteUrl = webAddress(b.siteUrl); if (!siteUrl) throw bad('Add the store\u2019s web address.', 'siteUrl');
  const raw = line(b.monthlyLimit, 10); if (raw && !/^\d{1,3}$/.test(raw)) throw bad('The monthly limit should be a whole number, or empty for no limit.', 'monthlyLimit');
  await repo.saveSettings(id, { brand, siteUrl, about: block(b.about, 2000), byline: line(b.byline, 120), monthlyLimit: raw ? Number(raw) : null, sources: (await repo.settings(id))?.sources ?? [], by: who(req) });
  log.info('client blog set', { clientId: id, by: who(req) });
  res.json(await teamView(req));
}));
/** Switch the tab off. Posts are kept. */
clientBlogTeam.delete('/clients/:clientId', wrap(async (req, res) => { await mayReach(req, req.params.clientId); await blogRepo(await getStore()).removeSettings(req.params.clientId); res.json(await teamView(req)); }));

async function teamPost(req) {
  const repo = blogRepo(await getStore()); const p = isUuid(req.params.id) ? await repo.get(req.params.id) : null;
  if (!p || p.status === 'draft' || !(await canAccessClient(await getStore(), req.portal, p.client_id))) throw notHere();
  const settings = await repo.settings(p.client_id); if (!settings) throw notHere();
  return { repo, p, settings };
}
/** Everything needed to put an approved post on a store by hand. */
clientBlogTeam.get('/posts/:id', wrap(async (req, res) => {
  const { p, settings } = await teamPost(req);
  res.json({ ok: true, post: { ...brief(p), summary: p.summary, html: articleHtml(p, settings), social: p.social, photo: `/api/client-blog-photo/${p.id}`, photoAlt: p.photo_alt, author: settings.byline || settings.brand, approvedBy: p.approved_by, error: p.error } });
}));
clientBlogTeam.post('/posts/:id/live', wrap(async (req, res) => {
  const { repo, p } = await teamPost(req);
  const url = webAddress(req.body?.url); if (!url) throw bad('Paste the address of the post on the store.', 'url');
  if (!(await repo.update(p.id, 'approved', { status: 'live', live_url: url, error: '' }))) throw new PortalError('This post is already live.', { code: 'not_waiting', status: 409 });
  res.json(await teamView(req));
}));
/** Back to a draft, for a correction. The client has to approve it again. */
clientBlogTeam.post('/posts/:id/reopen', wrap(async (req, res) => {
  const { repo, p } = await teamPost(req);
  if (!(await repo.update(p.id, 'approved', { status: 'draft', approved_by: '', approved_at: null, error: '' }))) throw new PortalError('This post is already live. Correct it on the store.', { code: 'not_waiting', status: 409 });
  res.json(await teamView(req));
}));
clientBlogTeam.use((req, res) => res.status(404).json({ ok: false, code: 'not_found', error: 'Not found.' }));
clientBlogTeam.use(onError);

/* ================================================================== the photo === */

/** Public, because the store fetches it. A draft's photo is never served here. */
export const blogPhoto = wrap(async (req, res) => {
  const p = isUuid(req.params.id) ? await blogRepo(await getStore()).photo(req.params.id) : null;
  if (!p || p.status === 'draft') return res.status(404).json({ ok: false, error: 'Not found.' });
  res.setHeader('Cache-Control', 'public, max-age=3600'); sendImage(res, p);
});
