import crypto from 'node:crypto';
import { NUTRIENT_LIST, productKey } from './nutrition.js';

/**
 * The Labels tab in the client portal: a client sees the approved nutrition label of each product, edits it
 * when a recipe changes, and sends the change with a photo of the new label. Nothing a client sends reaches a
 * store by itself: a person on the team compares it with the photo and approves it, and the approved label is
 * then sent from the Nutrition tab like any other.
 *
 * Storage: portal_label_settings, portal_label_changes and portal_label_questions (migration 028), with the
 * same contract in memory for development and tests.
 */

const TZ = 'America/Los_Angeles';
export const PHOTO_MAX_BYTES = 3 * 1024 * 1024;
const COLS = 'id, client_id, store, product_key, product, before, content, photo_type, status, sent_by, sent_email, sent_at, decided_by, decided_at, reply';

function pgRepo(store) {
  const q = (text, params) => store.query(text, params);
  return {
    async settings(clientId) { return (await q('SELECT * FROM portal_label_settings WHERE client_id = $1', [clientId])).rows[0] ?? null; },
    async allSettings() { return (await q('SELECT * FROM portal_label_settings')).rows; },
    async saveSettings(clientId, { store: st, monthlyLimit, by }) {
      return (await q(`INSERT INTO portal_label_settings (client_id, store, monthly_limit, updated_by) VALUES ($1, $2, $3, $4)
        ON CONFLICT (client_id) DO UPDATE SET store = EXCLUDED.store, monthly_limit = EXCLUDED.monthly_limit, updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING *`, [clientId, st, monthlyLimit, by])).rows[0];
    },
    async removeSettings(clientId) { return (await q('DELETE FROM portal_label_settings WHERE client_id = $1', [clientId])).rowCount > 0; },
    /** Save a client's change. Returns null when this label already has one waiting. */
    async add(c) {
      return (await q(`INSERT INTO portal_label_changes (client_id, store, product_key, product, before, content, photo, photo_type, sent_by, sent_email)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (client_id, product_key) WHERE status = 'pending' DO NOTHING RETURNING ${COLS}`,
      [c.clientId, c.store, c.key, c.product, JSON.stringify(c.before), JSON.stringify(c.content), c.photo, c.photoType, c.by, c.email])).rows[0] ?? null;
    },
    async forClient(clientId) { return (await q(`SELECT ${COLS} FROM portal_label_changes WHERE client_id = $1 ORDER BY sent_at DESC LIMIT 500`, [clientId])).rows; },
    async waiting() { return (await q(`SELECT ${COLS} FROM portal_label_changes WHERE status = 'pending' ORDER BY sent_at`)).rows; },
    async get(id) { return (await q(`SELECT ${COLS} FROM portal_label_changes WHERE id = $1`, [id])).rows[0] ?? null; },
    async photo(id) { return (await q('SELECT photo, photo_type FROM portal_label_changes WHERE id = $1', [id])).rows[0] ?? null; },
    /** Settle a waiting change. Null when it is no longer waiting, so two people can't both decide it. */
    async decide(id, { status, by, reply = '', content = null }) {
      return (await q(`UPDATE portal_label_changes SET status = $2, decided_by = $3, decided_at = now(), reply = $4, content = COALESCE($5::jsonb, content)
        WHERE id = $1 AND status = 'pending' RETURNING ${COLS}`, [id, status, by, reply, content ? JSON.stringify(content) : null])).rows[0] ?? null;
    },
    async reopen(id) { await q(`UPDATE portal_label_changes SET status = 'pending', decided_by = '', decided_at = NULL, reply = '' WHERE id = $1`, [id]); },
    async questions(clientId) { return (await q('SELECT * FROM portal_label_questions WHERE client_id = $1', [clientId])).rows; },
    async ask(clientId, key, question, by) {
      if (!question) { await q('DELETE FROM portal_label_questions WHERE client_id = $1 AND product_key = $2', [clientId, key]); return; }
      await q(`INSERT INTO portal_label_questions (client_id, product_key, question, asked_by) VALUES ($1, $2, $3, $4)
        ON CONFLICT (client_id, product_key) DO UPDATE SET question = EXCLUDED.question, asked_by = EXCLUDED.asked_by, asked_at = now()`, [clientId, key, question, by]);
    },
  };
}

