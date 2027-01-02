import crypto from 'node:crypto';
import { log } from './logger.js';
import { renderMarkdown } from './markdown.js';

/**
 * The Blog tab in the client portal: a food brand writes a post itself or has AI write the first draft, checks it,
 * and approves it. Nothing leaves the portal until the client approves it. An approved post goes to the client's
 * Shopify blog when we have access to it; otherwise the team posts it and marks it live (/portal/client-blogs).
 *
 * Storage: client_blog_settings and client_blog_posts (migration 030), with the same contract in memory for
 * development and tests.
 */

const TZ = 'America/Los_Angeles';
const COLS = 'id, client_id, status, title, summary, body_md, social, products, sources, ai, photo IS NOT NULL AS has_photo, photo_type, photo_alt, approved_by, approved_at, live_url, error, created_by, created_at, updated_at';
const FIELDS = ['status', 'title', 'summary', 'body_md', 'social', 'products', 'sources', 'ai', 'photo', 'photo_type', 'photo_alt', 'approved_by', 'approved_at', 'live_url', 'error'];
const JSON_FIELDS = new Set(['products', 'sources']);

function pgRepo(store) {
  const q = (text, params) => store.query(text, params);
  const val = (k, v) => (JSON_FIELDS.has(k) ? JSON.stringify(v ?? []) : v);
  return {
    async settings(clientId) { return (await q('SELECT * FROM client_blog_settings WHERE client_id = $1', [clientId])).rows[0] ?? null; },
    async allSettings() { return (await q('SELECT * FROM client_blog_settings')).rows; },
    async saveSettings(clientId, s) {
      return (await q(`INSERT INTO client_blog_settings (client_id, brand, site_url, about, byline, sources, monthly_limit, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (client_id) DO UPDATE SET brand = EXCLUDED.brand, site_url = EXCLUDED.site_url, about = EXCLUDED.about, byline = EXCLUDED.byline, sources = EXCLUDED.sources,
          monthly_limit = EXCLUDED.monthly_limit, updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING *`,
      [clientId, s.brand, s.siteUrl, s.about, s.byline, JSON.stringify(s.sources), s.monthlyLimit, s.by])).rows[0];
    },
    async removeSettings(clientId) { return (await q('DELETE FROM client_blog_settings WHERE client_id = $1', [clientId])).rowCount > 0; },
    async posts(clientId) { return (await q(`SELECT ${COLS} FROM client_blog_posts WHERE client_id = $1 ORDER BY updated_at DESC LIMIT 300`, [clientId])).rows; },
    async get(id) { return (await q(`SELECT ${COLS} FROM client_blog_posts WHERE id = $1`, [id])).rows[0] ?? null; },
    async photo(id) { const r = (await q('SELECT photo, photo_type, status FROM client_blog_posts WHERE id = $1', [id])).rows[0]; return r?.photo ? r : null; },
    async add(clientId, by, fields) {
      const keys = FIELDS.filter((k) => fields[k] !== undefined);
      return (await q(`INSERT INTO client_blog_posts (client_id, created_by${keys.map((k) => `, ${k}`).join('')}) VALUES ($1, $2${keys.map((_, i) => `, $${i + 3}`).join('')}) RETURNING ${COLS}`, [clientId, by, ...keys.map((k) => val(k, fields[k]))])).rows[0];
    },
    /** Change a post that is still in the state we think it is in; null when someone else moved it on. */
    async update(id, from, fields) {
      const keys = FIELDS.filter((k) => fields[k] !== undefined);
      return (await q(`UPDATE client_blog_posts SET ${keys.map((k, i) => `${k} = $${i + 3}`).concat('updated_at = now()').join(', ')} WHERE id = $1 AND status = $2 RETURNING ${COLS}`, [id, from, ...keys.map((k) => val(k, fields[k]))])).rows[0] ?? null;
    },
    async remove(id) { return (await q(`DELETE FROM client_blog_posts WHERE id = $1 AND status = 'draft'`, [id])).rowCount > 0; },
  };
}

