/**
 * Roughly how much the database is sending us, by query, written to the log once an hour.
 *
 * Supabase bills for bytes leaving the database but only shows a daily total. This says which query they
 * came from. Look for "database usage" in `fly logs`. Sizes are estimates: a text answer is about its own length.
 */
import { log } from './logger.js';

const seen = new Map(); let since = Date.now();

const sizeOf = (v) => {
  if (v == null) return 1;
  if (typeof v === 'string') return v.length;
  if (Buffer.isBuffer(v)) return v.length * 2; // bytes travel as hex
  if (v instanceof Date) return 29;
  if (typeof v === 'object') { try { return JSON.stringify(v).length; } catch { return 0; } }
  return String(v).length;
};

export function countRows(text, rows) {
  if (!rows?.length) return;
  let bytes = 0; for (const r of rows) for (const k in r) bytes += sizeOf(r[k]) + 4;
  const key = String(typeof text === 'string' ? text : text?.text).replace(/\s+/g, ' ').trim().slice(0, 110);
  const had = seen.get(key) ?? { bytes: 0, times: 0 }; had.bytes += bytes; had.times += 1; seen.set(key, had);
  if (Date.now() - since >= 3600_000) report();
}

/** The biggest queries since the last report. */
export function usage(top = 8) {
  const all = [...seen].map(([query, v]) => ({ query, ...v })).sort((a, b) => b.bytes - a.bytes);
  return { totalMb: +(all.reduce((n, x) => n + x.bytes, 0) / 1048576).toFixed(2), top: all.slice(0, top).map((x) => ({ mb: +(x.bytes / 1048576).toFixed(2), times: x.times, query: x.query })) };
}
function report() {
  const minutes = Math.round((Date.now() - since) / 60_000); const u = usage();
  seen.clear(); since = Date.now();
  log.info('database usage', { minutes, ...u });
}