function memRepo(store) {
  store._labels ??= { settings: new Map(), changes: new Map(), questions: new Map() };
  const db = store._labels;
  const now = () => new Date().toISOString();
  const bare = (r) => { if (!r) return null; const { photo, ...rest } = r; return structuredClone(rest); };
  const newest = (a, b) => String(b.sent_at).localeCompare(String(a.sent_at));
  return {
    async settings(clientId) { return structuredClone(db.settings.get(clientId) ?? null); },
    async allSettings() { return structuredClone([...db.settings.values()]); },
    async saveSettings(clientId, { store: st, monthlyLimit, by }) {
      const row = { client_id: clientId, store: st, monthly_limit: monthlyLimit, updated_by: by, created_at: db.settings.get(clientId)?.created_at ?? now(), updated_at: now() };
      db.settings.set(clientId, row); return structuredClone(row);
    },
    async removeSettings(clientId) { return db.settings.delete(clientId); },
    async add(c) {
      if ([...db.changes.values()].some((r) => r.client_id === c.clientId && r.product_key === c.key && r.status === 'pending')) return null;
      const row = { id: crypto.randomUUID(), client_id: c.clientId, store: c.store, product_key: c.key, product: c.product, before: structuredClone(c.before), content: structuredClone(c.content), photo: c.photo, photo_type: c.photoType,
        status: 'pending', sent_by: c.by, sent_email: c.email, sent_at: now(), decided_by: '', decided_at: null, reply: '' };
      db.changes.set(row.id, row); return bare(row);
    },
    async forClient(clientId) { return [...db.changes.values()].filter((r) => r.client_id === clientId).sort(newest).map(bare); },
    async waiting() { return [...db.changes.values()].filter((r) => r.status === 'pending').sort((a, b) => -newest(a, b)).map(bare); },
    async get(id) { return bare(db.changes.get(id)); },
    async photo(id) { const r = db.changes.get(id); return r ? { photo: r.photo, photo_type: r.photo_type } : null; },
    async decide(id, { status, by, reply = '', content = null }) {
      const r = db.changes.get(id); if (!r || r.status !== 'pending') return null;
      Object.assign(r, { status, decided_by: by, decided_at: now(), reply }); if (content) r.content = structuredClone(content);
      return bare(r);
    },
    async reopen(id) { const r = db.changes.get(id); if (r) Object.assign(r, { status: 'pending', decided_by: '', decided_at: null, reply: '' }); },
    async questions(clientId) { return [...db.questions.values()].filter((r) => r.client_id === clientId).map((r) => ({ ...r })); },
    async ask(clientId, key, question, by) {
      const k = `${clientId}|${key}`;
      if (!question) db.questions.delete(k); else db.questions.set(k, { client_id: clientId, product_key: key, question, asked_by: by, asked_at: now() });
    },
  };
}

const repos = new WeakMap();
export function labelRepo(store) {
  let repo = repos.get(store);
  if (!repo) { repo = store.kind === 'postgres' ? pgRepo(store) : memRepo(store); repos.set(store, repo); }
  return repo;
}

/* ------------------------------------------------------------- the labels themselves --- */

/**
 * The approved label of every product in a store, one per product, with its pieces joined the way a batch
 * joins them (buildBatch in nutrition.js). A product whose approved photos disagree is left out: there is no
 * single label to show until the team settles it. Packs come last and only name the products inside them.
 */
export function approvedLabels(rows, packs = []) {
  const packKeys = new Set(packs.map((k) => k.product_key));
  const by = new Map();
  for (const r of rows) {
    if (r.status !== 'approved' || packKeys.has(productKey(r))) continue;
    if (!by.has(productKey(r))) by.set(productKey(r), []);
    by.get(productKey(r)).push(r);
  }
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  const labels = [];
  for (const [key, panels] of by) {
    const facts = panels.filter((p) => p.content.nutrients.length); const ing = panels.filter((p) => p.content.ingredients);
    if (facts.length > 1 || new Set(ing.map((p) => p.content.ingredients)).size > 1) continue;
    const base = facts[0] ?? ing[0]; if (!base) continue;
    const content = { ...structuredClone(base.content), ingredients: (ing[0] ?? base).content.ingredients, contains: (ing.find((p) => p.content.contains) ?? base).content.contains };
    const live = panels.every((p) => p.sent_at && !(new Date(p.updated_at) > new Date(p.sent_at)));
    labels.push({ key, product: base.product, content, live, updatedAt: panels.map((p) => iso(live ? p.sent_at : p.updated_at)).sort().pop(), pack: null });
  }
  labels.sort((a, b) => a.product.localeCompare(b.product));
  const have = new Set(labels.map((l) => l.key));
  const packed = packs.map((k) => ({ key: k.product_key, product: k.product, content: null, live: !!k.sent_at && !(new Date(k.updated_at) > new Date(k.sent_at)), updatedAt: iso(k.sent_at ?? k.updated_at),
    pack: k.items.map((it) => ({ key: it.key, product: it.product, here: have.has(it.key) })) })).sort((a, b) => a.product.localeCompare(b.product));
  return [...labels, ...packed];
}