function memRepo(store) {
  store._clientBlog ??= { settings: new Map(), posts: new Map(), n: 0 };
  const db = store._clientBlog;
  // A counter keeps the newest first even when two saves land in the same millisecond.
  const now = () => new Date(Date.now() + (db.n++ % 1000) / 1000).toISOString();
  const bare = (r) => { if (!r) return null; const { photo, seq, ...rest } = r; return { ...structuredClone(rest), has_photo: Boolean(photo) }; };
  return {
    async settings(clientId) { return structuredClone(db.settings.get(clientId) ?? null); },
    async allSettings() { return structuredClone([...db.settings.values()]); },
    async saveSettings(clientId, s) {
      const row = { client_id: clientId, brand: s.brand, site_url: s.siteUrl, about: s.about, byline: s.byline, sources: structuredClone(s.sources), monthly_limit: s.monthlyLimit, updated_by: s.by, created_at: db.settings.get(clientId)?.created_at ?? now(), updated_at: now() };
      db.settings.set(clientId, row); return structuredClone(row);
    },
    async removeSettings(clientId) { return db.settings.delete(clientId); },
    async posts(clientId) { return [...db.posts.values()].filter((r) => r.client_id === clientId).sort((a, b) => b.seq - a.seq).map(bare); },
    async get(id) { return bare(db.posts.get(id)); },
    async photo(id) { const r = db.posts.get(id); return r?.photo ? { photo: r.photo, photo_type: r.photo_type, status: r.status } : null; },
    async add(clientId, by, fields) {
      const row = { id: crypto.randomUUID(), client_id: clientId, status: 'draft', title: '', summary: '', body_md: '', social: '', products: [], sources: [], ai: false, photo: null, photo_type: '', photo_alt: '',
        approved_by: '', approved_at: null, live_url: '', error: '', created_by: by, created_at: now(), updated_at: now(), seq: db.n };
      for (const k of FIELDS) if (fields[k] !== undefined) row[k] = structuredClone(fields[k]);
      db.posts.set(row.id, row); return bare(row);
    },
    async update(id, from, fields) {
      const row = db.posts.get(id); if (!row || row.status !== from) return null;
      for (const k of FIELDS) if (fields[k] !== undefined) row[k] = k === 'photo' ? fields[k] : structuredClone(fields[k]);
      row.updated_at = now(); row.seq = db.n; return bare(row);
    },
    async remove(id) { return db.posts.get(id)?.status === 'draft' && db.posts.delete(id); },
  };
}

const repos = new WeakMap();
export function blogRepo(store) {
  let repo = repos.get(store);
  if (!repo) { repo = store.kind === 'postgres' ? pgRepo(store) : memRepo(store); repos.set(store, repo); }
  return repo;
}

/* ------------------------------------------------------------- the monthly allowance --- */

const monthOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' }).format(new Date(d));
/** Posts approved this month. Drafts are free: write as many as you like. */
export const usedThisMonth = (posts, now = new Date()) => posts.filter((p) => p.status !== 'draft' && p.approved_at && monthOf(p.approved_at) === monthOf(now)).length;

/* ------------------------------------------------------------- words that need a second look --- */

/**
 * Phrases a food brand can get into trouble for. This is a reminder list, not legal advice and not a pass: a
 * person still decides. Each entry says what to check, and "label" ones are quiet when the chosen products'
 * approved label text already carries the same words.
 */
const ALLERGEN = String.raw`(?:gluten|(?:tree[- ])?nuts?|peanuts?|dairy|milk|soy|eggs?|wheat|sesame|lactose|allergens?|shellfish|fish)`;
const WATCH = [
  { re: /\b(?:cures?|treats?|heals?|prevents?|reverses?)\b(?=[^.!?\n]{0,60}\b(?:disease|cancer|diabetes|arthritis|anxiety|depression|inflammation|common cold|flu|illness|infection|blood pressure|cholesterol|migraines?|ibs|eczema)\b)/gi, note: 'This says a food treats or prevents a health condition. Food brands generally can\u2019t say that.' },
  { re: /\b(?:boosts?|strengthens?|supports?) (?:your |the )?(?:immune system|immunity|metabolism|gut health|brain function|heart health)\b/gi, note: 'This is a health claim. Keep it only if you have evidence you can show.' },
  { re: /\b(?:detox(?:es|ify|ifying)?|superfoods?|miracle|guilt[- ]free|fat[- ]burning)\b/gi, note: 'A vague health promise. Say what\u2019s in the food instead.' },
  { re: /\b(?:low|reduced|no|zero|free of|high|rich|good source|excellent source)(?:[- ](?:in|of|added))*[- ](?:sodium|salt|sugars?|fat|calories|cholesterol|fiber|fibre|protein|iron|calcium|potassium|vitamin [a-e]\d*)\b/gi, label: true, note: 'Words like these have set meanings in US labeling rules. Check them against your label.' },
  { re: /\b(?:sugar|fat|sodium|calorie|salt)[- ]free\b/gi, label: true, note: 'Words like these have set meanings in US labeling rules. Check them against your label.' },
  { re: new RegExp(String.raw`\b(?:${ALLERGEN}[- ]free|(?:no|without|free (?:of|from)|does(?: not|n['’]t) contain)\s+(?:any\s+)?${ALLERGEN})\b`, 'gi'), label: true, note: 'Shoppers with allergies rely on this. Keep it only if your label or your testing backs it up.' },
  { re: /\bsafe for (?:people with |anyone with |those with )?[^.!?\n]{0,30}(?:allerg\w+|celiac\w*|coeliac\w*)\b/gi, note: 'Promising safety to people with allergies is risky. Point them to the label.' },
  { re: /\b(?:organic|non[- ]gmo|kosher|halal|vegan|plant[- ]based|all[- ]natural|100% natural|keto|paleo|whole30)\b/gi, label: true, note: 'Keep this only if the product carries the certification or meets the definition.' },
];
const fold = (s) => String(s).toLowerCase().replace(/[-\s\u2010\u2011]+/g, ' ');

