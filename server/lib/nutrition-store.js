import crypto from 'node:crypto';

/**
 * Where reviewed nutrition panels are kept (table portal_nutrition_panels, migration 020), with the same
 * contract in memory for development and tests. Team only: nothing a client login can fetch reads it.
 */

const EMPTY = { servingSize: '', servingsPerContainer: '', calories: null, nutrients: [], ingredients: '', contains: '' };
const LIST = 'id, created_at, updated_at, store, product, handle, product_url, image_url, source, position, ocr_confidence, status, note, edited_by, reviewed_by, reviewed_at, content, sent_at, sent_by, sent_batch, sent_how';

function pgRepo(store) {
  const q = (text, params) => store.query(text, params);
  return {
    /** Save a panel just read. A photo already reviewed (approved or rejected) is left exactly as it is. */
    async saveRead(p) {
      const { rows } = await q(
        `INSERT INTO portal_nutrition_panels (store, product, handle, product_url, image_url, position, ocr_confidence, read, content)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (store, image_url) DO UPDATE SET
           product = EXCLUDED.product, handle = EXCLUDED.handle, product_url = EXCLUDED.product_url, position = EXCLUDED.position,
           ocr_confidence = EXCLUDED.ocr_confidence, read = EXCLUDED.read, content = EXCLUDED.content, updated_at = now()
         WHERE portal_nutrition_panels.status = 'pending' AND portal_nutrition_panels.edited_by = ''
         RETURNING id`,
        [p.store, p.product, p.handle, p.productUrl, p.imageUrl, p.position, p.ocrConfidence, JSON.stringify(p.read), JSON.stringify(p.content)],
      );
      return rows[0]?.id ?? null;
    },
    /** Text for a product that didn't come from a photo: copied from its page, or typed in. Starts empty and pending. */
    async addManual({ store: st, product, handle, productUrl, source, by, content = EMPTY, read = {} }) {
      const id = crypto.randomUUID();
      return (await q(
        `INSERT INTO portal_nutrition_panels (id, store, product, handle, product_url, image_url, source, position, ocr_confidence, read, content, edited_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, $8, $9, $10) RETURNING *`,
        [id, st, product, handle, productUrl, `manual:${id}`, source, JSON.stringify(read), JSON.stringify(content), by],
      )).rows[0];
    },
    /** Change the status of several panels at once (setting photos aside, or bringing them back). Only rows in fromStatus change. */
    async setMany(ids, status, fromStatus) {
      if (!ids.length) return 0;
      return (await q('UPDATE portal_nutrition_panels SET status = $2, updated_at = now() WHERE id = ANY($1::uuid[]) AND status = ANY($3::text[])', [ids, status, fromStatus])).rowCount;
    },
    /** Products marked as packs of other products (table portal_nutrition_packs, migration 024). */
    async packs(st) { return (await q('SELECT * FROM portal_nutrition_packs WHERE store = $1 ORDER BY product', [st])).rows; },
    async setPack({ store: st, key, product, handle, productUrl, items, by }) {
      return (await q(`INSERT INTO portal_nutrition_packs (store, product_key, product, handle, product_url, items, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (store, product_key) DO UPDATE SET product = EXCLUDED.product, handle = EXCLUDED.handle, product_url = EXCLUDED.product_url, items = EXCLUDED.items, updated_by = EXCLUDED.updated_by, updated_at = now()
        RETURNING *`, [st, key, product, handle, productUrl, JSON.stringify(items), by])).rows[0];
    },
    async removePack(st, key) { return (await q('DELETE FROM portal_nutrition_packs WHERE store = $1 AND product_key = $2', [st, key])).rowCount > 0; },
    async markPacksSent(st, keys) { if (!keys.length) return 0; return (await q('UPDATE portal_nutrition_packs SET sent_at = now() WHERE store = $1 AND product_key = ANY($2::text[])', [st, keys])).rowCount; },
    async list({ store: s = null, status = null } = {}) {
      const where = []; const params = [];
      if (s) { params.push(s); where.push(`store = $${params.length}`); }
      if (status) { params.push(status); where.push(`status = $${params.length}`); }
      return (await q(`SELECT ${LIST}, read->'home' AS home, (read->>'fromPage')::boolean AS from_page FROM portal_nutrition_panels ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY store, product, position, created_at LIMIT 500`, params)).rows;
    },
    async stores() {
      return (await q(`SELECT store, count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status = 'approved')::int AS approved,
        count(*) FILTER (WHERE status = 'rejected')::int AS rejected FROM portal_nutrition_panels GROUP BY store ORDER BY store`)).rows;
    },
    async get(id) { return (await q('SELECT * FROM portal_nutrition_panels WHERE id = $1', [id])).rows[0] ?? null; },
    /** Move a reading that is still waiting to the product (or named part of a pack) its label belongs to. `home` remembers where the photo is. */
    async rehome(id, { product, handle, productUrl, home }) {
      const { rowCount } = await q(
        `UPDATE portal_nutrition_panels SET product = $2, handle = $3, product_url = $4, read = COALESCE(read, '{}'::jsonb) || $5::jsonb, updated_at = now()
         WHERE id = $1 AND status = 'pending' AND edited_by = ''`,
        [id, product, handle, productUrl, JSON.stringify({ home })],
      );
      return rowCount > 0;
    },
    async saveContent(id, content, note, by, read = null) {
      return (await q(`UPDATE portal_nutrition_panels SET content = $2, note = $3, edited_by = $4, read = COALESCE($5::jsonb, read), updated_at = now() WHERE id = $1 AND status = 'pending' RETURNING *`, [id, JSON.stringify(content), note, by, read ? JSON.stringify(read) : null])).rows[0] ?? null;
    },
    async setStatus(id, status, by) {
      return (await q(`UPDATE portal_nutrition_panels SET status = $2::text, reviewed_by = $3, reviewed_at = CASE WHEN $2::text = 'pending' THEN NULL ELSE now() END,
        sent_at = CASE WHEN $2::text = 'approved' THEN sent_at ELSE NULL END, sent_by = CASE WHEN $2::text = 'approved' THEN sent_by ELSE '' END,
        sent_batch = CASE WHEN $2::text = 'approved' THEN sent_batch ELSE '' END, sent_how = CASE WHEN $2::text = 'approved' THEN sent_how ELSE '' END,
        updated_at = now() WHERE id = $1 RETURNING *`, [id, status, status === 'pending' ? '' : by])).rows[0] ?? null;
    },
    async remove(id) { return (await q('DELETE FROM portal_nutrition_panels WHERE id = $1', [id])).rowCount > 0; },
    /** Record that approved panels went to their store. Status and content are left alone: they stay approved. */
    async markSent(ids, { batch, by, how }) {
      if (!ids.length) return 0;
      return (await q(`UPDATE portal_nutrition_panels SET sent_at = now(), sent_by = $2, sent_batch = $3, sent_how = $4 WHERE id = ANY($1::uuid[]) AND status = 'approved'`, [ids, by, batch, how])).rowCount;
    },
  };
}

