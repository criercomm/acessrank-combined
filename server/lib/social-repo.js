/**
 * Storage for the social posting engine and the blog, over Postgres or the in-memory store.
 *
 * Same contract both ways, so the routes and the scheduler never know which one they have.
 * Rows come back in the database's shape (snake_case); server/lib/social.js turns them into
 * what the API sends.
 */

import { cachedFile, readBytes } from './file-cache.js';

const POST_FIELDS = ['plan_date', 'bucket', 'title', 'angle', 'cta', 'status', 'notes', 'sources', 'alt_text', 'version', 'created_by_name', 'updated_by_name'];
const VARIANT_FIELDS = ['enabled', 'body', 'first_comment', 'link', 'media_mode', 'media_ids', 'scheduled_at', 'publish_status', 'external_id', 'external_url', 'error', 'posted_at'];
const ASSET_FIELDS = ['post_id', 'kind', 'slide', 'name', 'layout', 'content_type', 'data', 'bytes', 'alt_text', 'notes', 'added_by_name'];
const BLOG_FIELDS = ['slug', 'title', 'description', 'body_md', 'author', 'bucket', 'related_url', 'status', 'published_at', 'updated_by_name'];
const JSON_FIELDS = new Set(['sources', 'media_ids', 'layout']);

const pick = (obj, allowed) => Object.fromEntries(Object.entries(obj).filter(([k, v]) => allowed.includes(k) && v !== undefined));

/* ===================================================================== postgres === */

