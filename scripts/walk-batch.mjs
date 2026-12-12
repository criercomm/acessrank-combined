#!/usr/bin/env node
/**
 * Run the keyboard walk-through on a list of stores, one after another, and save a summary.
 *
 *   npm run walk:batch                          # every store in scripts/walk-stores.json
 *   npm run walk:batch -- --only fishwife        # just the stores whose address contains "fishwife"
 *   npm run walk:batch -- --list my-stores.json  # another list, same shape as walk-stores.json
 *
 * Results go to walk-results/<date and time>/: one JSON file per store, plus Summary.md (a table per store,
 * how many stores had each problem, and every finding) and Summary.csv. Each store is saved as soon as it
 * finishes, so stopping part way (Ctrl+C) keeps what's done. walk-results/ is not committed to git.
 *
 * Each store takes one to two minutes. Like a single walk-through, it adds one item to each store's cart,
 * removes it again and never goes to checkout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWalkthrough, closeWalkBrowser, PATTERNS } from '../server/lib/walkthrough.js';
import { closeBrowser } from '../server/lib/browser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const listFile = path.resolve(opt('--list') || path.join(here, 'walk-stores.json'));
const only = (opt('--only') || '').toLowerCase();
const { stores = [] } = JSON.parse(fs.readFileSync(listFile, 'utf8'));
const todo = stores.filter((s) => !only || s.url.toLowerCase().includes(only));
if (!todo.length) { console.error(`No stores to walk${only ? ` matching "${only}"` : ''} in ${listFile}.`); process.exit(1); }

const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '');
const outDir = path.join(root, 'walk-results', stamp);
fs.mkdirSync(outDir, { recursive: true });
const host = (u) => { try { const x = new URL(u); return x.hostname.replace(/^www\./, '') + (x.port ? `-${x.port}` : ''); } catch { return u; } };

const done = [];
let stopping = false;
process.on('SIGINT', () => { if (stopping) process.exit(130); stopping = true; console.log('\nStopping after this store. Press Ctrl+C again to stop now.'); });

console.log(`Walking ${todo.length} store${todo.length === 1 ? '' : 's'}. Results: ${path.relative(root, outDir)}/\n`);
for (const [i, s] of todo.entries()) {
  if (stopping) break;
  const name = host(s.url);
  process.stdout.write(`[${i + 1}/${todo.length}] ${name} ... `);
  const t0 = Date.now();
  let r;
  try {
    r = await runWalkthrough(s.url, { product: s.product || null });
  } catch (err) {
    r = { ok: false, url: s.url, error: err.code || 'error', message: String(err.message || err).split('\n')[0], durationMs: Date.now() - t0, findings: [], steps: [], counts: {} };
  }
  await closeWalkBrowser(); // a fresh browser for each store, so one store's crash can't spoil the next
  r.note = s.note || '';
  fs.writeFileSync(path.join(outDir, `${String(i + 1).padStart(2, '0')} ${name}.json`), JSON.stringify(r, null, 2));
  done.push({ name, r });
  const secs = Math.round((r.durationMs || 0) / 1000);
  console.log(r.ok === false
    ? `couldn't walk it: ${r.message} (${secs}s)`
    : `${r.findings.length} findings (${r.counts.high || 0} high, ${r.counts.medium || 0} medium, ${r.counts.low || 0} low), ${r.steps.filter((x) => x.status === 'skipped').length} steps skipped, ${secs}s`);
  writeSummary();
}
await closeBrowser();
writeSummary();
console.log(`\nDone. Open ${path.relative(root, path.join(outDir, 'Summary.md'))}`);
process.exit(0);

function writeSummary() {
  const esc = (t) => String(t ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
  const L = [];
  L.push(`# Walk-through batch, ${stamp}`, '', `${done.length} of ${todo.length} stores walked.`, '');
  L.push('## Stores', '', '| Store | Theme | Apps | Time | High | Medium | Low | Problems found | Steps skipped |', '|---|---|---|---|---|---|---|---|---|');
  for (const { name, r } of done) {
    if (r.ok === false) { L.push(`| ${name} | | | ${Math.round(r.durationMs / 1000)}s | | | | Couldn't walk it: ${esc(r.message)} | |`); continue; }
    const pats = [...new Set(r.findings.map((f) => f.pattern))].sort().join(' ');
    const skipped = r.steps.filter((x) => x.status === 'skipped').map((x) => x.label.replace(/^(Product page|Home page|Cart page): /, '')).join('; ');
    L.push(`| ${name} | ${esc(r.site?.theme || r.site?.platform || '')} ${esc(r.site?.themeVersion || '')} | ${esc((r.site?.apps || []).join(', '))} | ${Math.round(r.durationMs / 1000)}s | ${r.counts.high || 0} | ${r.counts.medium || 0} | ${r.counts.low || 0} | ${pats} | ${esc(skipped)} |`);
  }
  const walked = done.filter((d) => d.r.ok !== false);
  L.push('', '## How many stores had each problem', '', '| Pattern | Problem | Stores | Which |', '|---|---|---|---|');
  for (const id of Object.keys(PATTERNS)) {
    const hit = walked.filter((d) => d.r.findings.some((f) => f.pattern === id)).map((d) => d.name);
    L.push(`| ${id} | ${esc(PATTERNS[id].title)} | ${hit.length} of ${walked.length} | ${hit.join(', ')} |`);
  }
  L.push('', '## Every finding');
  for (const { name, r } of done) {
    L.push('', `### ${name}`, '');
    if (r.ok === false) { L.push(`Couldn't walk it: ${r.message}`); continue; }
    if (r.note) L.push(`_${r.note}_`, '');
    for (const f of r.findings) {
      L.push(`- **${f.severity}** ${f.pattern} · ${f.step}: ${f.detail}${f.count > 1 ? ` (×${f.count})` : ''}${f.element?.selector ? `  \n  \`${String(f.element.selector).slice(0, 140)}\`` : ''}`);
    }
    const notes = r.steps.filter((x) => x.status !== 'done' && x.note);
    if (notes.length) { L.push('', 'Steps:'); for (const x of notes) L.push(`- ${x.status}: ${x.label}: ${x.note}`); }
  }
  fs.writeFileSync(path.join(outDir, 'Summary.md'), L.join('\n') + '\n');
  const csv = [['store', 'theme', 'pattern', 'severity', 'step', 'detail', 'count', 'element'].join(',')];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  for (const { name, r } of walked) for (const f of r.findings) csv.push([name, r.site?.theme || '', f.pattern, f.severity, f.step, f.detail, f.count, f.element?.selector || ''].map(q).join(','));
  fs.writeFileSync(path.join(outDir, 'Summary.csv'), csv.join('\n') + '\n');
}