function memRepo(store) {
  store._nutrition ??= new Map();
  const db = store._nutrition;
  store._nutritionPacks ??= new Map();
  const packs = store._nutritionPacks;
  const now = () => new Date().toISOString();
  const order = (a, b) => `${a.store}|${a.product}|${String(a.position).padStart(4, '0')}`.localeCompare(`${b.store}|${b.product}|${String(b.position).padStart(4, '0')}`);
  const copy = (r) => (r ? structuredClone(r) : null);
  return {
    async saveRead(p) {
      const old = [...db.values()].find((r) => r.store === p.store && r.image_url === p.imageUrl);
      if (old && (old.status !== 'pending' || old.edited_by)) return null;
      const row = {
        id: old?.id ?? crypto.randomUUID(), created_at: old?.created_at ?? now(), updated_at: now(), store: p.store, product: p.product, handle: p.handle,
        product_url: p.productUrl, image_url: p.imageUrl, source: 'photo', position: p.position, ocr_confidence: p.ocrConfidence, read: structuredClone(p.read),
        content: structuredClone(p.content), status: 'pending', note: '', edited_by: '', reviewed_by: '', reviewed_at: null, sent_at: null, sent_by: '', sent_batch: '', sent_how: '',
      };
      db.set(row.id, row);
      return row.id;
    },
    async addManual({ store: st, product, handle, productUrl, source, by, content = EMPTY, read = {} }) {
      const id = crypto.randomUUID();
      const row = { id, created_at: now(), updated_at: now(), store: st, product, handle, product_url: productUrl, image_url: `manual:${id}`, source, position: 0, ocr_confidence: 0, read: structuredClone(read),
        content: structuredClone(content), status: 'pending', note: '', edited_by: by, reviewed_by: '', reviewed_at: null, sent_at: null, sent_by: '', sent_batch: '', sent_how: '' };
      db.set(id, row);
      return copy(row);
    },
    async setMany(ids, status, fromStatus) {
      let n = 0;
      for (const id of ids) { const r = db.get(id); if (r && fromStatus.includes(r.status)) { r.status = status; r.updated_at = now(); n += 1; } }
      return n;
    },
    async packs(st) { return [...packs.values()].filter((r) => r.store === st).sort((a, b) => a.product.localeCompare(b.product)).map(copy); },
    async setPack({ store: st, key, product, handle, productUrl, items, by }) {
      const row = { store: st, product_key: key, product, handle, product_url: productUrl, items: structuredClone(items), updated_by: by, updated_at: now(), sent_at: packs.get(`${st}|${key}`)?.sent_at ?? null };
      packs.set(`${st}|${key}`, row); return copy(row);
    },
    async removePack(st, key) { return packs.delete(`${st}|${key}`); },
    async markPacksSent(st, keys) { let n = 0; for (const k of keys) { const r = packs.get(`${st}|${k}`); if (r) { r.sent_at = now(); n += 1; } } return n; },
    async list({ store: s = null, status = null } = {}) {
      return [...db.values()].filter((r) => (!s || r.store === s) && (!status || r.status === status)).sort(order).map((r) => { const c = copy(r); c.home = c.read?.home ?? null; c.from_page = !!c.read?.fromPage; delete c.read; return c; });
    },
    async stores() {
      const by = new Map();
      for (const r of db.values()) { const x = by.get(r.store) ?? { store: r.store, pending: 0, approved: 0, rejected: 0 }; if (r.status in x) x[r.status] += 1; by.set(r.store, x); }
      return [...by.values()].sort((a, b) => a.store.localeCompare(b.store));
    },
    async get(id) { return copy(db.get(id)); },
    async rehome(id, { product, handle, productUrl, home }) {
      const r = db.get(id);
      if (!r || r.status !== 'pending' || r.edited_by) return false;
      Object.assign(r, { product, handle, product_url: productUrl, read: { ...(r.read ?? {}), home: structuredClone(home) }, updated_at: now() });
      return true;
    },
    async saveContent(id, content, note, by, read = null) {
      const r = db.get(id); if (!r || r.status !== 'pending') return null;
      Object.assign(r, { content: structuredClone(content), note, edited_by: by, updated_at: now() });
      if (read) r.read = structuredClone(read);
      return copy(r);
    },
    async setStatus(id, status, by) {
      const r = db.get(id); if (!r) return null;
      Object.assign(r, { status, reviewed_by: status === 'pending' ? '' : by, reviewed_at: status === 'pending' ? null : now(), updated_at: now() });
      if (status !== 'approved') Object.assign(r, { sent_at: null, sent_by: '', sent_batch: '', sent_how: '' });
      return copy(r);
    },
    async remove(id) { return db.delete(id); },
    async markSent(ids, { batch, by, how }) {
      let n = 0;
      for (const id of ids) { const r = db.get(id); if (r && r.status === 'approved') { Object.assign(r, { sent_at: now(), sent_by: by, sent_batch: batch, sent_how: how }); n += 1; } }
      return n;
    },
  };
}

const repos = new WeakMap();
export function nutritionRepo(store) {
  let repo = repos.get(store);
  if (!repo) { repo = store.kind === 'postgres' ? pgRepo(store) : memRepo(store); repos.set(store, repo); }
  return repo;
}

export default nutritionRepo;