const amount = (r) => (!r || r.amount === null || r.amount === undefined ? '' : `${r.lessThan ? '<' : ''}${r.amount}${r.unit}`);
const percent = (r) => (!r || r.dailyValue === null || r.dailyValue === undefined ? '' : `${r.dailyValue}%`);

/** What differs between two versions of a label, in label order: [{ field, label, from, to }]. */
export function labelDiff(a, b) {
  const out = [];
  const add = (field, label, from, to) => { if (String(from ?? '') !== String(to ?? '')) out.push({ field, label, from: String(from ?? ''), to: String(to ?? '') }); };
  add('servingsPerContainer', 'Servings', a.servingsPerContainer, b.servingsPerContainer);
  add('servingSize', 'Serving size', a.servingSize, b.servingSize);
  add('calories', 'Calories', a.calories, b.calories);
  for (const n of NUTRIENT_LIST) {
    const x = a.nutrients.find((r) => r.key === n.key); const y = b.nutrients.find((r) => r.key === n.key);
    add(`${n.key}:amount`, `${n.label} amount`, amount(x), amount(y));
    add(`${n.key}:dv`, `${n.label} % Daily Value`, percent(x), percent(y));
  }
  add('ingredients', 'Ingredients', a.ingredients, b.ingredients);
  add('contains', 'Contains', a.contains, b.contains);
  return out;
}

/* ------------------------------------------------------------- the monthly allowance --- */

const monthOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' }).format(new Date(d));
export const monthName = (d = new Date()) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'long' }).format(d);

/**
 * How much of this month's allowance is used. Two things count: a change the client sent this month (waiting or
 * approved; one sent back or taken back doesn't), and a new product's label the team approved, when its first
 * photo came in this month. Labels already there when the tab was switched on are onboarding and never count.
 */
export function usedThisMonth({ changes, rows, packs = [], since, now = new Date() }) {
  const month = monthOf(now);
  const edits = changes.filter((c) => ['pending', 'approved'].includes(c.status) && monthOf(c.sent_at) === month).length;
  const packKeys = new Set(packs.map((k) => k.product_key));
  const first = new Map(); const ok = new Set();
  for (const r of rows) {
    const key = productKey(r); if (packKeys.has(key) || r.status === 'rejected') continue;
    const t = new Date(r.created_at).getTime();
    first.set(key, Math.min(first.get(key) ?? Infinity, t)); if (r.status === 'approved') ok.add(key);
  }
  const added = [...first].filter(([key, t]) => ok.has(key) && t > new Date(since).getTime() && monthOf(t) === month).length;
  return { edits, added, total: edits + added };
}

/* ------------------------------------------------------------- photos --- */

/** A picture sent as a data: address. Checked by its first bytes, not by what it says it is. */
export function readPhoto(src) {
  const m = /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(src ?? ''));
  if (!m) return null;
  const data = Buffer.from(m[1], 'base64');
  const type = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'image/jpeg'
    : data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
      : data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null;
  return type ? { data, type } : null;
}

/* ------------------------------------------------------------- applying an approved change --- */

/**
 * Make an approved change the product's one approved label: its "product review" record in the Nutrition tab,
 * with every other photo and text of the product set aside. It is not marked as sent, so the next batch from
 * the Nutrition tab picks it up. Returns the saved record.
 */
export async function applyChange(nutrition, change, content, note, by) {
  const rows = (await nutrition.list({ store: change.store })).filter((r) => productKey(r) === change.product_key && r.status !== 'rejected');
  if (!rows.length) return null;
  const review = rows.find((r) => r.source === 'assembled');
  let id;
  if (review) {
    if (review.status !== 'pending') await nutrition.setStatus(review.id, 'pending', by);
    const full = await nutrition.get(review.id);
    await nutrition.saveContent(review.id, content, note, by, { ...(full.read ?? {}), labelChange: change.id, ...(full.read?.review ? { review: { ...full.read.review, touched: true } } : {}) });
    id = review.id;
  } else {
    const like = rows.find((r) => r.status === 'approved') ?? rows[0];
    const made = await nutrition.addManual({ store: like.store, product: like.product, handle: like.handle, productUrl: like.product_url, source: 'assembled', by, content, read: { labelChange: change.id } });
    if (note) await nutrition.saveContent(made.id, content, note, by);
    id = made.id;
  }
  const saved = await nutrition.setStatus(id, 'approved', by);
  await nutrition.setMany(rows.filter((r) => r.source !== 'assembled').map((r) => r.id), 'set_aside', ['pending', 'approved']);
  return saved;
}
