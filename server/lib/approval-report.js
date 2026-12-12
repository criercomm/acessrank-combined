import crypto from 'node:crypto';

/**
 * Client approval reports, built from structured content instead of written by hand.
 *
 * A draft holds the report's sections as data. buildReportHtml() turns it into the one self-contained page a
 * client opens in their portal: no outside files, pictures embedded, and a small script that saves the
 * client's answers through the portal's existing approvals API (POST /api/portal/reports/:id/approvals).
 * The page is served by GET /portal/report/:id, which allows exactly the inline script and style in it.
 *
 * Everything typed by an operator is escaped. Pictures are accepted only as data: URIs of real image types.
 */

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const text = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
const IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
export const IMAGE_MAX_BYTES = 900 * 1024;
export const DECISIONS_MAX = 20;
export const PANELS_MAX = 20;
const one = (v, max) => text(v, max).replace(/\s+/g, ' ');
const link = (v) => { const u = text(v, 600); return /^https:\/\/[^\s"'<>]+$/.test(u) ? u : ''; };

function picture(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = typeof raw.src === 'string' && raw.src.length <= IMAGE_MAX_BYTES * 1.4 && IMAGE.test(raw.src) ? raw.src : '';
  if (!src) return null;
  return { src, alt: text(raw.alt, 300) };
}
const rows = (list, max) => (Array.isArray(list) ? list : []).slice(0, max)
  .map((r) => ({ change: text(r?.change, 160), meaning: text(r?.meaning, 1200) })).filter((r) => r.change || r.meaning);
const lines = (list, max) => (Array.isArray(list) ? list : []).slice(0, max).map((l) => text(l, 600)).filter(Boolean);

/** Whatever was sent, reduced to the fields a report has. Nothing else is kept. */
export function cleanDraft(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const used = new Set();
  const decisions = (Array.isArray(d.decisions) ? d.decisions : []).slice(0, DECISIONS_MAX).map((x, i) => {
    let key = /^[a-z][a-z0-9_-]{0,31}$/.test(String(x?.key ?? '')) ? String(x.key) : `d${i + 1}`;
    while (used.has(key)) key = `d${crypto.randomBytes(3).toString('hex')}`;
    used.add(key);
    const options = lines(x?.options, 6).map((o) => o.slice(0, 200));
    return {
      key, title: text(x?.title, 200), why: text(x?.why, 3000), kind: x?.kind === 'choice' && options.length >= 2 ? 'choice' : 'approve',
      options: x?.kind === 'choice' ? options : [], before: picture(x?.before), after: picture(x?.after),
      beforeNote: text(x?.beforeNote, 300), afterNote: text(x?.afterNote, 300), source: text(x?.source, 120),
    };
  }).filter((x) => x.title);
  // Product text the client checks and corrects line by line (ingredients and nutrition facts).
  const panels = (Array.isArray(d.panels) ? d.panels : []).slice(0, PANELS_MAX).map((x, i) => {
    let key = /^[a-z][a-z0-9_-]{0,31}$/.test(String(x?.key ?? '')) ? String(x.key) : `p${i + 1}`;
    while (used.has(key)) key = `p${crypto.randomBytes(3).toString('hex')}`;
    used.add(key);
    const labels = new Set();
    const facts = (Array.isArray(x?.rows) ? x.rows : []).slice(0, 40).map((r) => {
      let label = one(r?.label, 80);
      for (let n = 2; label && labels.has(label); n += 1) label = `${one(r?.label, 74)} (${n})`;
      labels.add(label);
      return { label, amount: one(r?.amount, 30), dv: one(r?.dv, 12), indent: Math.min(2, Math.max(0, Math.trunc(Number(r?.indent)) || 0)), bold: r?.bold === true };
    }).filter((r) => r.label);
    return {
      key, product: one(x?.product, 160), note: text(x?.note, 800), photo: link(x?.photo), image: picture(x?.image), servings: one(x?.servings, 40),
      servingSize: one(x?.servingSize ?? x?.serving_size, 80), calories: one(x?.calories, 20), rows: facts,
      ingredients: one(x?.ingredients, 3000), contains: one(x?.contains, 300),
    };
  }).filter((x) => x.product);
  const packs = (Array.isArray(d.packs) ? d.packs : []).slice(0, PANELS_MAX).map((x) => ({ product: one(x?.product, 160), items: lines(x?.items, 40).map((t) => one(t, 160)) })).filter((x) => x.product && x.items.length);
  return {
    kind: d.kind === 'nutrition' ? 'nutrition' : 'status',
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(d.date ?? '')) ? d.date : new Date().toISOString().slice(0, 10),
    intro: text(d.intro, 4000), live: rows(d.live, 30), draft: rows(d.draft, 30), decisions, panels, packs,
    notice: lines(d.notice, 20), next: lines(d.next, 20),
  };
}

/** What stops a draft from being published. */
export function draftProblems(title, data) {
  const out = [];
  if (String(title ?? '').trim().length < 2) out.push('Give the report a title.');
  if (!data.intro) out.push('Write the opening section, "Where things stand".');
  if (!data.decisions.length && !data.live.length && !data.draft.length && !data.panels.length) out.push('Add at least one change, one decision or one product\u2019s text.');
  for (const x of data.decisions) if (!x.why) out.push(`Decision "${x.title}" has no explanation.`);
  return out;
}

const paras = (t) => t.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

const STYLE = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#17182c;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:32px 24px 24px}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 24px;align-items:center;padding-bottom:18px;border-bottom:1px solid #d6d8e2}
.brand{font-weight:800;font-size:22px;letter-spacing:-.01em}
.top small{color:#4a4d63;font-size:14px}
h1{margin:28px 0 4px;font-size:32px;line-height:1.2}
.date{margin:0 0 8px;color:#4a4d63}
h2{margin:44px 0 10px;padding-top:26px;border-top:1px solid #d6d8e2;font-size:23px;line-height:1.25}
h3{margin:30px 0 8px;font-size:19px;line-height:1.3}
p{margin:0 0 14px}
ul{margin:0 0 14px;padding-left:22px}
li{margin:0 0 6px}
table{width:100%;border-collapse:collapse;margin:6px 0 14px}
th,td{padding:10px 12px 10px 0;border-bottom:1px solid #d6d8e2;text-align:left;vertical-align:top}
thead th{border-bottom:2px solid #17182c;font-size:15px}
tbody th{width:30%;font-weight:700}
.pair{display:flex;flex-wrap:wrap;gap:20px;margin:14px 0 6px}
.pair figure{flex:1 1 300px;min-width:0;margin:0}
.pair img{display:block;max-width:100%;height:auto;border:1px solid #9a9db0}
.pair figcaption{margin-top:6px;font-size:15px;color:#4a4d63}
.pair b{color:#17182c}
fieldset{margin:14px 0 0;padding:0;border:0}
legend{padding:0;font-weight:700}
.opt{display:flex;gap:10px;align-items:flex-start;min-height:44px;padding:9px 0}
.opt input{width:22px;height:22px;margin:2px 0 0;flex:none;accent-color:#17182c}
label.block{display:block;margin:10px 0 4px;font-weight:700}
textarea,input[type=text]{width:100%;padding:10px 12px;border:1px solid #5d6078;border-radius:6px;background:#fff;color:#17182c;font:inherit}
textarea{min-height:84px;resize:vertical}
:focus-visible{outline:3px solid #17182c;outline-offset:2px}
button{min-height:48px;margin-top:14px;padding:12px 26px;border:2px solid #17182c;border-radius:8px;background:#ffd04d;color:#17182c;font-family:inherit;font-size:17px;font-weight:700;line-height:1.2;cursor:pointer}
button:hover{background:#ffdc7a}
.status{margin:14px 0 0;font-weight:700}
.status[data-kind=error]{color:#a11212}
.saved{margin:0 0 6px;color:#4a4d63;font-size:15px}
.answers li{margin-bottom:10px}
details.panel{border-bottom:1px solid #d6d8e2}
details.panel>summary{min-height:48px;padding:12px 0;cursor:pointer}
details.panel>summary h3{display:inline;margin:0}
.wrap a{color:#17182c}
.pstate{margin-left:10px;color:#4a4d63;font-size:15px}
.pbody{padding:2px 0 22px}
.ask{padding:10px 14px;border:1px solid #17182c;border-radius:6px;background:#fff6d6}
.label{margin:0 0 16px}
.label img{display:block;max-width:100%;height:auto;border:1px solid #9a9db0}
.label figcaption{margin-top:6px;font-size:15px;color:#4a4d63}
.trio{display:flex;flex-wrap:wrap;gap:4px 18px}
.trio>div{flex:1 1 170px;min-width:0}
textarea[data-field]{min-height:124px}
.facts caption{padding:18px 0 4px;text-align:left;font-weight:700}
.facts tbody th{width:44%;font-weight:400}
.facts tbody th.b{font-weight:700}
.facts .i1{padding-left:18px}
.facts .i2{padding-left:36px}
.facts td{padding-top:6px;padding-bottom:6px}
.facts td input[type=text]{min-width:64px;padding:7px 9px}
button.plain{min-height:40px;margin-top:4px;padding:8px 16px;border-width:1px;background:#fff;font-size:15px}
button.plain:hover{background:#eef0f6}
@media print{button,.send{display:none}}
`;

const SCRIPT = `
(function () {
  var id = (location.pathname.match(/[0-9a-f-]{36}/i) || [''])[0];
  var api = '/api/portal/reports/' + id + '/approvals';
  var form = document.querySelector('[data-form]');
  var status = document.querySelector('[data-status]');
  var answers = document.querySelector('[data-answers]');
  var nameBox = document.getElementById('signer');
  function say(text, kind) { status.textContent = text; status.setAttribute('data-kind', kind || ''); }
  function items() { return Array.prototype.slice.call(document.querySelectorAll('[data-item]')); }
  function fields(box) { return Array.prototype.slice.call(box.querySelectorAll('[data-field]')); }
  function orig(f) { return f.getAttribute('data-orig') || ''; }
  function val(f) { return f.value.replace(/\\s+/g, ' ').trim(); }
  function changed(box) { return fields(box).filter(function (f) { return val(f) !== orig(f); }); }
  function quote(v) { return v ? '\u201c' + v + '\u201d' : '(blank)'; }
  function changeLines(box) { return changed(box).map(function (f) { return f.getAttribute('data-field') + ': ' + quote(orig(f)) + ' \u2192 ' + quote(val(f)); }); }
  function mark(box, auto) {
    var n = changed(box).length;
    box.querySelector('[data-changed]').textContent = n ? n + (n === 1 ? ' value is' : ' values are') + ' different from what is on your site now.' : '';
    box.querySelector('[data-undo]').hidden = !n;
    if (auto && n) box.querySelector('input[type=radio][value=changes]').checked = true;
  }
  // A saved answer for a product carries the corrections as readable lines; this puts them back in the boxes.
  function restore(box, comment) {
    var all = fields(box); all.forEach(function (f) { f.value = orig(f); });
    var lines = String(comment || '').split('\\n'); var note = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (note.length) { note.push(line); continue; }
      if (line === 'Corrections:') continue;
      if (line.indexOf('Note: ') === 0) { note.push(line.slice(6)); continue; }
      var at = line.lastIndexOf(' \u2192 '); var hit = null;
      if (at > 0) all.forEach(function (f) { if (line.indexOf(f.getAttribute('data-field') + ': ') === 0) hit = f; });
      if (hit) { var v = line.slice(at + 3); hit.value = v === '(blank)' ? '' : v.replace(/^\u201c/, '').replace(/\u201d$/, ''); } else note.push(line);
    }
    box.querySelector('[data-comment]').value = note.join('\\n');
    mark(box, false);
  }
  function words(box, a) {
    if (box.getAttribute('data-kind') === 'panel') return a.decision === 'approve' ? 'Approved as shown' : a.decision === 'changes' ? 'Corrections sent' : 'Note only';
    return a.choice || (a.decision === 'approve' ? 'Approved' : a.decision === 'changes' ? 'Changes requested' : 'Comment only');
  }
  function show(list, closed) {
    var byKey = {}; (list || []).forEach(function (a) { byKey[a.key] = a; });
    items().forEach(function (box) {
      var a = byKey[box.getAttribute('data-item')]; var note = box.querySelector('[data-saved]'); var state = box.querySelector('[data-state]');
      if (!a) { note.textContent = ''; return; }
      var pick = box.querySelector('input[type=radio][value="' + (a.choice || a.decision).replace(/"/g, '') + '"]') || box.querySelector('input[type=radio][value="' + a.decision + '"]');
      if (pick) pick.checked = true;
      if (box.getAttribute('data-kind') === 'panel') restore(box, a.comment); else box.querySelector('[data-comment]').value = a.comment || '';
      note.textContent = 'Saved answer: ' + words(box, a) + (a.signerName ? ', by ' + a.signerName : '');
      if (state) state.textContent = words(box, a);
    });
    while (answers.firstChild) answers.removeChild(answers.firstChild);
    items().forEach(function (box) {
      var a = byKey[box.getAttribute('data-item')]; var li = document.createElement('li');
      li.textContent = box.getAttribute('data-title') + ': ' + (a ? words(box, a) + (a.comment ? '. ' + (box.getAttribute('data-kind') === 'panel' ? '' : 'Comment: ') + a.comment.replace(/\\n/g, '; ') : '') : 'Not answered yet');
      answers.appendChild(li);
    });
    if (closed) { say('This approval is closed and no longer takes answers.', ''); form.querySelector('button[type=submit]').disabled = true; }
  }
  Array.prototype.forEach.call(document.querySelectorAll('a[href^="#h-"]'), function (a) {
    a.addEventListener('click', function () { var h = document.getElementById(a.getAttribute('href').slice(1)); var box = h && h.parentNode && h.parentNode.parentNode; if (box && box.tagName === 'DETAILS') box.open = true; });
  });
  items().forEach(function (box) {
    if (box.getAttribute('data-kind') !== 'panel') return;
    box.addEventListener('input', function (event) { if (event.target.hasAttribute('data-field')) mark(box, true); });
    box.querySelector('[data-undo]').addEventListener('click', function () {
      fields(box).forEach(function (f) { f.value = orig(f); }); mark(box, false);
      box.querySelector('[data-changed]').textContent = 'Your corrections to this product were undone.';
    });
  });
  function load() {
    return fetch(api, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.ok) show(d.items, d.closed); });
  }
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var out = []; var problem = null;
    items().forEach(function (box) {
      var picked = box.querySelector('input[type=radio]:checked'); var comment = box.querySelector('[data-comment]').value.trim();
      var base = { key: box.getAttribute('data-item'), title: box.getAttribute('data-title'), choice: '', decidedAt: new Date().toISOString() };
      if (box.getAttribute('data-kind') === 'panel') {
        var lines = changeLines(box); var name = box.getAttribute('data-title');
        if (!picked && !lines.length && !comment) return;
        if (picked && picked.value === 'approve' && lines.length && !problem) problem = { box: box, text: name + ': you changed ' + lines.length + (lines.length === 1 ? ' value' : ' values') + ' but chose \u201cApprove as shown\u201d. Choose \u201cUse my corrections\u201d, or press \u201cUndo my corrections\u201d.' };
        if (picked && picked.value === 'changes' && !lines.length && !comment && !problem) problem = { box: box, text: name + ': you chose \u201cUse my corrections\u201d but nothing is changed. Correct a value, or write a note.' };
        base.comment = (lines.length ? 'Corrections:\\n' + lines.join('\\n') : '') + (comment ? (lines.length ? '\\n' : '') + 'Note: ' + comment : '');
        if (base.comment.length > 4800 && !problem) problem = { box: box, text: name + ': that is more than one answer can hold. Send the longer corrections to your Accessrank team by email.' };
        base.decision = lines.length ? 'changes' : picked ? picked.value : 'comment';
        out.push(base); return;
      }
      if (!picked && !comment) return;
      var isChoice = box.getAttribute('data-kind') === 'choice';
      base.decision = !picked ? 'comment' : isChoice ? (picked.value === 'changes' ? 'changes' : 'approve') : picked.value;
      base.choice = isChoice && picked && picked.value !== 'changes' ? picked.value : ''; base.comment = comment;
      out.push(base);
    });
    if (problem) { problem.box.open = true; say(problem.text, 'error'); problem.box.querySelector('input[type=radio]').focus(); return; }
    if (!nameBox.value.trim()) { say('Enter your name. It is recorded with each answer.', 'error'); nameBox.focus(); return; }
    if (!out.length) { say('Choose an answer or write a comment on at least one item first.', 'error'); return; }
    say('Saving…', '');
    fetch(api, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ name: nameBox.value.trim(), items: out }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok || !res.d.ok) { say(res.d && res.d.error ? res.d.error : 'Your answers could not be saved. Please try again.', 'error'); return; }
        show(res.d.items, false);
        say('Saved. ' + (res.d.saved || 0) + ' answer' + (res.d.saved === 1 ? '' : 's') + ' recorded. You can change them until this approval is closed.', '');
      })
      .catch(function () { say('Your answers could not be saved. Check your connection and try again.', 'error'); });
  });
  load().catch(function () {});
})();
`;

/** The page a client opens. `clientName` and `title` are shown as typed; `data` must have been through cleanDraft(). */
export function buildReportHtml({ clientName, title, data }) {
  const changeTable = (list) => `<table><thead><tr><th scope="col">Change</th><th scope="col">What it means</th></tr></thead><tbody>${
    list.map((r) => `<tr><th scope="row">${esc(r.change)}</th><td>${esc(r.meaning).replace(/\n/g, '<br>')}</td></tr>`).join('')}</tbody></table>`;
  const fig = (pic, label, note) => (pic ? `<figure><img src="${pic.src}" alt="${esc(pic.alt || `${label}: ${note || 'screenshot'}`)}"><figcaption><b>${label}.</b> ${esc(note)}</figcaption></figure>` : '');
  const decision = (x, i) => {
    const name = `a-${x.key}`;
    const opts = x.kind === 'choice'
      ? [...x.options.map((o) => [o, o]), ['changes', 'None of these: request changes']]
      : [['approve', 'Approve'], ['changes', 'Request changes']];
    return `<section data-item="${esc(x.key)}" data-kind="${x.kind}" data-title="${esc(x.title)}">
<h3 id="h-${esc(x.key)}">${i + 1}. ${esc(x.title)}</h3>
${paras(x.why)}
${x.before || x.after ? `<div class="pair">${fig(x.before, 'Before', x.beforeNote)}${fig(x.after, 'After', x.afterNote)}</div>` : ''}
<fieldset><legend>Your answer for item ${i + 1}</legend>
${opts.map(([value, label], n) => `<div class="opt"><input type="radio" name="${esc(name)}" id="${esc(name)}-${n}" value="${esc(value)}"><label for="${esc(name)}-${n}">${esc(label)}</label></div>`).join('\n')}
</fieldset>
<label class="block" for="c-${esc(x.key)}">Comments (optional)</label>
<textarea id="c-${esc(x.key)}" data-comment></textarea>
<p class="saved" data-saved></p>
</section>`;
  };
  const field = (id, name, value, extra = '') => `<input type="text" id="${id}" data-field="${esc(name)}" data-orig="${esc(value)}" value="${esc(value)}"${extra}>`;
  const panel = (x) => {
    const k = esc(x.key); const name = `a-${x.key}`;
    return `<details class="panel"${x.note ? ' open' : ''} data-item="${k}" data-kind="panel" data-title="${esc(x.product)}">
<summary><h3 id="h-${k}">${esc(x.product)}</h3><span class="pstate" data-state>${x.note ? 'Needs your check' : 'No issues found'}</span></summary>
<div class="pbody">
${x.note ? `<p class="ask"><b>Please check:</b> ${esc(x.note).replace(/\n/g, '<br>')}</p>` : ''}
${x.image ? `<figure class="label"><img src="${x.image.src}" alt="${esc(x.image.alt || `Photo of the label for ${x.product}`)}"><figcaption>The label photo we read this from. Compare it with the boxes below.${x.photo ? ` <a href="${esc(x.photo)}" target="_blank" rel="noopener noreferrer">Open it full size (opens in a new tab)</a>` : ''}</figcaption></figure>`
  : x.photo ? `<p><a href="${esc(x.photo)}" target="_blank" rel="noopener noreferrer">Open the label photo we read this from (opens in a new tab)</a></p>` : ''}
<div class="trio">
<div><label class="block" for="${k}-sv">Servings per container</label>${field(`${k}-sv`, 'Servings per container', x.servings)}</div>
<div><label class="block" for="${k}-ss">Serving size</label>${field(`${k}-ss`, 'Serving size', x.servingSize)}</div>
<div><label class="block" for="${k}-ca">Calories</label>${field(`${k}-ca`, 'Calories', x.calories)}</div>
</div>
${x.rows.length ? `<table class="facts"><caption>Nutrition facts for ${esc(x.product)}</caption>
<thead><tr><th scope="col">Nutrient</th><th scope="col">Amount</th><th scope="col">% Daily Value</th></tr></thead>
<tbody>${x.rows.map((r, n) => `<tr><th scope="row" class="${r.bold ? 'b' : ''}${r.indent ? ` i${r.indent}` : ''}">${esc(r.label)}</th>
<td>${field(`${k}-a${n}`, `${r.label} amount`, r.amount, ` aria-label="${esc(r.label)} amount"`)}</td>
<td>${field(`${k}-d${n}`, `${r.label} % Daily Value`, r.dv, ` aria-label="${esc(r.label)} percent daily value"`)}</td></tr>`).join('\n')}</tbody></table>` : ''}
<label class="block" for="${k}-in">Ingredients, exactly as on the label</label>
<textarea id="${k}-in" data-field="Ingredients" data-orig="${esc(x.ingredients)}">${esc(x.ingredients)}</textarea>
<label class="block" for="${k}-co">“Contains” allergen line</label>
${field(`${k}-co`, 'Contains', x.contains)}
<p class="saved" data-changed></p>
<p><button type="button" class="plain" data-undo hidden>Undo my corrections</button></p>
<fieldset><legend>Your answer for ${esc(x.product)}</legend>
<div class="opt"><input type="radio" name="${esc(name)}" id="${esc(name)}-0" value="approve"><label for="${esc(name)}-0">Approve as shown</label></div>
<div class="opt"><input type="radio" name="${esc(name)}" id="${esc(name)}-1" value="changes"><label for="${esc(name)}-1">Use my corrections</label></div>
</fieldset>
<label class="block" for="c-${k}">Note for us (optional)</label>
<textarea id="c-${k}" data-comment></textarea>
<p class="saved" data-saved></p>
</div>
</details>`;
  };
  const asks = data.decisions.length + data.panels.length;
  // Products with a question from us come first and start opened; the rest start closed.
  const flagged = data.panels.filter((x) => x.note); const clean = data.panels.filter((x) => !x.note);
  const links = (l) => `<ul>${l.map((x) => `<li><a href="#h-${esc(x.key)}">${esc(x.product)}</a></li>`).join('')}</ul>`;
  const list = (l) => `<ul>${l.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
<header class="top"><span class="brand">Accessrank</span><small>Access &amp; Discovery Solutions · accessrank.ai</small></header>
<main>
<h1>${esc(title)}</h1>
<p class="date">${esc(clientName)} · ${esc(longDate(data.date))}</p>
<h2>Where things stand</h2>
${paras(data.intro)}
${data.live.length ? `<h2>Already live on your store</h2>${changeTable(data.live)}` : ''}
${data.draft.length ? `<h2>Ready in the draft theme, not live until you review</h2>${changeTable(data.draft)}` : ''}
${asks ? `<form data-form novalidate>
${data.decisions.length ? `<h2>What we need from you</h2>
<p>${data.decisions.length === 1 ? 'There is one decision' : `There are ${data.decisions.length} decisions`} below. Choose an answer for each, add a comment if you like, then save at the end. You can come back and change an answer until we close this approval.</p>
${data.decisions.map(decision).join('\n')}` : ''}
${data.panels.length ? `<h2>${flagged.length ? 'Product text that needs your check' : 'Your product text'}</h2>
<p>This is the ingredients and nutrition text for ${data.panels.length === 1 ? 'one product' : `${data.panels.length} products`}, typed out from your labels and compared with the label photos.</p>
${flagged.length ? `<p><b>${flagged.length === 1 ? 'One product has' : `${flagged.length} products have`} something we need you to check.</b> ${flagged.length === 1 ? 'It is' : 'They are'} open below, with our question at the top:</p>
${links(flagged)}` : ''}
${clean.length ? `<p>${flagged.length ? `We found no issues with the other ${clean.length === 1 ? 'product' : clean.length}` : 'We found no issues'}. You don’t need to answer for ${clean.length === 1 ? 'it' : 'these'}, but you can open ${clean.length === 1 ? 'it' : 'any of them'} to read or correct the text:</p>
${links(clean)}` : ''}
${data.packs.length ? `<p>${data.packs.length === 1 ? 'One product is a pack' : 'These products are packs'} of the products above. A pack\u2019s page shows the text of each product in it, so there is nothing separate to check:</p>
<ul>${data.packs.map((k) => `<li><b>${esc(k.product)}</b> shows the text for ${esc(k.items.join(', '))}.</li>`).join('')}</ul>` : ''}
<p>If something is wrong, correct it right in the box, choose an answer, and save at the end. Your corrections come to us first. We check them, update your site, and tell you when they are live. Nothing on your site changes the moment you press save.</p>
${[...flagged, ...clean].map(panel).join('\n')}` : ''}
<div class="send">
<h2>Send your approvals and comments</h2>
<label class="block" for="signer">Your name</label>
<input type="text" id="signer" autocomplete="name">
<p><button type="submit">Save my answers</button></p>
<p class="status" data-status role="status"></p>
</div>
<h3>Your answers</h3>
<ul class="answers" data-answers></ul>
</form>` : ''}
${data.notice.length ? `<h2>What shoppers will notice</h2>${list(data.notice)}` : ''}
${data.next.length ? `<h2>What happens next</h2>${list(data.next)}` : ''}
</main>
</div>
${asks ? `<script>${SCRIPT}</script>` : ''}
</body>
</html>
`;
}

/* --- where drafts are kept (table portal_report_drafts, migration 022), with the same contract in memory --- */
const out = (r) => (r ? { id: r.id, clientId: r.client_id, title: r.title, data: r.data, status: r.status, reportId: r.report_id ?? null,
  createdBy: r.created_by, updatedBy: r.updated_by, publishedAt: r.published_at ?? null, createdAt: r.created_at, updatedAt: r.updated_at } : null);
const MEM = new WeakMap();

export function draftRepo(store) {
  if (store.kind === 'postgres') {
    const q = (t, p) => store.query(t, p);
    return {
      async list(clientIds) { return (await q('SELECT id, client_id, title, status, report_id, created_by, updated_by, published_at, created_at, updated_at FROM portal_report_drafts WHERE client_id = ANY($1::uuid[]) ORDER BY updated_at DESC', [clientIds])).rows.map(out); },
      async get(id) { return out((await q('SELECT * FROM portal_report_drafts WHERE id = $1', [id])).rows[0]); },
      async create({ clientId, title, data, by }) { return out((await q('INSERT INTO portal_report_drafts (client_id, title, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $4) RETURNING *', [clientId, title, JSON.stringify(data), by])).rows[0]); },
      async save(id, { title, data, by }) { return out((await q("UPDATE portal_report_drafts SET title = $2, data = $3, updated_by = $4, updated_at = now() WHERE id = $1 AND status = 'draft' RETURNING *", [id, title, JSON.stringify(data), by])).rows[0]); },
      async published(id, reportId, by) { return out((await q("UPDATE portal_report_drafts SET status = 'published', report_id = $2, updated_by = $3, published_at = now(), updated_at = now() WHERE id = $1 RETURNING *", [id, reportId, by])).rows[0]); },
      async remove(id) { return (await q("DELETE FROM portal_report_drafts WHERE id = $1 AND status = 'draft'", [id])).rowCount > 0; },
    };
  }
  if (!MEM.has(store)) MEM.set(store, new Map());
  const db = MEM.get(store); const now = () => new Date().toISOString();
  const copy = (r) => (r ? out(structuredClone(r)) : null);
  return {
    async list(clientIds) { return [...db.values()].filter((r) => clientIds.includes(r.client_id)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((r) => { const c = copy(r); delete c.data; return c; }); },
    async get(id) { return copy(db.get(id)); },
    async create({ clientId, title, data, by }) { const r = { id: crypto.randomUUID(), client_id: clientId, title, data, status: 'draft', report_id: null, created_by: by, updated_by: by, published_at: null, created_at: now(), updated_at: now() }; db.set(r.id, r); return copy(r); },
    async save(id, { title, data, by }) { const r = db.get(id); if (!r || r.status !== 'draft') return null; Object.assign(r, { title, data, updated_by: by, updated_at: now() }); return copy(r); },
    async published(id, reportId, by) { const r = db.get(id); if (!r) return null; Object.assign(r, { status: 'published', report_id: reportId, updated_by: by, published_at: now(), updated_at: now() }); return copy(r); },
    async remove(id) { const r = db.get(id); if (!r || r.status !== 'draft') return false; return db.delete(id); },
  };
}
