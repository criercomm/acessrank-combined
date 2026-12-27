/**
 * Storage for prospecting (server/lib/crm.js), over Postgres or the in-memory store.
 *
 * The tables are small and alike, so one set of generic calls covers them all. Table and column
 * names come only from the lists below, never from a request.
 */

const TABLES = {
  prospects: { table: 'crm_prospects', touch: true, fields: ['company', 'website', 'domain', 'contact_name', 'contact_title', 'email', 'phone', 'category', 'platform', 'widget', 'location', 'priority', 'stage', 'owner', 'source', 'background', 'next_step', 'next_step_on', 'last_contact_at', 'last_contact_by', 'last_contact_how', 'tries', 'follow_up_at', 'do_not_contact', 'sample', 'added_by'],
    defaults: { priority: 'B', stage: 'new', next_step_on: null, last_contact_at: null, tries: 0, follow_up_at: null, do_not_contact: false, sample: false } },
  events: { table: 'crm_events', fields: ['updated_at', 'prospect_id', 'happened_at', 'kind', 'detail', 'actor', 'actor_email'], defaults: { updated_at: null, happened_at: 'now' } },
  pitches: { table: 'crm_pitches', touch: true, fields: ['name', 'kind', 'use_for', 'owner', 'subject', 'body', 'created_by', 'updated_by'], defaults: { kind: 'pitch' } },
  emails: { table: 'crm_emails', touch: true, fields: ['prospect_id', 'mailbox', 'direction', 'kind', 'status', 'try_number', 'pitch_id', 'reply_to_id', 'from_email', 'from_name', 'to_email', 'subject', 'body', 'error', 'written_by', 'approved_by', 'via', 'sent_at', 'read_at', 'graph_id', 'internet_id', 'conversation_id', 'web_link'],
    defaults: { direction: 'out', kind: 'pitch', status: 'draft', try_number: 0, pitch_id: null, reply_to_id: null, sent_at: null, read_at: null } },
};
/** One row per key: signatures, mailbox connections, suppressed addresses, settings. */
const KEYED = {
  signatures: { table: 'crm_signatures', key: 'mailbox', fields: ['fields', 'updated_by'], json: ['fields'] },
  mailboxes: { table: 'crm_mailboxes', key: 'mailbox', fields: ['connected_by', 'connected_at', 'tokens', 'synced_at', 'error'], json: [] },
  suppressed: { table: 'crm_suppressed', key: 'email', fields: ['reason'], json: [] },
  settings: { table: 'crm_settings', key: 'key', fields: ['value', 'updated_by'], json: ['value'] },
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pick = (obj, allowed) => Object.fromEntries(Object.entries(obj).filter(([k, v]) => allowed.includes(k) && v !== undefined));

/* ===================================================================== postgres === */

function pgRepo(store) {
  const q = (text, params) => store.query(text, params);
  const where = (t, match) => {
    const keys = Object.keys(match).filter((k) => k === 'id' || TABLES[t].fields.includes(k));
    if (keys.length !== Object.keys(match).length) throw new Error('crm: unknown column');
    const params = []; const parts = [];
    for (const k of keys) {
      if (Array.isArray(match[k])) { params.push(match[k]); parts.push(`${k}::text = ANY($${params.length}::text[])`); }
      else { params.push(match[k]); parts.push(`${k} = $${params.length}`); }
    }
    return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
  };
  return {
    async list(t, match = {}) {
      const w = where(t, match);
      return (await q(`SELECT * FROM ${TABLES[t].table} ${w.sql} ORDER BY created_at, id`, w.params)).rows;
    },
    /** Just the id and address of the prospects with one of these addresses, oldest first. Samples don't count. */
    async prospectIdsByEmail(emails) {
      if (!emails.length) return [];
      return (await q("SELECT id, email FROM crm_prospects WHERE email = ANY($1::text[]) AND email <> '' AND NOT sample ORDER BY created_at, id", [emails])).rows;
    },
    /** Which prospect each of these mail threads belongs to. */
    async threadOwners(mailbox, ids) {
      if (!ids.length) return [];
      return (await q(`SELECT e.conversation_id, e.prospect_id FROM crm_emails e JOIN crm_prospects p ON p.id = e.prospect_id
        WHERE e.mailbox = $1 AND e.conversation_id = ANY($2::text[]) AND e.conversation_id <> '' AND p.email <> '' AND NOT p.sample ORDER BY e.created_at, e.id`, [mailbox, ids])).rows;
    },
    async get(t, id) { return UUID.test(String(id)) ? (await q(`SELECT * FROM ${TABLES[t].table} WHERE id = $1`, [id])).rows[0] ?? null : null; },
    async insert(t, row) {
      const f = pick(row, TABLES[t].fields); const keys = Object.keys(f);
      return (await q(`INSERT INTO ${TABLES[t].table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT DO NOTHING RETURNING *`, keys.map((k) => f[k]))).rows[0] ?? null;
    },
    async update(t, id, changes) {
      const f = pick(changes, TABLES[t].fields); const keys = Object.keys(f);
      if (!keys.length) return this.get(t, id);
      const sets = keys.map((k, i) => `${k} = $${i + 2}`);
      if (TABLES[t].touch) sets.push('updated_at = now()');
      return (await q(`UPDATE ${TABLES[t].table} SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => f[k])])).rows[0] ?? null;
    },
    async remove(t, id) { return (await q(`DELETE FROM ${TABLES[t].table} WHERE id = $1`, [id])).rowCount; },
    /** Move one email from any of `from` to `to`, or return null. Whoever gets the row is the only one that sends it. */
    async claimEmail(id, from, to) {
      return (await q('UPDATE crm_emails SET status = $3, error = \'\', updated_at = now() WHERE id = $1 AND status = ANY($2::text[]) RETURNING *', [id, from, to])).rows[0] ?? null;
    },
    /** Take a prospect's due follow-up, so two machines never draft it twice. */
    async claimFollowUp(now) {
      return (await q(`UPDATE crm_prospects SET follow_up_at = NULL, updated_at = now()
        WHERE id = (SELECT id FROM crm_prospects WHERE follow_up_at <= $1 AND NOT do_not_contact ORDER BY follow_up_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [now])).rows[0] ?? null;
    },

    async getKey(t, key) { return (await q(`SELECT * FROM ${KEYED[t].table} WHERE ${KEYED[t].key} = $1`, [key])).rows[0] ?? null; },
    async listKeys(t) { return (await q(`SELECT * FROM ${KEYED[t].table}`)).rows; },
    async putKey(t, key, row) {
      const d = KEYED[t]; const f = pick(row, d.fields); const keys = Object.keys(f);
      const set = keys.length ? `DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}` : 'DO NOTHING';
      await q(`INSERT INTO ${d.table} (${[d.key, ...keys].join(', ')}) VALUES (${['', ...keys].map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT (${d.key}) ${set}`,
        [key, ...keys.map((k) => (d.json.includes(k) ? JSON.stringify(f[k]) : f[k]))]);
    },
    async removeKey(t, key) { await q(`DELETE FROM ${KEYED[t].table} WHERE ${KEYED[t].key} = $1`, [key]); },

    /** The newest free check anyone has run on this site, if there is one. */
    async latestScan(origins) {
      return (await q(`SELECT created_at, score_overall, score_a11y, violations_total, pages_scanned FROM scans
        WHERE origin = ANY($1::text[]) AND status = 'ok' ORDER BY created_at DESC LIMIT 1`, [origins])).rows[0] ?? null;
    },
  };
}

/* ======================================================================= memory === */

function memRepo(store) {
  const db = store.crm ??= { prospects: new Map(), events: new Map(), pitches: new Map(), emails: new Map(), signatures: new Map(), mailboxes: new Map(), suppressed: new Map(), settings: new Map() };
  const copy = (v) => (v ? structuredClone(v) : null);
  const blank = (t) => Object.fromEntries(TABLES[t].fields.map((f) => {
    const d = TABLES[t].defaults?.[f];
    return [f, d === 'now' ? new Date() : d !== undefined ? d : ''];
  }));
  const fits = (row, match) => Object.entries(match).every(([k, v]) => (Array.isArray(v) ? v.includes(row[k]) : row[k] === v));
  return {
    async prospectIdsByEmail(emails) { return (await this.list('prospects')).filter((p) => p.email && !p.sample && emails.includes(p.email)).map((p) => ({ id: p.id, email: p.email })); },
    async threadOwners(mailbox, ids) {
      const real = new Set((await this.list('prospects')).filter((p) => p.email && !p.sample).map((p) => p.id));
      return (await this.list('emails', { mailbox })).filter((e) => e.conversation_id && ids.includes(e.conversation_id) && real.has(e.prospect_id)).map((e) => ({ conversation_id: e.conversation_id, prospect_id: e.prospect_id }));
    },
    async list(t, match = {}) { return [...db[t].values()].filter((r) => fits(r, match)).map(copy); },
    async get(t, id) { return copy(db[t].get(id)); },
    async insert(t, row) {
      if (t === 'emails' && row.graph_id && [...db.emails.values()].some((e) => e.graph_id === row.graph_id && e.mailbox === row.mailbox && e.prospect_id === row.prospect_id)) return null;
      const full = { id: globalThis.crypto.randomUUID(), created_at: new Date(), ...blank(t), ...pick(row, TABLES[t].fields) };
      if (TABLES[t].touch) full.updated_at = new Date();
      db[t].set(full.id, full); return copy(full);
    },
    async update(t, id, changes) {
      const row = db[t].get(id); if (!row) return null;
      Object.assign(row, pick(changes, TABLES[t].fields)); if (TABLES[t].touch) row.updated_at = new Date();
      return copy(row);
    },
    async remove(t, id) {
      const had = db[t].delete(id);
      if (t === 'prospects') for (const child of ['events', 'emails']) for (const [k, r] of db[child]) if (r.prospect_id === id) db[child].delete(k);
      if (t === 'pitches') for (const e of db.emails.values()) if (e.pitch_id === id) e.pitch_id = null;
      return had ? 1 : 0;
    },
    async claimEmail(id, from, to) { const r = db.emails.get(id); if (!r || !from.includes(r.status)) return null; r.status = to; r.error = ''; r.updated_at = new Date(); return copy(r); },
    async claimFollowUp(now) {
      const r = [...db.prospects.values()].filter((p) => p.follow_up_at && new Date(p.follow_up_at) <= now && !p.do_not_contact).sort((a, b) => new Date(a.follow_up_at) - new Date(b.follow_up_at))[0];
      if (!r) return null; r.follow_up_at = null; return copy(r);
    },
    async getKey(t, key) { return copy(db[t].get(key)); },
    async listKeys(t) { return [...db[t].values()].map(copy); },
    async putKey(t, key, row) { db[t].set(key, { ...(db[t].get(key) ?? {}), [KEYED[t].key]: key, ...structuredClone(pick(row, KEYED[t].fields)), updated_at: new Date() }); },
    async removeKey(t, key) { db[t].delete(key); },
    async latestScan(origins) {
      for (const o of origins) { const s = await store.findCachedScan?.(o, 24 * 365); if (s) return s; }
      return null;
    },
  };
}

export const crmRepo = (store) => (store.kind === 'postgres' ? pgRepo(store) : memRepo(store));