/** Phrases in a post to look at again: [{ text, note }], in reading order, one of each. */
export function watchWords(text, labelText = '') {
  const label = fold(labelText); const found = new Map();
  text = String(text).replace(/[\u2010\u2011]/g, '-');
  for (const w of WATCH) {
    for (const m of text.matchAll(w.re)) {
      const key = fold(m[0]);
      if (found.has(key) || (w.label && new RegExp('\\b' + key + '\\b').test(label))) continue;
      // Show the sentence, so the person can see it without hunting for it.
      const from = Math.max(text.lastIndexOf('.', m.index), text.lastIndexOf('\n', m.index)) + 1; const stop = text.slice(m.index).search(/[.!?\n]/);
      const sentence = text.slice(from, stop < 0 ? undefined : m.index + stop + 1).replace(/[#*_>]+/g, '').replace(/^\s*[-\d.]+\s/, '').replace(/\s+/g, ' ').trim();
      found.set(key, { text: sentence.length > 180 ? m[0] : sentence, words: m[0], note: w.note, at: m.index });
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at).map(({ at, ...r }) => r).slice(0, 12);
}

/* ------------------------------------------------------------- what is published --- */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const aiLabel = (byline) => `Written with AI, reviewed by ${byline}`;
/** The finished article as the store's blog shows it: who wrote it, the text, then the sources. */
export function articleHtml(post, settings) {
  const host = (() => { try { return new URL(settings.site_url).hostname; } catch { return undefined; } })();
  const note = post.ai ? `<p><em>${esc(aiLabel(post.approved_by || settings.byline))}</em></p>\n` : '';
  const sources = post.sources.length ? `\n<h2>Sources</h2>\n<ul>${post.sources.map((s) => `<li><a href="${esc(s.url)}">${esc(s.title)}</a></li>`).join('')}</ul>` : '';
  return `${note}${renderMarkdown(post.body_md, { siteHost: host }).html}${sources}`;
}

/* ------------------------------------------------------------- posting to the store --- */

const API = '2026-07';
const SHOP = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
/**
 * A store's blog can only be written to when its access is set in CLIENT_BLOG_SHOPIFY, a JSON object keyed by the
 * storefront host: { "example.com": { "shop": "abc.myshopify.com", "token": "shpat_...", "blog": "news" } }.
 * The token needs the write_content scope and nothing more. "blog" is optional; without it the first blog is used.
 */
export function blogAccess(siteUrl) {
  let map = {}; let host = '';
  try { map = JSON.parse(process.env.CLIENT_BLOG_SHOPIFY || '{}'); } catch { log.warn('CLIENT_BLOG_SHOPIFY is not valid JSON'); }
  try { host = new URL(siteUrl).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
  const e = Object.hasOwn(map, host) ? map[host] : null;
  return e && typeof e.token === 'string' && e.token && SHOP.test(String(e.shop)) ? { shop: e.shop, token: e.token, blog: String(e.blog || '') } : null;
}
let doFetch = (...a) => fetch(...a);
export function _setBlogFetchForTests(fn) { doFetch = fn || ((...a) => fetch(...a)); }
async function gql(access, query, variables) {
  const res = await doFetch(`https://${access.shop}/admin/api/${API}/graphql.json`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': access.token }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20000) });
  if (res.status === 401 || res.status === 403) throw new Error('The store refused our access. Its token may have been removed or lacks permission to edit the blog.');
  if (!res.ok) throw new Error(`The store answered with an error (HTTP ${res.status}).`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(`The store rejected the request: ${String(body.errors[0].message).slice(0, 200)}`);
  return body.data;
}
/** Put an approved post on the store's blog, published. Returns its address. */
export async function sendToStore(access, post, settings, photoUrl) {
  const { blogs } = await gql(access, 'query { blogs(first: 50) { nodes { id handle } } }', {});
  const blog = access.blog ? blogs.nodes.find((b) => b.handle === access.blog) : blogs.nodes[0];
  if (!blog) throw new Error(access.blog ? `The store has no blog called "${access.blog}".` : 'The store has no blog yet. Add one in Shopify first.');
  const { articleCreate: made } = await gql(access, 'mutation($article: ArticleCreateInput!) { articleCreate(article: $article) { article { id handle } userErrors { field message } } }', {
    article: { blogId: blog.id, title: post.title, author: { name: settings.byline || settings.brand }, body: articleHtml(post, settings), summary: `<p>${esc(post.summary)}</p>`, isPublished: true, image: { url: photoUrl, altText: post.photo_alt } } });
  if (made.userErrors.length || !made.article) throw new Error(String(made.userErrors[0]?.message ?? 'The store did not save the post.').slice(0, 200));
  return `${new URL(settings.site_url).origin}/blogs/${blog.handle}/${made.article.handle}`;
}