function pgRepo(store) {
  const q = (text, params) => store.query(text, params);
  const val = (k, v) => (JSON_FIELDS.has(k) ? JSON.stringify(v ?? (k === 'layout' ? {} : [])) : v);

  function insertSql(table, fields, returning = '*') {
    const keys = Object.keys(fields);
    return {
      text: `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING ${returning}`,
      params: keys.map((k) => val(k, fields[k])),
    };
  }
  function updateSql(table, id, fields, touch = true, returning = '*') {
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `${k} = $${i + 2}`);
    if (touch) sets.push('updated_at = now()');
    return { text: `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $1 RETURNING ${returning}`, params: [id, ...keys.map((k) => val(k, fields[k]))] };
  }
  const assetCols = 'id, created_at, updated_at, post_id, kind, slide, name, layout, content_type, bytes, alt_text, notes, added_by_name';

  return {
    async listPosts() { return (await q('SELECT * FROM social_posts ORDER BY plan_date NULLS LAST, created_at')).rows; },
    async getPost(id) { return (await q('SELECT * FROM social_posts WHERE id = $1', [id])).rows[0] ?? null; },
    async insertPost(fields) { const s = insertSql('social_posts', pick(fields, POST_FIELDS)); return (await q(s.text, s.params)).rows[0]; },
    async updatePost(id, fields) {
      const f = pick(fields, POST_FIELDS);
      if (!Object.keys(f).length) return this.getPost(id);
      const s = updateSql('social_posts', id, f); return (await q(s.text, s.params)).rows[0] ?? null;
    },
    async deletePost(id) { await q('DELETE FROM social_posts WHERE id = $1', [id]); },

    async listVariants(postId) { return (await q('SELECT * FROM social_variants WHERE post_id = $1', [postId])).rows; },
    async listAllVariants() { return (await q('SELECT * FROM social_variants')).rows; },
    async getVariant(id) { return (await q('SELECT * FROM social_variants WHERE id = $1', [id])).rows[0] ?? null; },
    async upsertVariant(postId, platform, fields) {
      const f = pick(fields, VARIANT_FIELDS);
      const keys = Object.keys(f);
      const cols = ['post_id', 'platform', ...keys];
      const params = [postId, platform, ...keys.map((k) => val(k, f[k]))];
      const updates = keys.length ? keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ') : 'platform = EXCLUDED.platform';
      return (await q(`INSERT INTO social_variants (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
        ON CONFLICT (post_id, platform) DO UPDATE SET ${updates} RETURNING *`, params)).rows[0];
    },
    async updateVariant(id, fields) {
      const f = pick(fields, VARIANT_FIELDS);
      if (!Object.keys(f).length) return this.getVariant(id);
      const s = updateSql('social_variants', id, f, false); return (await q(s.text, s.params)).rows[0] ?? null;
    },
    /** Take one due variant for publishing, so two machines can never post the same one. */
    async claimDue(now) {
      return (await q(`UPDATE social_variants SET publish_status = 'posting', error = ''
        WHERE id = (SELECT v.id FROM social_variants v JOIN social_posts p ON p.id = v.post_id
                    WHERE v.publish_status = 'queued' AND v.enabled AND v.scheduled_at <= $1 AND p.status = 'scheduled'
                    ORDER BY v.scheduled_at LIMIT 1 FOR UPDATE OF v SKIP LOCKED)
        RETURNING *`, [now])).rows[0] ?? null;
    },

    async listAssets(postId) {
      const where = postId === undefined ? '' : postId === null ? 'WHERE post_id IS NULL' : 'WHERE post_id = $1';
      return (await q(`SELECT ${assetCols} FROM social_assets ${where} ORDER BY kind, slide, created_at`, postId ? [postId] : [])).rows;
    },
    async getAsset(id, withData = false) {
      const row = (await q(`SELECT ${assetCols} FROM social_assets WHERE id = $1`, [id])).rows[0] ?? null;
      // An uploaded file is never replaced under the same id, so its bytes need fetching only once.
      if (row && withData) row.data = row.kind === 'design' ? null : await cachedFile(`asset:${id}`, () => readBytes(q, 'social_assets', 'data', 'id = $1', [id]));
      return row;
    },
    async insertAsset(fields) {
      const s = insertSql('social_assets', pick(fields, ASSET_FIELDS), assetCols);
      return (await q(s.text, s.params)).rows[0];
    },
    async updateAsset(id, fields) {
      const { data, ...f } = pick(fields, ASSET_FIELDS); // the bytes never change once uploaded
      if (!Object.keys(f).length) return this.getAsset(id);
      const s = updateSql('social_assets', id, f, true, assetCols);
      return (await q(s.text, s.params)).rows[0] ?? null;
    },
    async deleteAsset(id) { await q('DELETE FROM social_assets WHERE id = $1', [id]); },

    async putRender(assetId, format, { width, height, png }) {
      await q(`INSERT INTO social_renders (asset_id, format, width, height, png) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (asset_id, format) DO UPDATE SET width = EXCLUDED.width, height = EXCLUDED.height, png = EXCLUDED.png, rendered_at = now()`,
      [assetId, format, width, height, png]);
    },
    async getRender(assetId, format, withData = true) {
      const row = (await q('SELECT asset_id, format, width, height, rendered_at FROM social_renders WHERE asset_id = $1 AND format = $2', [assetId, format])).rows[0] ?? null;
      if (row && withData) {
        row.png = await cachedFile(`render:${assetId}:${format}:${new Date(row.rendered_at).getTime()}`, () => readBytes(q, 'social_renders', 'png', 'asset_id = $1 AND format = $2', [assetId, format]));
        if (!row.png) return null;
      }
      return row;
    },
    async renderedFormats(assetIds) {
      if (!assetIds.length) return [];
      return (await q('SELECT asset_id, format, width, height, rendered_at FROM social_renders WHERE asset_id = ANY($1::uuid[])', [assetIds])).rows;
    },

    async listApprovals(postId) { return (await q('SELECT * FROM social_approvals WHERE post_id = $1 ORDER BY approved_at', [postId])).rows; },
    async listAllApprovals() { return (await q('SELECT * FROM social_approvals')).rows; },
    async addApproval(row) {
      await q(`INSERT INTO social_approvals (post_id, version, approver_email, approver_name, override) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (post_id, version, approver_email) DO UPDATE SET override = social_approvals.override OR EXCLUDED.override`,
      [row.post_id, row.version, row.approver_email, row.approver_name, Boolean(row.override)]);
    },
    async removeApproval(postId, version, email) {
      await q('DELETE FROM social_approvals WHERE post_id = $1 AND version = $2 AND approver_email = $3', [postId, version, email]);
    },

    async getSetting(key) { return (await q('SELECT value FROM social_settings WHERE key = $1', [key])).rows[0]?.value ?? null; },
    async setSetting(key, value, by = '') {
      await q(`INSERT INTO social_settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [key, JSON.stringify(value), by]);
    },
    async addLog(row) { await q('INSERT INTO social_log (post_id, actor, action, detail) VALUES ($1, $2, $3, $4)', [row.post_id ?? null, row.actor ?? '', row.action, row.detail ?? '']); },
    async listLog(postId, limit = 50) { return (await q('SELECT * FROM social_log WHERE post_id = $1 ORDER BY at DESC, id DESC LIMIT $2', [postId, limit])).rows; },

    async listBlog() { return (await q('SELECT * FROM blog_posts ORDER BY COALESCE(published_at, updated_at) DESC')).rows; },
    async getBlog(id) { return (await q('SELECT * FROM blog_posts WHERE id = $1', [id])).rows[0] ?? null; },
    async getBlogBySlug(slug) { return (await q('SELECT * FROM blog_posts WHERE slug = $1', [slug])).rows[0] ?? null; },
    async insertBlog(fields) { const s = insertSql('blog_posts', pick(fields, BLOG_FIELDS)); return (await q(s.text, s.params)).rows[0]; },
    async updateBlog(id, fields) {
      const f = pick(fields, BLOG_FIELDS);
      if (!Object.keys(f).length) return this.getBlog(id);
      const s = updateSql('blog_posts', id, f); return (await q(s.text, s.params)).rows[0] ?? null;
    },
    async deleteBlog(id) { await q('DELETE FROM blog_posts WHERE id = $1', [id]); },
  };
}

/* ======================================================================= memory === */

function memRepo(store) {
  const db = store.social ??= {
    posts: new Map(), variants: new Map(), assets: new Map(), renders: new Map(),
    approvals: [], log: [], blog: new Map(), logId: 0, settings: new Map(),
  };
  const uuid = () => crypto.randomUUID();
  const now = () => new Date();
  const copy = (row) => (row ? structuredClone(row) : null);
  const noData = (row) => { if (!row) return null; const { data, ...rest } = row; return copy(rest); };
  const byDateThenCreated = (a, b) => {
    const da = a.plan_date ? String(a.plan_date) : '9999'; const dbb = b.plan_date ? String(b.plan_date) : '9999';
    return da === dbb ? a.created_at - b.created_at : da < dbb ? -1 : 1;
  };

  return {
    async listPosts() { return [...db.posts.values()].sort(byDateThenCreated).map(copy); },
    async getPost(id) { return copy(db.posts.get(id)); },
    async insertPost(fields) {
      const row = {
        id: uuid(), created_at: now(), updated_at: now(), plan_date: null, bucket: 'lawsuit', title: '', angle: '', cta: 'check',
        status: 'idea', notes: '', sources: [], alt_text: '', version: 1, created_by_name: '', updated_by_name: '', ...pick(fields, POST_FIELDS),
      };
      db.posts.set(row.id, row); return copy(row);
    },
    async updatePost(id, fields) {
      const row = db.posts.get(id); if (!row) return null;
      Object.assign(row, pick(fields, POST_FIELDS), { updated_at: now() }); return copy(row);
    },
    async deletePost(id) {
      db.posts.delete(id);
      for (const [k, v] of db.variants) if (v.post_id === id) db.variants.delete(k);
      for (const [k, v] of db.assets) if (v.post_id === id) { db.assets.delete(k); this._dropRenders(k); }
      db.approvals = db.approvals.filter((a) => a.post_id !== id);
      db.log = db.log.filter((l) => l.post_id !== id);
    },
    _dropRenders(assetId) { for (const key of [...db.renders.keys()]) if (key.startsWith(`${assetId}:`)) db.renders.delete(key); },

    async listVariants(postId) { return [...db.variants.values()].filter((v) => v.post_id === postId).map(copy); },
    async listAllVariants() { return [...db.variants.values()].map(copy); },
    async getVariant(id) { return copy(db.variants.get(id)); },
    async upsertVariant(postId, platform, fields) {
      let row = [...db.variants.values()].find((v) => v.post_id === postId && v.platform === platform);
      if (!row) {
        row = { id: uuid(), post_id: postId, platform, enabled: true, body: '', first_comment: '', link: '', media_mode: 'designs', media_ids: [],
          scheduled_at: null, publish_status: 'draft', external_id: '', external_url: '', error: '', posted_at: null };
        db.variants.set(row.id, row);
      }
      Object.assign(row, pick(fields, VARIANT_FIELDS)); return copy(row);
    },
    async updateVariant(id, fields) { const row = db.variants.get(id); if (!row) return null; Object.assign(row, pick(fields, VARIANT_FIELDS)); return copy(row); },
    async claimDue(at) {
      const due = [...db.variants.values()]
        .filter((v) => v.publish_status === 'queued' && v.enabled && v.scheduled_at && new Date(v.scheduled_at) <= at && db.posts.get(v.post_id)?.status === 'scheduled')
        .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at))[0];
      if (!due) return null;
      due.publish_status = 'posting'; due.error = ''; return copy(due);
    },

    async listAssets(postId) {
      return [...db.assets.values()]
        .filter((a) => postId === undefined || (postId === null ? a.post_id == null : a.post_id === postId))
        .sort((a, b) => (a.kind === b.kind ? (a.slide - b.slide) || (a.created_at - b.created_at) : a.kind < b.kind ? -1 : 1))
        .map(noData);
    },
    async getAsset(id, withData = false) { const row = db.assets.get(id); return withData ? copy(row) : noData(row); },
    async insertAsset(fields) {
      const row = { id: uuid(), created_at: now(), updated_at: now(), post_id: null, kind: 'design', slide: 0, name: '', layout: {}, content_type: '',
        data: null, bytes: 0, alt_text: '', notes: '', added_by_name: '', ...pick(fields, ASSET_FIELDS) };
      db.assets.set(row.id, row); return noData(row);
    },
    async updateAsset(id, fields) { const row = db.assets.get(id); if (!row) return null; Object.assign(row, pick(fields, ASSET_FIELDS), { updated_at: now() }); return noData(row); },
    async deleteAsset(id) { db.assets.delete(id); this._dropRenders(id); },

    async putRender(assetId, format, { width, height, png }) { db.renders.set(`${assetId}:${format}`, { asset_id: assetId, format, width, height, png, rendered_at: now() }); },
    async getRender(assetId, format) { return db.renders.get(`${assetId}:${format}`) ?? null; },
    async renderedFormats(assetIds) {
      return [...db.renders.values()].filter((r) => assetIds.includes(r.asset_id)).map(({ png, ...rest }) => ({ ...rest }));
    },

    async listApprovals(postId) { return db.approvals.filter((a) => a.post_id === postId).map(copy); },
    async listAllApprovals() { return db.approvals.map(copy); },
    async addApproval(row) {
      const had = db.approvals.find((a) => a.post_id === row.post_id && a.version === row.version && a.approver_email === row.approver_email);
      if (had) { had.override = Boolean(had.override || row.override); return; }
      db.approvals.push({ ...row, override: Boolean(row.override), approved_at: now() });
    },
    async removeApproval(postId, version, email) {
      db.approvals = db.approvals.filter((a) => !(a.post_id === postId && a.version === version && a.approver_email === email));
    },

    async getSetting(key) { return db.settings.has(key) ? JSON.parse(JSON.stringify(db.settings.get(key))) : null; },
    async setSetting(key, value) { db.settings.set(key, JSON.parse(JSON.stringify(value))); },
    async addLog(row) { db.log.push({ id: ++db.logId, at: now(), post_id: row.post_id ?? null, actor: row.actor ?? '', action: row.action, detail: row.detail ?? '' }); },
    async listLog(postId, limit = 50) { return db.log.filter((l) => l.post_id === postId).sort((a, b) => b.id - a.id).slice(0, limit).map(copy); },

    async listBlog() {
      const key = (r) => new Date(r.published_at ?? r.updated_at).getTime();
      return [...db.blog.values()].sort((a, b) => key(b) - key(a)).map(copy);
    },
    async getBlog(id) { return copy(db.blog.get(id)); },
    async getBlogBySlug(slug) { return copy([...db.blog.values()].find((b) => b.slug === slug)); },
    async insertBlog(fields) {
      const f = pick(fields, BLOG_FIELDS);
      if ([...db.blog.values()].some((b) => b.slug === f.slug)) { const e = new Error('duplicate slug'); e.code = '23505'; throw e; }
      const row = { id: uuid(), created_at: now(), updated_at: now(), slug: '', title: '', description: '', body_md: '', author: 'jp', bucket: 'lawsuit',
        related_url: '', status: 'draft', published_at: null, updated_by_name: '', ...f };
      db.blog.set(row.id, row); return copy(row);
    },
    async updateBlog(id, fields) {
      const row = db.blog.get(id); if (!row) return null;
      const f = pick(fields, BLOG_FIELDS);
      if (f.slug && [...db.blog.values()].some((b) => b.slug === f.slug && b.id !== id)) { const e = new Error('duplicate slug'); e.code = '23505'; throw e; }
      Object.assign(row, f, { updated_at: now() }); return copy(row);
    },
    async deleteBlog(id) { db.blog.delete(id); },
  };
}

const repos = new WeakMap();
export function socialRepo(store) {
  if (!repos.has(store)) repos.set(store, store.kind === 'memory' ? memRepo(store) : pgRepo(store));
  return repos.get(store);
}
