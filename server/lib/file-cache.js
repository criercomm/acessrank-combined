/**
 * A copy of files the database holds, kept on this machine's own disk.
 *
 * Portal files (social images and videos, client files, reports) live in Postgres. Supabase charges for every
 * byte that leaves the database, so a file is fetched once and served from disk after that. The disk is
 * emptied by each deploy, which is fine: this is only ever a copy, and anything missing is fetched again.
 *
 * The key must change whenever the bytes change (an id for files that are never edited in place, an id plus a
 * timestamp for those that are). Access checks happen before this is called, on the database's own row.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = Number(process.env.FILE_CACHE_MB || 1024) * 1024 * 1024;
let dir = null;
const waiting = new Map();

async function folder() {
  if (dir) return dir;
  dir = path.join(process.env.FILE_CACHE_DIR || os.tmpdir(), 'accessrank-files');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The bytes for `key`, from disk or from `load()`. `load` returns a Buffer, or null when there is no such file. */
export async function cachedFile(key, load) {
  if (waiting.has(key)) return waiting.get(key);
  const job = (async () => {
    let file = null;
    try {
      file = path.join(await folder(), crypto.createHash('sha256').update(String(key)).digest('hex'));
      const data = await fs.readFile(file);
      const now = new Date(); fs.utimes(file, now, now).catch(() => {});
      return data;
    } catch { /* not here yet, or the disk can't be used: ask the database */ }
    const data = await load();
    if (!data) return null;
    if (file) {
      // Written beside and renamed, so a half-written file is never served.
      const part = `${file}.${crypto.randomUUID()}.part`;
      try { await fs.writeFile(part, data, { mode: 0o600 }); await fs.rename(part, file); await trim(); }
      catch { fs.rm(part, { force: true }).catch(() => {}); }
    }
    return data;
  })();
  waiting.set(key, job);
  try { return await job; } finally { waiting.delete(key); }
}

/** Keep the folder under its limit, dropping what was used longest ago. */
async function trim() {
  const root = await folder(); const files = [];
  for (const name of await fs.readdir(root)) {
    try { const s = await fs.stat(path.join(root, name)); files.push({ name, size: s.size, at: s.mtimeMs }); } catch { /* just removed */ }
  }
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) {
    if (total <= MAX_BYTES) break;
    await fs.rm(path.join(root, f.name), { force: true }); total -= f.size;
  }
}

/**
 * One file column, by the smallest route: Postgres sends raw bytes as text at twice their size, and base64 at
 * about 1.35 times. `table` and `column` are always written in the code, never taken from a request.
 */
export async function readBytes(query, table, column, where, params) {
  const row = (await query(`SELECT encode(${column}, 'base64') AS b FROM ${table} WHERE ${where}`, params)).rows[0];
  return row?.b == null ? null : Buffer.from(row.b, 'base64');
}

/** Answer with a file: "not changed" when the browser already has it, and part of it when a video player asks for part. */
export function sendFile(req, res, { data, type, tag }) {
  if (type) res.setHeader('Content-Type', type);
  if (tag) res.setHeader('ETag', tag);
  res.setHeader('Accept-Ranges', 'bytes');
  const range = req.headers.range ? req.range(data.length) : undefined;
  if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
    const { start, end } = range[0];
    res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${data.length}`);
    return res.end(data.subarray(start, end + 1));
  }
  if (range === -1) { res.setHeader('Content-Range', `bytes */${data.length}`); return res.status(416).end(); }
  return res.send(data);
}

/** True when the browser's own copy is still right, and the 304 has been sent. Checked before the bytes are read. */
export function notChanged(req, res, tag) {
  // The browser may keep a copy but must ask each time, so signing out still shuts the door.
  res.setHeader('Cache-Control', 'private, no-cache');
  if (req.headers.range || !String(req.headers['if-none-match'] ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === tag)) return false;
  res.setHeader('ETag', tag); res.status(304).end(); return true;
}
