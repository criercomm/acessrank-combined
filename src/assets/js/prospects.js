/* Accessrank — prospecting (/portal/prospects).
 *
 * Bundled after portal.js on portal pages. Like the other portal scripts: no framework, and every
 * value a person or a prospect typed is written as text, never as markup. Emails are previewed in a
 * sandboxed frame the server renders.
 */
(function () {
  'use strict';
  var root = document.querySelector('[data-portal-prospects]');
  if (!root) return;
  var API = '/api/portal/prospects';
  var view = root.querySelector('[data-crm-view]');
  var tabs = root.querySelector('[data-crm-tabs]');
  var status = root.querySelector('[data-portal-status]');
  var D = null;                 // everything from the server
  var who = null;               // the toggle: a mailbox, or 'both'
  var filters = { q: '', stage: '', due: '', priority: '' };
  var ticked = {};              // prospect id -> true
  var openPitch = null;         // pitch id, or 'new'
  var unsaved = [];             // { dirty(), save() } for each form on screen, so one save never loses another's typing
  var noteDrafts = {};          // prospect id -> a note typed but not saved yet
  var reviewing = null;         // going through the Outbox one draft at a time: { skipped: {} }
  var drawn = 0;                // bumps on each draw, so a late answer never overwrites a newer screen

  /* ------------------------------------------------------------ helpers --- */

  function api(method, path, body, file) {
    var options = { method: method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (file) { options.headers['Content-Type'] = 'application/octet-stream'; options.body = file; }
    else if (body !== undefined && body !== null) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
    return fetch(API + path, options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (r.ok && data.ok) return data;
        var e = new Error(data.error || 'Something went wrong. Please try again.'); e.code = data.code; e.field = data.field; throw e;
      });
    }, function () { throw new Error('We couldn’t reach the server. Check your connection and try again.'); })
      .catch(function (e) { if (e.code === 'signed_out') window.location.assign('/client-login'); throw e; });
  }
  function h(tag, props, children) {
    var n = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      var v = props[k]; if (v === null || v === undefined || v === false) return;
      if (k === 'text') n.textContent = v; else if (k === 'class') n.className = v; else if (k === 'value') n.value = v; else if (k === 'on') Object.keys(v).forEach(function (e) { n.addEventListener(e, v[e]); });
      else n.setAttribute(k, v === true ? '' : v);
    });
    (Array.isArray(children) ? children : children ? [children] : []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  function say(message, kind) {
    status.textContent = message || ''; status.classList.remove('is-error', 'is-success', 'is-working');
    if (message) status.classList.add(kind === 'error' ? 'is-error' : kind === 'busy' ? 'is-working' : 'is-success');
  }
  function oops(e) { say(e.message, 'error'); }
  function btn(label, fn, cls) { return h('button', { type: 'button', class: 'btn-small' + (cls ? ' ' + cls : ''), text: label, on: { click: function (e) { fn(e.currentTarget); } } }); }
  /** Run an async job with its button disabled, and put the button back whatever happens. */
  function working(button, label, job) {
    var text = button.textContent; button.disabled = true; if (label) button.textContent = label;
    var done = function () { button.disabled = false; if (button.textContent === label) button.textContent = text; };
    return job().then(function (v) { done(); return v; }, function (e) { done(); oops(e); });
  }
  /** A button that asks once more before it acts. */
  function sure(label, question, fn, cls) {
    var armed = null;
    var b = btn(label, function (self) {
      if (armed) { clearTimeout(armed); armed = null; self.textContent = label; self.classList.remove('btn-small--confirm'); fn(self); return; }
      self.textContent = question; self.classList.add('btn-small--confirm');
      armed = setTimeout(function () { armed = null; self.textContent = label; self.classList.remove('btn-small--confirm'); }, 5000);
    }, cls);
    return b;
  }
  var uid = 0;
  function field(label, control, hint, cls) {
    var id = control.id || 'crm-' + (++uid); control.id = id; var hid = hint ? id + '-h' : null; if (hid) control.setAttribute('aria-describedby', hid);
    return h('div', { class: 'field' + (cls ? ' ' + cls : '') }, [h('label', { 'for': id, text: label }), control, hint ? h('p', { class: 'field-hint', id: hid, text: hint }) : null]);
  }
  function input(value, props) { return h('input', Object.assign({ type: 'text', value: value || '' }, props || {})); }
  function select(entries, value, props) {
    var s = h('select', props || {}); entries.forEach(function (e) { var o = h('option', { value: e[0], text: e[1] }); if (e[0] === value) o.selected = true; s.appendChild(o); }); return s;
  }
  function plural(n, w, many) { return n + ' ' + (n === 1 ? w : many || w + 's'); }
  var PT = 'America/Los_Angeles';
  var thisYear = new Intl.DateTimeFormat('en-US', { timeZone: PT, month: 'short', day: 'numeric' });
  var otherYear = new Intl.DateTimeFormat('en-US', { timeZone: PT, month: 'short', day: 'numeric', year: 'numeric' });
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: PT }); }
  function shortDate(iso) { if (!iso) return ''; var d = new Date(iso.length === 10 ? iso + 'T20:00:00Z' : iso); return (d.toLocaleDateString('en-CA', { timeZone: PT }).slice(0, 4) === today().slice(0, 4) ? thisYear : otherYear).format(d); }
  function first(email) { var p = D.people.filter(function (x) { return x.email === email; })[0]; return p ? p.first : ''; }
  function box(email) { return D.mailboxes.filter(function (m) { return m.mailbox === email; })[0] || {}; }
  function prospect(id) { return D.prospects.filter(function (p) { return p.id === id; })[0]; }
  function stageName(k) { return (D.stages.filter(function (s) { return s[0] === k; })[0] || ['', k])[1]; }
  function people(blank) { return (blank ? [['', blank]] : []).concat(D.people.map(function (p) { return [p.email, p.first + ' (' + p.email + ')']; })); }
  function mine(owner) { return who === 'both' || owner === who; }
  function me() { return who !== 'both' ? who : D.me.mailbox || D.people[0].email; }
  function site(u) { return String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''); }
  function link(label, href) { return h('a', { href: href, target: '_blank', rel: 'noopener' }, [label, h('span', { class: 'crm-sr', text: ' (opens in a new tab)' })]); }
  function remember(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private window */ } }
  function recall(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  /* ------------------------------------------------------------- frame --- */

  var VIEWS = [['list', 'Prospects'], ['pitches', 'Pitches'], ['outbox', 'Outbox'], ['sent', 'Sent'], ['replies', 'Replies'], ['setup', 'Setup']];
  function route() { var m = /^#p-([0-9a-f-]{36})$/.exec(location.hash); if (m) return { view: 'record', id: m[1] }; var k = location.hash.slice(1); return { view: VIEWS.some(function (v) { return v[0] === k; }) ? k : 'list' }; }
  /** Change screens, with a message to show once there. */
  var arriving = '';
  function go(hash, message) { if (location.hash === hash) { draw(); if (message) say(message); } else { arriving = message || ''; location.hash = hash; } }
  function load() { return api('GET', '/').then(function (d) { D = d; return d; }); }
  function dirty() { return unsaved.some(function (u) { return u.dirty(); }); }
  function mayLeave() { return !dirty() || window.confirm('You have changes that aren’t saved. Leave them?'); }
  /** After a change: save anything else half-typed on the page, fetch again, then redraw where we are. */
  function refresh(message) {
    return Promise.all(unsaved.filter(function (u) { return u.dirty(); }).map(function (u) { return u.save(); })).then(load).then(function () { draw(); if (message) say(message); }, oops);
  }

  function drawSwitch() {
    var f = root.querySelector('[data-crm-switch]'); var legend = f.querySelector('legend'); clear(f); f.appendChild(legend);
    D.people.map(function (p) { return [p.email, p.email]; }).concat([['both', 'Both']]).forEach(function (o) {
      f.appendChild(h('label', {}, [h('input', { type: 'radio', name: 'crm-who', value: o[0], checked: who === o[0], on: { change: function () {
        if (!mayLeave()) { drawSwitch(); return; }
        who = o[0]; remember('ar-crm-who', who); ticked = {}; reviewing = null; say(''); draw(true);
      } } }), h('span', { text: o[1] })]));
    });
  }
  function drawTabs(current) {
    clear(tabs);
    var counts = { list: D.prospects.filter(function (p) { return mine(p.owner); }).length, outbox: D.outbox.filter(function (e) { return mine(e.mailbox); }).length, replies: D.replies.filter(function (e) { return mine(e.mailbox) && e.kind === 'reply' && !e.readAt; }).length };
    VIEWS.forEach(function (v) {
      var on = current === v[0] || (current === 'record' && v[0] === 'list');
      tabs.appendChild(h('a', { href: '#' + v[0], 'aria-current': on ? 'page' : null }, [v[1], counts[v[0]] ? h('span', { class: 'crm-n' }, [String(counts[v[0]]), v[0] === 'replies' ? h('span', { class: 'crm-sr', text: ' unread' }) : null]) : null]));
    });
  }
  function draw(keepFocus) {
    var r = route(); drawn++; unsaved = []; if (r.view !== 'outbox') reviewing = null; drawTabs(r.view); clear(view);
    ({ list: listView, record: recordView, pitches: pitchesView, outbox: outboxView, sent: sentView, replies: repliesView, setup: setupView })[r.view](r.id);
    if (!keepFocus) { var head = view.querySelector('h2'); if (head && document.activeElement === document.body) { head.setAttribute('tabindex', '-1'); head.focus({ preventScroll: true }); } }
  }

  /* -------------------------------------------------------------- list --- */

  function dueState(p) { if (!p.nextStepOn) return ''; return p.nextStepOn < today() ? 'overdue' : p.nextStepOn === today() ? 'today' : 'later'; }
  function shown() {
    var q = filters.q.trim().toLowerCase();
    return D.prospects.filter(function (p) {
      if (!mine(p.owner) && !(who !== 'both' && !p.owner && filters.due === 'unassigned')) return false;
      if (filters.stage && p.stage !== filters.stage) return false;
      if (filters.priority && p.priority !== filters.priority) return false;
      if (filters.due === 'due' && ['overdue', 'today'].indexOf(dueState(p)) < 0) return false;
      if (filters.due === 'none' && (p.nextStep || p.nextStepOn)) return false;
      if (filters.due === 'never' && p.lastContactAt) return false;
      if (filters.due === 'unassigned' && p.owner) return false;
      return !q || [p.company, p.contactName, p.email, p.website, p.category, p.platform, p.location, p.background].join(' ').toLowerCase().indexOf(q) >= 0;
    }).sort(function (a, b) {
      var rank = { overdue: 0, today: 1 }; var da = dueState(a); var db = dueState(b);
      var ra = da in rank ? rank[da] : 2; var rb = db in rank ? rank[db] : 2;
      return ra - rb || a.priority.localeCompare(b.priority) || a.company.localeCompare(b.company);
    });
  }
  /** Background as written, with web addresses shortened to readable links. Text only; nothing in it is treated as markup. */
  function noted(text) {
    var out = h('div', { class: 'crm-note' }); var re = /https?:\/\/[^\s<>"|]+/g; var at = 0; var m;
    while ((m = re.exec(text))) {
      var url = m[0].replace(/[.,;:)\]]+$/, ''); out.appendChild(document.createTextNode(text.slice(at, m.index)));
      var name = site(url); out.appendChild(link(name.length > 34 ? name.slice(0, 32) + '…' : name, url)); at = m.index + url.length; re.lastIndex = at;
    }
    out.appendChild(document.createTextNode(text.slice(at))); return out;
  }
  function notesCell(p, label) {
    if (!p.background) return h('small', { text: 'None' });
    var text = noted(p.background); if (p.background.length <= 150) return text;
    text.classList.add('is-short'); text.id = 'crm-note-' + p.id;
    var more = h('button', { type: 'button', class: 'link-button', text: 'More', 'aria-expanded': 'false', 'aria-controls': text.id, 'aria-label': 'More notes on ' + label, on: { click: function () {
      var open = text.classList.toggle('is-short') === false; more.textContent = open ? 'Less' : 'More'; more.setAttribute('aria-expanded', String(open)); more.setAttribute('aria-label', (open ? 'Fewer' : 'More') + ' notes on ' + label);
    } } });
    // A link cut off by the fold must not take keyboard focus where nobody can see it.
    text.addEventListener('focusin', function () { if (text.classList.contains('is-short')) more.click(); });
    return [text, more];
  }
  /* Which columns the list shows. Company always stays, since it opens the prospect. Remembered in this browser. */
  var COLUMNS = [['contact', 'Contact'], ['email', 'Email'], ['stage', 'Stage'], ['owner', 'Assigned to'], ['website', 'Website'], ['phone', 'Phone'], ['location', 'Location'], ['category', 'Sells'], ['platform', 'Platform'], ['priority', 'Priority'], ['last', 'Last contact'], ['next', 'Next step'], ['source', 'Source'], ['notes', 'Notes']];
  var USUAL = ['contact', 'email', 'stage', 'owner', 'notes'];
  var COLS_KEY = 'accessrank-crm-columns';
  var colsNow = null;           // the same choice, for a browser that won't store it
  function columns() {
    var saved = colsNow === null ? recall(COLS_KEY) : colsNow; if (saved === null) return USUAL.slice();
    var on = saved.split(','); return COLUMNS.map(function (c) { return c[0]; }).filter(function (k) { return on.indexOf(k) >= 0; });
  }
  function columnName(k) { return COLUMNS.filter(function (c) { return c[0] === k; })[0][1]; }
  function columnPicker(changed) {
    var count = h('span', { class: 'crm-n' }); var boxes = COLUMNS.map(function (c) { return h('input', { type: 'checkbox', value: c[0] }); });
    function show() { var on = columns(); boxes.forEach(function (b) { b.checked = on.indexOf(b.value) >= 0; }); count.textContent = String(on.length + 1); }
    function keep(keys) { colsNow = keys.join(','); remember(COLS_KEY, colsNow); show(); changed(); }
    boxes.forEach(function (b) { b.addEventListener('change', function () { keep(boxes.filter(function (x) { return x.checked; }).map(function (x) { return x.value; })); }); });
    var box = h('details', { class: 'crm-columns' }, [h('summary', { class: 'btn-small' }, ['Columns ', count]),
      h('fieldset', {}, [h('legend', { text: 'Show in the list' }), h('p', { class: 'crm-muted', text: 'Company always shows.' }), h('div', { class: 'crm-columns-list' }, boxes.map(function (b, i) { return h('label', { class: 'crm-check' }, [b, COLUMNS[i][1]]); })),
        h('button', { type: 'button', class: 'link-button', text: 'Back to the usual columns', on: { click: function () { keep(USUAL.slice()); } } })])]);
    box.addEventListener('keydown', function (e) { if (e.key === 'Escape' && box.open) { box.open = false; box.querySelector('summary').focus(); } });
    box.addEventListener('focusout', function (e) { if (e.relatedTarget && !box.contains(e.relatedTarget)) box.open = false; });
    show(); return box;
  }
  document.addEventListener('click', function (e) { var open = view.querySelector('.crm-columns[open]'); if (open && !open.contains(e.target)) open.open = false; });
  function listView() {
    var tools = h('div', { class: 'crm-tools', hidden: true });
    function toggleTool(name, make) { return function () { if (tools.getAttribute('data-open') === name && !tools.hidden) { tools.hidden = true; return; } clear(tools).appendChild(make()); tools.setAttribute('data-open', name); tools.hidden = false; var f = tools.querySelector('input,select'); if (f) f.focus(); }; }
    view.appendChild(h('div', { class: 'crm-top' }, [
      h('h2', { text: who === 'both' ? 'Everyone’s prospects' : first(who) + '’s prospects' }),
      h('div', { class: 'row-actions' }, [btn('Add prospect', toggleTool('add', addForm), 'btn-small--brand'), btn('Import CSV', toggleTool('import', importForm)), h('a', { class: 'btn-small', href: API + '/export.csv', text: 'Export CSV' })]),
    ]));
    view.appendChild(tools);
    if (!D.prospects.length) {
      view.appendChild(h('p', { class: 'crm-text', text: 'No prospects yet. Import a CSV, add one by hand, or load the sample list to see how everything works. The sample stores are made up, and nothing can be emailed to them.' }));
      view.appendChild(btn('Load the sample list', function (b) { working(b, 'Loading…', function () { return api('POST', '/sample').then(function (d) { return refresh(plural(d.result.added, 'sample prospect') + ' added.'); }); }); }, 'btn-small--brand'));
      return;
    }
    var samples = D.prospects.filter(function (p) { return p.sample; }).length;
    if (samples) view.appendChild(h('p', { class: 'crm-notice' }, [plural(samples, 'sample prospect') + ' with made-up addresses. Nothing can be emailed to them. ', h('button', { type: 'button', class: 'link-button', text: 'Remove the samples', on: { click: function (e) { working(e.currentTarget, 'Removing…', function () { return api('DELETE', '/sample').then(function () { return refresh('Samples removed.'); }); }); } } })]));

    var scope = D.prospects.filter(function (p) { return mine(p.owner); });
    var stageOptions = [['', 'All stages (' + scope.length + ')']].concat(D.stages.map(function (s) { return [s[0], s[1] + ' (' + scope.filter(function (p) { return p.stage === s[0]; }).length + ')']; }));
    var search = input(filters.q, { type: 'search', autocomplete: 'off' }); search.addEventListener('input', function () { filters.q = search.value; rows(); });
    function pickFilter(key, entries) { var s = select(entries, filters[key]); s.addEventListener('change', function () { filters[key] = s.value; rows(); }); return s; }
    view.appendChild(h('div', { class: 'crm-filters' }, [
      field('Search', search), field('Stage', pickFilter('stage', stageOptions)),
      field('Follow-up', pickFilter('due', [['', 'Any'], ['due', 'Due now'], ['none', 'No next step set'], ['never', 'Never contacted'], ['unassigned', 'Not assigned']])),
      field('Priority', pickFilter('priority', [['', 'Any'], ['A', 'A'], ['B', 'B'], ['C', 'C']])),
    ]));
    var bulk = h('div', { class: 'crm-bulk' }); var panel = h('div', { class: 'crm-tools', hidden: true }); var table = h('div', { class: 'crm-scroll' });
    view.appendChild(h('div', { class: 'crm-listbar' }, [bulk, columnPicker(function () { rows(); })])); view.appendChild(panel); view.appendChild(table);

    function chosen() { return Object.keys(ticked).filter(function (id) { return prospect(id); }); }
    function drawBulk() {
      clear(bulk); var n = chosen().length; var total = shown().length;
      if (!n) { panel.hidden = true; bulk.appendChild(h('p', { class: 'crm-muted', text: plural(total, 'prospect') + ' shown. Tick some to pitch, move or assign them together.' })); return; }
      var stage = select([['', 'Move to stage…']].concat(D.stages), '', { 'aria-label': 'Move ticked prospects to a stage' });
      stage.addEventListener('change', function () { if (stage.value) change({ stage: stage.value }); });
      var owner = select([['', 'Assign to…']].concat(people()), '', { 'aria-label': 'Assign ticked prospects' });
      owner.addEventListener('change', function () { if (owner.value) change({ owner: owner.value }); });
      [h('strong', { text: n + ' ticked' }), btn('Pitch ticked', function () { clear(panel).appendChild(pitchForm(chosen())); panel.hidden = false; panel.querySelector('select').focus(); }, 'btn-small--brand'), stage, owner,
        sure('Delete', 'Delete ' + n + ' for good?', function (b) { working(b, 'Deleting…', function () { return api('POST', '/bulk-delete', { ids: chosen() }).then(function (d) { ticked = {}; return refresh(plural(d.removed, 'prospect') + ' deleted.'); }); }); }, 'btn-small--danger'),
        h('button', { type: 'button', class: 'link-button', text: 'Untick all', on: { click: function () { ticked = {}; rows(); } } })].forEach(function (c) { bulk.appendChild(c); });
      function change(c) { api('POST', '/bulk', Object.assign({ ids: chosen() }, c)).then(function (d) { ticked = {}; return refresh(plural(d.changed, 'prospect') + ' updated.'); }, oops); }
    }
    function rows() {
      var list = shown(); var cols = columns(); clear(table);
      if (!list.length) { drawBulk(); table.appendChild(h('p', { class: 'crm-text', text: 'No prospects match.' })); return; }
      var all = h('input', { type: 'checkbox', 'aria-label': 'Tick every prospect shown', on: { change: function () { list.forEach(function (p) { if (all.checked) ticked[p.id] = true; else delete ticked[p.id]; }); rows(); } } });
      all.checked = list.every(function (p) { return ticked[p.id]; });
      table.appendChild(h('table', { class: 'crm-table crm-table--list' }, [
        h('thead', {}, h('tr', {}, [h('th', { scope: 'col', class: 'crm-c-tick' }, all), h('th', { scope: 'col', class: 'crm-c-company', text: 'Company' })].concat(cols.map(function (k) { return h('th', { scope: 'col', class: 'crm-c-' + k, text: columnName(k) }); })))),
        h('tbody', {}, list.map(function (p) {
          var label = p.company + (p.contactName ? ', ' + p.contactName : ''); var due = dueState(p);
          var check = h('input', { type: 'checkbox', 'aria-label': 'Tick ' + label, on: { change: function () { if (check.checked) ticked[p.id] = true; else delete ticked[p.id]; drawBulk(); } } }); check.checked = Boolean(ticked[p.id]);
          var stage = select(D.stages, p.stage, { 'aria-label': 'Stage for ' + label });
          stage.addEventListener('change', function () { api('PUT', '/' + p.id, { stage: stage.value }).then(function (d) { Object.assign(p, d.prospect); drawTabs('list'); say(label + ' moved to ' + stageName(p.stage) + '.'); }, function (e) { stage.value = p.stage; oops(e); }); });
          var owner = select([['', 'Nobody']].concat(D.people.map(function (x) { return [x.email, x.first]; })), p.owner, { 'aria-label': 'Assigned to, for ' + label });
          owner.addEventListener('change', function () { api('PUT', '/' + p.id, { owner: owner.value }).then(function (d) { Object.assign(p, d.prospect); drawTabs('list'); rows(); say(label + (p.owner ? ' assigned to ' + first(p.owner) : ' is no longer assigned to anyone') + '.'); }, function (e) { owner.value = p.owner; oops(e); }); });
          var none = function (t) { return h('small', { text: t || 'None' }); };
          var cell = {
            contact: function () { return p.contactName ? [h('span', { text: p.contactName }), p.contactTitle ? h('small', { text: p.contactTitle }) : null] : none('None yet'); },
            email: function () { return p.email || none('None yet'); }, stage: function () { return stage; }, owner: function () { return owner; }, notes: function () { return notesCell(p, label); },
            website: function () { return p.website ? link(site(p.website), p.website) : none(); }, phone: function () { return p.phone || none(); }, location: function () { return p.location || none(); }, category: function () { return p.category || none(); }, platform: function () { return p.platform || none(); }, priority: function () { return p.priority || none(); }, source: function () { return p.source || none(); },
            last: function () { return p.lastContactAt ? [h('span', { text: shortDate(p.lastContactAt) }), h('small', { text: [p.lastContactHow, p.lastContactBy].filter(Boolean).join(', ') })] : none('Never'); },
            next: function () { return p.nextStep || p.nextStepOn ? [h('span', { text: p.nextStep || 'Follow up' }), p.nextStepOn ? h('small', { text: shortDate(p.nextStepOn) }) : null] : none(); },
          };
          return h('tr', {}, [h('td', { class: 'crm-c-tick' }, check),
            h('th', { scope: 'row', class: 'crm-c-company', 'data-label': 'Company' }, [h('a', { class: 'crm-name', href: '#p-' + p.id, text: p.company }), p.doNotContact ? h('span', { class: 'crm-tag is-bad', text: 'Do not contact' }) : null, p.sample ? h('span', { class: 'crm-tag', text: 'Sample' }) : null,
              due === 'overdue' || due === 'today' ? h('small', { class: due === 'overdue' ? 'crm-bad' : '', text: (p.nextStep || 'Follow up') + (due === 'overdue' ? ', overdue since ' + shortDate(p.nextStepOn) : ', due today') }) : null])].concat(cols.map(function (k) { return h('td', { class: 'crm-c-' + k, 'data-label': columnName(k) }, cell[k]()); })));
        })),
      ]));
      // Stacked on phones, a table's own meaning is dropped by some browsers; these put it back.
      var t = table.firstChild; t.setAttribute('role', 'table'); [['thead,tbody', 'rowgroup'], ['tr', 'row'], ['thead th', 'columnheader'], ['tbody th', 'rowheader'], ['td', 'cell']].forEach(function (x) { Array.prototype.forEach.call(t.querySelectorAll(x[0]), function (n) { n.setAttribute('role', x[1]); }); });
      drawBulk();
    }
    rows();
  }
  function prospectFields(p, wide) {
    var c = {
      company: input(p.company, { required: true }), website: input(p.website ? site(p.website) : '', { placeholder: 'example.com' }), contactName: input(p.contactName), contactTitle: input(p.contactTitle), email: input(p.email, { type: 'email' }), phone: input(p.phone, { type: 'tel' }),
      category: input(p.category), platform: input(p.platform, { placeholder: 'Shopify' }), widget: input(p.widget, { placeholder: 'None seen' }), location: input(p.location), source: input(p.source), priority: select([['A', 'A'], ['B', 'B'], ['C', 'C']], p.priority || 'B'),
      background: h('textarea', { rows: wide ? 2 : 4, value: p.background || '' }),
    };
    var nodes = [field('Company', c.company), field('Website', c.website), field('Contact name', c.contactName), field('Title', c.contactTitle), field('Email', c.email), field('Phone', c.phone), field('Sells', c.category), field('Store platform', c.platform), field('Accessibility widget', c.widget), field('Location', c.location), field('Source', c.source), field('Priority', c.priority), field('Background', c.background, 'What you know about them. Claude uses this when it writes to them.', 'is-wide')];
    return { nodes: nodes, read: function () { var o = {}; Object.keys(c).forEach(function (k) { o[k] = c[k].value; }); return o; }, focus: function (k) { if (c[k]) c[k].focus(); } };
  }
  function addForm() {
    var f = prospectFields({}, true); var owner = select(people('Nobody yet'), me());
    var form = h('form', { novalidate: true, on: { submit: function (e) { e.preventDefault(); api('POST', '/', Object.assign(f.read(), { owner: owner.value })).then(function (d) { return load().then(function () { go('#p-' + d.prospect.id, d.prospect.company + ' added.'); }); }, function (er) { oops(er); f.focus(er.field); }); } } },
      [h('div', { class: 'crm-grid' }, f.nodes.slice(0, 12).concat([field('Owner', owner), f.nodes[12]])), h('button', { class: 'btn-small btn-small--brand', type: 'submit', text: 'Add prospect' })]);
    return form;
  }
  function importForm() {
    var file = h('input', { type: 'file', accept: '.csv,text/csv' }); var owner = select(people('Nobody yet'), me()); var out = h('div', { role: 'status' });
    return h('div', {}, [
      h('p', { class: 'crm-text' }, ['The first row needs column names. Company, Website, Contact name, Title, Email, Phone, Platform, Priority, Owner and Background are matched for you, and repeats are skipped. ', h('a', { href: API + '/sample.csv', text: 'Download the sample CSV' }), ' to use as a starting point.']),
      h('div', { class: 'crm-two' }, [field('CSV file', file), field('Owner, where the file doesn’t say', owner)]),
      btn('Import', function (b) {
        if (!file.files[0]) { say('Choose a CSV file first.', 'error'); return; }
        working(b, 'Importing…', function () { return api('POST', '/import?name=' + encodeURIComponent(file.files[0].name) + '&owner=' + encodeURIComponent(owner.value), null, file.files[0]).then(function (d) {
          var r = d.result; var m = plural(r.added, 'prospect') + ' added' + (r.duplicates ? ', ' + plural(r.duplicates, 'repeat') + ' skipped' : '') + (r.noEmail ? ', ' + r.noEmail + ' without an email address' : '') + (r.stopped ? ', ' + r.stopped + ' already marked do not contact' : '') + '.';
          if (r.skipped.length) { clear(out).appendChild(h('p', { class: 'crm-text', text: m + ' These rows were left out:' })); out.appendChild(h('ul', { class: 'crm-steps' }, r.skipped.slice(0, 20).map(function (t) { return h('li', { text: t }); }))); return load().then(function () { drawTabs('list'); }); }
          return refresh(m);
        }); });
      }, 'btn-small--brand'), out]);
  }
  function pitchForm(ids) {
    var pitch = select(D.pitches.filter(function (p) { return p.kind === 'pitch'; }).map(function (p) { return [p.id, p.name]; }), ''); var from = select(people(), me());
    var intro = h('input', { type: 'checkbox' }); intro.checked = D.ai; intro.disabled = !D.ai; var list = ids.slice(0, 25);
    return h('div', {}, [
      h('p', { class: 'crm-text', text: 'This writes one email for each ticked prospect and puts it in the Outbox. Nothing is sent until you open it and press Send.' + (ids.length > 25 ? ' 25 are drafted at a time, so this takes the first 25 of ' + ids.length + '.' : '') }),
      h('div', { class: 'crm-two' }, [field('Pitch', pitch), field('From', from)]),
      h('p', {}, h('label', { class: 'crm-check' }, [intro, D.ai ? 'Have Claude write a custom intro for each one' : 'Claude intros need the Claude key on the server'])),
      btn('Write ' + plural(list.length, 'draft'), function (b) { working(b, intro.checked ? 'Claude is writing…' : 'Writing…', function () { return api('POST', '/bulk-draft', { ids: list, pitchId: pitch.value, mailbox: from.value, intros: intro.checked }).then(function (d) {
        var r = d.result; ticked = {}; return load().then(function () { if (who !== 'both') { who = from.value; drawSwitch(); } reviewing = null; go('#outbox', plural(r.drafted, 'draft') + ' in the Outbox.' + (r.introsFailed ? ' Claude couldn’t write ' + plural(r.introsFailed, 'intro') + ', so those use the plain pitch.' : '') + (r.skipped.length ? ' Skipped: ' + r.skipped.join('; ') + '.' : '')); });
      }); }); }, 'btn-small--brand')]);
  }

  /* ------------------------------------------------------------ record --- */

  function recordView(id) {
    var turn = drawn; view.appendChild(h('p', { class: 'portal-empty', text: 'Loading…' }));
    api('GET', '/' + id).then(function (d) { if (turn !== drawn) return; clear(view); record(d); }, function (e) { if (turn !== drawn) return; clear(view).appendChild(h('p', { class: 'crm-text', text: e.message })); });
  }
  function record(d) {
    var p = d.prospect;
    var again = function (m) { return refresh(m); };
    var put = function (c, m) { return api('PUT', '/' + p.id, c).then(function () { return again(m || 'Saved.'); }, oops); };
    var stage = select(D.stages, p.stage); stage.addEventListener('change', function () { put({ stage: stage.value }, 'Moved to ' + stageName(stage.value) + '.'); });
    var owner = select([['', 'Nobody']].concat(D.people.map(function (x) { return [x.email, x.first]; })), p.owner); owner.addEventListener('change', function () { put({ owner: owner.value }); });
    view.appendChild(h('p', { class: 'back-link' }, h('a', { href: '#list', text: '← All prospects' })));
    view.appendChild(h('div', { class: 'crm-title' }, [h('h2', { text: p.company }), p.doNotContact ? h('span', { class: 'crm-tag is-bad', text: 'Do not contact' }) : null, p.sample ? h('span', { class: 'crm-tag', text: 'Sample' }) : null]));
    var contact = h('p', { class: 'crm-text' }); var bits = [[p.contactName, p.contactTitle].filter(Boolean).join(', ') || 'No contact yet', p.email, p.phone].filter(Boolean).map(function (t) { return document.createTextNode(t); }); if (p.website) bits.push(link(site(p.website), p.website));
    bits.forEach(function (b, i) { if (i) contact.appendChild(document.createTextNode('  ·  ')); contact.appendChild(b); }); view.appendChild(contact);
    // Two people pitching one store is the easiest mistake to make here, so it's said before the email.
    d.others.forEach(function (o) {
      view.appendChild(h('p', { class: 'crm-notice' }, [h('a', { href: '#p-' + o.id, text: o.contactName || o.email || 'Another contact' }), (o.contactTitle ? ', ' + o.contactTitle + ',' : '') + ' at the same company is also on the list. ' + (o.doNotContact ? 'They asked not to be contacted.' : o.lastContactAt ? (o.lastContactBy || 'Someone') + ' was last in touch on ' + shortDate(o.lastContactAt) + '.' : 'Not contacted yet' + (o.owner ? '; assigned to ' + first(o.owner) : '') + '.')]));
    });

    function watch(read) { var was = JSON.stringify(read()); unsaved.push({ dirty: function () { return JSON.stringify(read()) !== was; }, save: function () { return api('PUT', '/' + p.id, read()).then(function () { was = JSON.stringify(read()); }); } }); }
    var main = h('div', { class: 'crm-main' }); var side = h('div', { class: 'crm-side' }); view.appendChild(h('div', { class: 'crm-record' }, [main, side]));

    /* email */
    var mail = h('section', { class: 'crm-block', 'aria-label': 'Email' }); main.appendChild(mail);
    var openOnes = d.emails.filter(function (e) { return ['draft', 'failed', 'sending'].indexOf(e.status) >= 0; });
    if (p.doNotContact) { mail.appendChild(h('h3', { text: 'Email' })); mail.appendChild(h('p', { class: 'crm-text', text: 'This person asked not to be contacted, so emails are off for them on both mailboxes.' })); }
    else if (openOnes.length) openOnes.forEach(function (e) { mail.appendChild(h('h3', { text: e.kind === 'reply' ? 'Your reply' : e.kind === 'followup' ? 'Follow-up' : 'Email' })); mail.appendChild(composer(e, p, again)); });
    else {
      // Their latest answer, when nobody has written back yet, comes before starting anything new.
      var talk = d.emails.filter(function (e) { return (e.direction === 'in' && e.kind === 'reply') || (e.direction === 'out' && e.status === 'sent'); }).sort(function (a, b) { return String(a.sentAt).localeCompare(String(b.sentAt)); }).pop();
      if (talk && talk.direction === 'in') {
        if (!talk.readAt) api('POST', '/emails/' + talk.id + '/read').then(function (x) { D.replies.forEach(function (e) { if (e.id === talk.id) e.readAt = x.email.readAt; }); drawTabs('record'); }, function () {});
        mail.appendChild(h('h3', { text: (talk.fromName || talk.fromEmail) + ' replied ' + shortDate(talk.sentAt) })); mail.appendChild(h('p', { class: 'crm-pre crm-text', text: talk.body }));
        mail.appendChild(btn('Reply', function (b) { working(b, 'Starting…', function () { return api('POST', '/emails/' + talk.id + '/reply').then(function () { return again('Your reply is ready to write.'); }); }); }, 'btn-small--brand'));
        mail.appendChild(h('hr', { class: 'crm-rule' }));
      }
      mail.appendChild(h('h3', { text: 'Write an email' }));
      var pitch = select([['', 'Blank email']].concat(D.pitches.map(function (x) { return [x.id, (x.kind === 'followup' ? 'Follow-up: ' : '') + x.name]; })), (D.pitches.filter(function (x) { return x.kind === 'pitch'; })[0] || {}).id); var from = select(people(), p.owner || me());
      mail.appendChild(h('div', { class: 'crm-start' }, [field('Start from', pitch), field('From', from)]));
      mail.appendChild(btn('Start the email', function (b) { working(b, 'Starting…', function () { return api('POST', '/' + p.id + '/draft', { pitchId: pitch.value || null, mailbox: from.value }).then(function () { return again(''); }); }); }, talk && talk.direction === 'in' ? '' : 'btn-small--brand'));
    }

    /* notes + history */
    var hist = h('section', { class: 'crm-block', 'aria-labelledby': 'crm-hist' }); main.appendChild(hist); hist.appendChild(h('h3', { id: 'crm-hist', text: 'Notes and history' }));
    var kind = select(Object.keys(D.noteKinds).map(function (k) { return [k, D.noteKinds[k]]; }), 'note'); var on = input(today(), { type: 'date', max: today() }); var text = h('textarea', { rows: 3, value: noteDrafts[p.id] || '' }); text.addEventListener('input', function () { noteDrafts[p.id] = text.value; });
    hist.appendChild(field('Add a note', text)); hist.appendChild(h('div', { class: 'crm-start' }, [field('What it was', kind, 'Calls, meetings and LinkedIn messages update the last contact date.'), field('Date', on)]));
    hist.appendChild(btn('Save note', function (b) { working(b, 'Saving…', function () { return api('POST', '/' + p.id + '/notes', { kind: kind.value, detail: text.value, on: on.value }).then(function () { delete noteDrafts[p.id]; return again('Note saved.'); }); }); }));
    var mailKinds = { email_out: 1, email_in: 1, auto_reply: 1, bounced: 1 };
    var items = d.events.filter(function (e) { return !mailKinds[e.kind]; }).map(function (e) { return { at: e.at, node: e.label ? noteItem(e, again) : h('p', { class: 'crm-muted', text: (e.kind === 'added' ? 'Added. ' : '') + e.detail + (e.actor ? ' (' + e.actor + ')' : '') }) }; })
      .concat(d.emails.filter(function (e) { return ['sent', 'received', 'bounced'].indexOf(e.status) >= 0; }).map(function (e) { return { at: e.sentAt, node: emailItem(e, again) }; })).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
    hist.appendChild(h('ol', { class: 'crm-time' }, items.map(function (i) { return h('li', {}, [h('time', { datetime: i.at, text: shortDate(i.at) }), i.node]); })));

    /* side */
    var step = input(p.nextStep, { placeholder: 'Send the free check results' }); var stepOn = input(p.nextStepOn, { type: 'date' });
    watch(function () { return { nextStep: step.value, nextStepOn: stepOn.value }; });
    side.appendChild(h('section', { class: 'crm-block', 'aria-label': 'Status' }, [h('div', { class: 'crm-two' }, [field('Stage', stage), field('Owner', owner)]), field('Next step', step), field('By', stepOn),
      h('div', { class: 'row-actions' }, [btn('Save next step', function () { put({ nextStep: step.value, nextStepOn: stepOn.value }, 'Next step saved.'); }), p.nextStep || p.nextStepOn ? btn('Done', function () { step.value = ''; stepOn.value = ''; put({ nextStep: '', nextStepOn: '' }, 'Next step cleared.'); }) : null])]));
    var facts = [['Last contact', p.lastContactAt ? shortDate(p.lastContactAt) + ', ' + [p.lastContactHow, p.lastContactBy].filter(Boolean).join(', ') : 'Never'], ['Emails sent', String(p.tries)], p.followUpAt ? ['Next follow-up draft', shortDate(p.followUpAt)] : null, d.scan ? ['Free check', d.scan.score + '/100, ' + plural(d.scan.issues, 'issue') + ', ' + shortDate(d.scan.at)] : null].filter(Boolean);
    side.appendChild(h('section', { class: 'crm-block', 'aria-label': 'Contact so far' }, facts.map(function (f) { return h('p', { class: 'crm-muted' }, [h('strong', { text: f[0] + ': ' }), f[1]]); })));
    var f = prospectFields(p); watch(f.read); side.appendChild(h('section', { class: 'crm-block', 'aria-label': 'Details' }, [h('h3', { text: 'Details' })].concat(f.nodes, [btn('Save details', function (b) { working(b, 'Saving…', function () { return api('PUT', '/' + p.id, f.read()).then(function () { return again('Details saved.'); }, function (e) { f.focus(e.field); throw e; }); }); })])));
    side.appendChild(h('section', { class: 'crm-block', 'aria-label': 'Remove' }, h('div', { class: 'row-actions' }, [
      p.doNotContact ? sure('Allow contact again', 'They may have opted out. Allow?', function () { api('POST', '/' + p.id + '/do-not-contact', { on: false }).then(function () { return again('Contact allowed again.'); }, oops); }) : sure('Do not contact', 'Stop all email to them?', function () { api('POST', '/' + p.id + '/do-not-contact', { on: true }).then(function () { return again('Marked do not contact.'); }, oops); }),
      sure('Delete', 'Delete for good?', function () { api('POST', '/bulk-delete', { ids: [p.id] }).then(load).then(function () { unsaved = []; go('#list', p.company + ' deleted.'); }, oops); }, 'btn-small--danger')])));
  }
  function noteItem(e, again) {
    var wrap = h('div', {}); show(); return wrap;
    function show() { clear(wrap); [h('p', {}, [h('strong', { text: e.label }), h('span', { class: 'crm-muted', text: '  ' + e.actor + (e.edited ? ', edited' : '') })]), h('p', { class: 'crm-pre', text: e.detail }), h('button', { type: 'button', class: 'link-button', text: 'Edit', 'aria-label': 'Edit this ' + e.label.toLowerCase(), on: { click: edit } }), h('button', { type: 'button', class: 'link-button', text: 'Delete', 'aria-label': 'Delete this ' + e.label.toLowerCase(), on: { click: function (ev) { var b = ev.currentTarget; if (b.textContent === 'Delete') { b.textContent = 'Really delete?'; return; } api('DELETE', '/notes/' + e.id).then(function () { return again('Deleted.'); }, oops); } } })].forEach(function (n) { wrap.appendChild(n); }); }
    function edit() { var t = h('textarea', { rows: 4, 'aria-label': 'Edit ' + e.label.toLowerCase(), value: e.detail }); clear(wrap).appendChild(t); wrap.appendChild(h('div', { class: 'row-actions' }, [btn('Save', function () { api('PUT', '/notes/' + e.id, { detail: t.value }).then(function () { return again('Saved.'); }, oops); }, 'btn-small--brand'), btn('Cancel', show)])); t.focus(); }
  }
  function emailItem(e, again) {
    var out = e.direction === 'out'; var label = out ? first(e.mailbox) + ' emailed' : e.status === 'bounced' ? 'Bounced' : e.kind === 'other' ? 'Automatic reply' : (e.fromName || e.fromEmail) + ' replied';
    return h('details', {}, [h('summary', {}, [h('strong', { class: e.status === 'bounced' ? 'crm-bad' : '', text: label + ': ' }), e.subject || '(no subject)']), h('p', { class: 'crm-pre', text: e.body }),
      h('div', { class: 'row-actions' }, [!out && e.kind === 'reply' ? btn('Reply', function (b) { working(b, 'Starting…', function () { return api('POST', '/emails/' + e.id + '/reply').then(function () { return again('Your reply is ready to write.'); }); }); }) : null, e.webLink ? h('a', { class: 'btn-small', href: e.webLink, target: '_blank', rel: 'noopener' }, ['Open in Outlook', h('span', { class: 'crm-sr', text: ' (opens in a new tab)' })]) : null])]);
  }

  /* ---------------------------------------------------------- composer --- */

  function insertAt(area, before, after, fallback) {
    var s = area.selectionStart; var e = area.selectionEnd; var picked = area.value.slice(s, e) || fallback || '';
    area.setRangeText(before + picked + after, s, e, 'end'); if (fallback && s === e) { area.selectionStart = s + before.length; area.selectionEnd = s + before.length + picked.length; }
    area.focus(); area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function bodyEditor(value, rows) {
    var area = h('textarea', { rows: rows || 15, value: value || '' });
    var bar = h('div', { class: 'crm-format' }, [btn('Bold', function () { insertAt(area, '**', '**', 'bold text'); }), btn('Link', function () { insertAt(area, '[', '](https://)', 'link text'); }), btn('List', function () { insertAt(area, '\n- ', '', 'item'); })]);
    area.id = 'crm-' + (++uid);
    return { area: area, node: h('div', { class: 'field' }, [h('div', { class: 'crm-bodybar' }, [h('label', { 'for': area.id, text: 'Email' }), bar]), area]) };
  }
  /** The finished email in a sandboxed frame, posted from a hidden form so unsaved words can be previewed too. */
  function previewer(get) {
    var name = 'crm-frame-' + (++uid); var frame = h('iframe', { class: 'crm-frame', name: name, title: 'Email preview', sandbox: 'allow-popups' }); frame.hidden = true;
    function show() {
      var v = get(); var form = h('form', { method: 'post', action: API + '/preview', target: name }, Object.keys(v).filter(function (k) { return v[k]; }).map(function (k) { return h('textarea', { name: k, value: v[k] }); }));
      form.hidden = true; document.body.appendChild(form); form.submit(); document.body.removeChild(form);
    }
    var b = btn('Preview', function () { frame.hidden = !frame.hidden; b.textContent = frame.hidden ? 'Preview' : 'Hide preview'; b.setAttribute('aria-expanded', String(!frame.hidden)); if (!frame.hidden) show(); }); b.setAttribute('aria-expanded', 'false');
    return { button: b, frame: frame, update: function () { if (!frame.hidden) show(); } };
  }
  function suggestion(holder, title, text, use, extra) {
    clear(holder); holder.appendChild(h('div', { class: 'crm-suggest' }, [h('h4', { class: 'crm-sr', text: title }), h('p', { class: 'crm-pre', text: text }), extra ? h('p', { class: 'crm-muted', text: extra }) : null,
      h('div', { class: 'row-actions' }, [btn('Use this', function () { clear(holder); use(); }, 'btn-small--brand'), btn('Discard', function () { clear(holder); })])]));
  }
  function claudePanel(o) {
    var ask = input('', { placeholder: o.placeholder }); var out = h('div', { role: 'status', 'aria-live': 'polite' });
    if (!D.ai) return h('p', { class: 'crm-muted', text: 'Claude isn’t set up on this server yet. It uses the same key as the Nutrition tab.' });
    return h('div', { class: 'crm-claude' }, [h('div', { class: 'crm-claude-row' }, [field('Write with Claude', ask), h('div', { class: 'row-actions' }, o.buttons.map(function (b) { return btn(b[0], function (self) { working(self, 'Writing…', function () { return b[1](ask.value.trim(), out); }); }); }))]), out]);
  }
  function composer(e, p, again) {
    var locked = e.status === 'sending'; var sender = box(e.mailbox); var inOutbox = route().view === 'outbox';
    var from = select(people(), e.mailbox); var subject = input(e.subject, { maxlength: 250 }); var ed = bodyEditor(e.body, 15); var gapsNote = h('p', { class: 'crm-notice', hidden: true });
    from.disabled = e.kind !== 'pitch';
    var saved = JSON.stringify([e.mailbox, e.subject, e.body]);
    function now() { return JSON.stringify([from.value, subject.value, ed.area.value]); }
    var entry = { dirty: function () { return now() !== saved; }, save: save }; if (!locked) unsaved.push(entry);
    [subject, ed.area].forEach(function (n) { n.addEventListener('input', checkGaps); });
    function checkGaps() { var g = (subject.value + '\n' + ed.area.value).match(/\{\{[^}\n]*\}\}|\[[^\]\n]+\](?!\()/g); gapsNote.hidden = !g; if (g) gapsNote.textContent = 'Fill in or remove before sending: ' + g.filter(function (x, i) { return g.indexOf(x) === i; }).slice(0, 4).join('  ') ; }
    checkGaps();
    function save() { if (now() === saved && e.status !== 'failed') return Promise.resolve(); return api('PUT', '/emails/' + e.id, { mailbox: from.value, subject: subject.value, body: ed.area.value }).then(function (d) { saved = JSON.stringify([d.email.mailbox, d.email.subject, d.email.body]); e = d.email; }); }
    var pv = previewer(function () { return { subject: subject.value, body: ed.area.value, mailbox: from.value, kind: e.kind, prospectId: e.prospectId }; });
    function act(label, path, message) { return function (b) { working(b, label, function () { return save().then(function () { return api('POST', '/emails/' + e.id + path); }).then(function () { return again(message); }); }); }; }

    var claude = claudePanel(e.kind === 'reply' ? { placeholder: 'Say yes to a call next week, and ask who manages their site', buttons: [['Draft the answer', function (t, out) { return api('POST', '/ai/reply', { prospectId: e.prospectId, emailId: e.replyToId, mailbox: from.value, direction: t }).then(function (d) { suggestion(out, 'Claude’s answer', d.body, function () { ed.area.value = d.body; checkGaps(); pv.update(); }); }); }], ['Rewrite', rewriteIt]] }
      : { placeholder: 'Optional: mention their new variety pack, or make it shorter', buttons: [['Custom intro', introIt], ['Rewrite', rewriteIt]] });
    function introIt(t, out) {
      return api('POST', '/ai/intro', { prospectId: e.prospectId, mailbox: from.value, body: ed.area.value, direction: t }).then(function (d) {
        suggestion(out, 'Claude’s intro', d.intro, function () { var m = /^\s*(hi|hello|dear|hey)\b[^\n]*\n+/i.exec(ed.area.value); var at = m ? m[0].length : 0; ed.area.value = ed.area.value.slice(0, at) + d.intro + '\n\n' + ed.area.value.slice(at); checkGaps(); pv.update(); ed.area.focus(); },
          (d.basedOn ? 'Based on: ' + d.basedOn + '. ' : '') + (d.readSite ? 'Claude read their home page.' : 'Claude couldn’t read their website, so this uses only what’s on the record.'));
      });
    }
    function rewriteIt(t, out) {
      if (!t) return Promise.reject(new Error('Tell Claude what to change first.'));
      return api('POST', '/ai/rewrite', { prospectId: e.prospectId, mailbox: from.value, subject: subject.value, body: ed.area.value, direction: t, target: e.kind === 'pitch' ? 'both' : 'body' }).then(function (d) { suggestion(out, 'Claude’s version', (d.subject !== subject.value ? 'Subject: ' + d.subject + '\n\n' : '') + d.body, function () { subject.value = d.subject; ed.area.value = d.body; checkGaps(); pv.update(); ed.area.focus(); }); });
    }

    var rendered = function () { return save().then(function () { return api('GET', '/emails/' + e.id + '/render'); }); };
    var outlook = btn('Open in Outlook', function (b) {
      // Opened first, inside the click, so the browser doesn't treat it as a pop-up.
      var w = window.open('about:blank', '_blank'); if (w) w.opener = null;
      working(b, 'Opening…', function () { return rendered().then(function (r) {
        if (r.blocked) { if (w) w.close(); throw new Error(r.blocked); }
        var url = 'https://outlook.office.com/mail/deeplink/compose?to=' + encodeURIComponent(r.to) + '&subject=' + encodeURIComponent(r.subject) + '&body=' + encodeURIComponent(r.text);
        if (w) w.location.replace(url); else window.location.assign(url); say('Opened in Outlook. Once you’ve sent it there, press “I sent it”.');
      }, function (er) { if (w) w.close(); throw er; }); });
    });
    var copy = btn('Copy with signature', function (b) {
      working(b, 'Copying…', function () {
        var r = rendered(); if (!window.ClipboardItem || !navigator.clipboard) return Promise.reject(new Error('This browser can’t copy formatted email. Use Open in Outlook.'));
        return navigator.clipboard.write([new window.ClipboardItem({ 'text/html': r.then(function (x) { return new Blob([x.html], { type: 'text/html' }); }), 'text/plain': r.then(function (x) { return new Blob([x.text], { type: 'text/plain' }); }) })]).then(function () { say('Copied with links and signature. Paste it into a new Outlook message.'); }, function () { throw new Error('The browser didn’t allow copying. Try again.'); });
      });
    });
    var canSend = sender.connected && sender.mine;
    var actions = h('div', { class: 'crm-actions' });
    if (locked) actions.appendChild(h('p', { class: 'crm-muted', text: 'Sending now…' }));
    else {
      // One click sends, there and then. The server takes the email once, so a double click can't send it twice.
      if (canSend) actions.appendChild(btn('Send', act('Sending…', '/send', 'Sent to ' + e.toEmail + '.'), 'btn-small--brand'));
      actions.appendChild(btn('Save draft', function (b) { working(b, 'Saving…', function () { return save().then(function () { say('Draft saved.'); pv.update(); }); }); }));
      actions.appendChild(pv.button);
      var byHand = [outlook, copy, sure('I sent it', 'Sent it yourself?', act('Recording…', '/mark-sent', 'Recorded as sent.'))];
      // Sending by hand is the fallback: up front without a connected mailbox, tucked away with one.
      if (canSend) { actions.appendChild(h('details', { class: 'more-menu' }, [h('summary', { text: 'Send by hand' }), h('div', { class: 'more-list' }, byHand)])); }
      else { outlook.classList.add('btn-small--brand'); byHand.forEach(function (b) { actions.appendChild(b); }); }
      actions.appendChild(sure('Delete draft', 'Delete this draft?', function () { unsaved.splice(unsaved.indexOf(entry), 1); api('DELETE', '/emails/' + e.id).then(function () { return again('Draft deleted.'); }, oops); }, 'btn-small--danger'));
    }
    var why = !sender.connected ? e.mailbox + ' isn’t connected to Microsoft yet, so send this one with Open in Outlook. Connect it under Setup to send from here.' : !sender.mine ? 'Only ' + first(e.mailbox) + ' can send from ' + e.mailbox + '. Save your changes and ' + first(e.mailbox) + ' will find them in the Outbox.' : '';
    return h('div', { class: 'crm-compose' }, [e.error ? h('p', { class: 'crm-notice crm-bad', text: e.error }) : null,
      h('div', { class: 'crm-start' }, [field('Subject', subject), field('From', from)]), ed.node, gapsNote, locked ? null : claude, actions, why ? h('p', { class: 'crm-muted crm-why', text: why }) : null,
      inOutbox ? h('p', { class: 'crm-muted' }, h('a', { href: '#p-' + p.id, text: 'Open ' + p.company + '’s record' })) : null, pv.frame]);
  }

  /* ------------------------------------------------------------ outbox --- */

  function mailRow(e, state, body) {
    var p = prospect(e.prospectId) || { company: 'Deleted prospect' };
    var d = h('details', { class: 'crm-mail' }, [h('summary', {}, [h('span', {}, [h('b', { text: p.company + (p.contactName ? ', ' + p.contactName : '') }), h('small', { text: e.subject || '(no subject)' })]), h('span', { class: 'crm-mail-state' }, state)])]);
    d.addEventListener('toggle', function () { if (d.open && d.children.length === 1) d.appendChild(h('div', { class: 'crm-mail-body' }, body(p))); }); return d;
  }
  /** What a person needs beside a draft to judge it: who it goes to, what we know, and whether we've been in touch. */
  function aboutProspect(p) {
    var same = D.prospects.filter(function (o) { return o.id !== p.id && p.website && site(o.website) === site(p.website) && o.lastContactAt; })[0];
    return h('div', { class: 'crm-about' }, [
      h('p', { class: 'crm-text' }, [h('strong', { text: [p.contactName, p.contactTitle].filter(Boolean).join(', ') || 'No contact name' }), '  ·  ' + (p.email || 'no email address yet'), p.website ? '  ·  ' : '', p.website ? link(site(p.website), p.website) : '']),
      same ? h('p', { class: 'crm-notice', text: (same.lastContactBy || 'Someone') + ' was already in touch with ' + (same.contactName || same.email || 'someone else') + ' at this company on ' + shortDate(same.lastContactAt) + '.' }) : null,
      h('p', { class: 'crm-muted', text: 'Last contact: ' + (p.lastContactAt ? shortDate(p.lastContactAt) + ', ' + [p.lastContactHow, p.lastContactBy].filter(Boolean).join(', ') : 'never') + '. Emails sent: ' + p.tries + '.' }),
      p.background ? h('p', { class: 'crm-pre crm-text', text: p.background }) : null]);
  }
  /** One draft at a time. Send or delete brings up the next; Skip leaves it in the Outbox. */
  function reviewView(list) {
    var left = list.filter(function (e) { return e.status !== 'sending' && !reviewing.skipped[e.id]; }); var skippedN = Object.keys(reviewing.skipped).length;
    var stop = btn('Back to the Outbox', function () { if (!mayLeave()) return; reviewing = null; draw(); });
    if (!left.length) {
      reviewing = null; view.appendChild(h('h2', { text: 'That’s all of them' }));
      view.appendChild(h('p', { class: 'crm-text', text: skippedN ? plural(skippedN, 'draft') + ' you skipped ' + (skippedN === 1 ? 'is' : 'are') + ' still in the Outbox.' : 'No drafts are waiting.' })); view.appendChild(stop); return;
    }
    var e = left[0]; var p = prospect(e.prospectId) || { company: 'Deleted prospect', tries: 0 };
    view.appendChild(h('div', { class: 'crm-top' }, [h('h2', { text: p.company }), h('div', { class: 'row-actions' }, [
      btn('Skip for now', function () { if (!mayLeave()) return; reviewing.skipped[e.id] = true; draw(); say(''); window.scrollTo(0, 0); }), stop])]));
    view.appendChild(h('p', { class: 'crm-muted', text: plural(left.length, 'draft') + ' to review. ' + (e.kind === 'followup' ? 'Follow-up' : e.kind === 'reply' ? 'Reply' : 'Pitch') + ' from ' + first(e.mailbox) + '.' }));
    view.appendChild(aboutProspect(p)); view.appendChild(composer(e, p, function (m) { return refresh(m).then(function () { window.scrollTo(0, 0); }); }));
  }
  function outboxView() {
    var list = D.outbox.filter(function (e) { return mine(e.mailbox); });
    if (reviewing) { reviewView(list); return; }
    var ready = list.filter(function (e) { return e.status !== 'sending'; }).length;
    view.appendChild(h('div', { class: 'crm-top' }, [h('h2', { text: 'Outbox' }), ready ? btn('Review ' + plural(ready, 'draft') + (ready > 1 ? ' one by one' : ''), function () { if (!mayLeave()) return; reviewing = { skipped: {} }; say(''); draw(); window.scrollTo(0, 0); }, 'btn-small--brand') : null]));
    view.appendChild(h('p', { class: 'crm-text', text: 'Drafts wait here until you open one and press Send. It goes out straight away, at any hour. Follow-ups are drafted for you ' + plural(D.settings.followUpDays, 'day') + ' after an email with no reply, up to ' + plural(D.settings.maxTries, 'email') + ' in all.' }));
    D.people.filter(function (p) { return mine(p.email); }).forEach(function (p) { var s = D.pace[p.email]; view.appendChild(h('p', { class: 'crm-muted', text: p.email + ': ' + s.today + ' sent today, ' + s.week + ' this week.' + (s.today >= s.daily || s.week >= s.weekly ? ' That’s past the guide of ' + s.daily + ' a day and ' + s.weekly + ' a week. You can still send, but a lot of cold email in a short time can land in spam.' : '') })); });
    [['Drafts', function (e) { return e.status !== 'sending'; }], ['Sending now', function (e) { return e.status === 'sending'; }]].forEach(function (g) {
      var rows = list.filter(g[1]); if (!rows.length && g[0] === 'Sending now') return;
      var s = h('section', { class: 'portal-section' }, h('h3', { text: g[0] + (rows.length ? ' (' + rows.length + ')' : '') }));
      if (!rows.length) s.appendChild(h('p', { class: 'crm-text', text: 'Nothing waiting. Tick prospects on the Prospects tab and press Pitch ticked to write some.' }));
      rows.forEach(function (e) { s.appendChild(mailRow(e, [(e.kind === 'followup' ? 'Follow-up' : e.kind === 'reply' ? 'Reply' : 'Pitch') + ' from ' + first(e.mailbox), e.status === 'failed' ? h('span', { class: 'crm-tag is-bad', text: 'Didn’t send' }) : e.gaps.length ? h('span', { class: 'crm-tag', text: 'Needs filling in' }) : null], function (p) { return composer(e, p, refresh); })); });
      view.appendChild(s);
    });
  }

  /* -------------------------------------------------------------- sent --- */

  /** An email's own light formatting (bold and links) as elements, so a sent email reads the way it was sent. */
  function written(text) {
    var out = h('p', { class: 'crm-pre crm-text crm-written' }); var mark = /\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g; var at = 0; var m;
    while ((m = mark.exec(text))) { out.appendChild(document.createTextNode(text.slice(at, m.index))); out.appendChild(m[1] ? h('strong', { text: m[1] }) : link(m[2], m[3])); at = m.index + m[0].length; }
    out.appendChild(document.createTextNode(text.slice(at))); return out;
  }
  var dayAndTime = new Intl.DateTimeFormat('en-US', { timeZone: PT, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  var SENT_HOW = { portal: 'Sent from the portal', hand: 'Sent by hand and recorded here', outlook: 'Sent from Outlook' };
  function sentView() {
    var list = D.sent.filter(function (e) { return mine(e.mailbox); });
    view.appendChild(h('h2', { text: 'Sent' }));
    view.appendChild(h('p', { class: 'crm-text', text: 'Every email that has gone out to a prospect, newest first.' + (D.sent.length >= 300 ? ' The latest 300 are here; older ones are on each prospect’s record.' : '') }));
    if (!list.length) view.appendChild(h('p', { class: 'crm-text' }, ['Nothing sent yet. Drafts wait in the ', h('a', { href: '#outbox', text: 'Outbox' }), ' until you send them.']));
    list.forEach(function (e) {
      var later = D.replies.filter(function (r) { return r.prospectId === e.prospectId && r.mailbox === e.mailbox && r.sentAt > e.sentAt; });
      var tag = later.some(function (r) { return r.status === 'bounced'; }) ? h('span', { class: 'crm-tag is-bad', text: 'Bounced' }) : later.some(function (r) { return r.kind === 'reply'; }) ? h('span', { class: 'crm-tag', text: 'Replied' }) : null;
      var what = e.kind === 'followup' ? 'Follow-up' : e.kind === 'reply' ? 'Reply' : e.kind === 'pitch' ? 'Pitch' : 'Email';
      view.appendChild(mailRow(e, [what + ' from ' + first(e.mailbox) + ', ' + shortDate(e.sentAt), tag], function (p) {
        return [h('p', { class: 'crm-muted', text: 'To ' + e.toEmail + ', from ' + e.mailbox }), h('p', { class: 'crm-muted', text: (SENT_HOW[e.via] || 'Sent') + ', ' + dayAndTime.format(new Date(e.sentAt)) }), written(e.body),
          h('div', { class: 'crm-actions' }, [p.id ? h('a', { class: 'btn-small', href: '#p-' + p.id, text: 'Open the record' }) : null, e.webLink ? h('a', { class: 'btn-small', href: e.webLink, target: '_blank', rel: 'noopener' }, ['Open in Outlook', h('span', { class: 'crm-sr', text: ' (opens in a new tab)' })]) : null])];
      }));
    });
  }

  /* ----------------------------------------------------------- replies --- */

  function repliesView() {
    var list = D.replies.filter(function (e) { return mine(e.mailbox); }); var any = D.mailboxes.some(function (m) { return m.connected; });
    view.appendChild(h('div', { class: 'crm-top' }, [h('h2', { text: 'Replies' }), any ? btn('Check mail now', function (b) { working(b, 'Checking…', function () { return api('POST', '/mailbox/check').then(function (d) { return refresh(d.filed ? plural(d.filed, 'message') + ' filed.' : 'Nothing new.'); }); }); }) : null]));
    view.appendChild(h('p', { class: 'crm-text' }, any ? 'Mail from people on the prospect list is filed here and on their record. Your other mail is never saved in the portal.' : ['Replies show up here once a mailbox is connected to Microsoft. ', h('a', { href: '#setup', text: 'Connect one under Setup' }), '. Until then, add replies to a prospect’s record as notes.']));
    if (any && !list.length) view.appendChild(h('p', { class: 'crm-text', text: 'No replies yet.' }));
    list.forEach(function (e) {
      var unread = e.kind === 'reply' && !e.readAt;
      var row = mailRow(e, [unread ? h('span', { class: 'crm-tag is-new', text: 'New' }) : null, (e.status === 'bounced' ? ' Bounced, ' : e.kind === 'other' ? ' Automatic, ' : ' To ' + first(e.mailbox) + ', ') + shortDate(e.sentAt)], function (p) {
        if (unread) { unread = false; api('POST', '/emails/' + e.id + '/read').then(function (d) { e.readAt = d.email.readAt; drawTabs('replies'); }, function () {}); }
        return [h('p', { class: 'crm-muted', text: (e.fromName ? e.fromName + ', ' : '') + e.fromEmail }), h('p', { class: 'crm-pre crm-text', text: e.body }), h('div', { class: 'crm-actions' }, [p.doNotContact || e.kind !== 'reply' ? null : btn('Reply', function (b) { working(b, 'Starting…', function () { return api('POST', '/emails/' + e.id + '/reply').then(load).then(function () { go('#p-' + e.prospectId); }); }); }, 'btn-small--brand'), p.id ? h('a', { class: 'btn-small', href: '#p-' + p.id, text: 'Open the record' }) : null, e.webLink ? h('a', { class: 'btn-small', href: e.webLink, target: '_blank', rel: 'noopener' }, ['Open in Outlook', h('span', { class: 'crm-sr', text: ' (opens in a new tab)' })]) : null])];
      }); view.appendChild(row);
    });
  }

  /* ----------------------------------------------------------- pitches --- */

  function pitchesView() {
    var list = D.pitches.filter(function (p) { return !p.owner || mine(p.owner); });
    if (openPitch !== 'new' && !list.some(function (p) { return p.id === openPitch; })) openPitch = list[0] ? list[0].id : 'new';
    var left = h('div', {}); var right = h('div', {}); view.appendChild(h('div', { class: 'crm-top' }, [h('h2', { text: 'Pitches' }), btn('New pitch', function () { open('new'); }, 'btn-small--brand')]));
    view.appendChild(h('div', { class: 'crm-library' }, [left, right]));
    function open(id) { if (!mayLeave()) return; unsaved = []; openPitch = id; paint(); say(''); }
    function paint() {
      clear(left);
      [['pitch', 'First emails'], ['followup', 'Follow-ups']].forEach(function (g) {
        left.appendChild(h('h3', { text: g[1] })); left.appendChild(h('ul', { class: 'crm-list' }, list.filter(function (p) { return p.kind === g[0]; }).map(function (p) {
          return h('li', {}, h('button', { type: 'button', class: 'crm-pick', 'aria-current': p.id === openPitch ? 'true' : null, on: { click: function () { open(p.id); } } }, [h('b', { text: p.name }), h('small', { text: (p.owner ? first(p.owner) + ' only' : 'Both') + (p.used ? ', used ' + plural(p.used, 'time') : '') })]));
        })));
      });
      clear(right).appendChild(editor(openPitch === 'new' ? { kind: 'pitch', owner: '' } : list.filter(function (p) { return p.id === openPitch; })[0]));
    }
    function editor(p) {
      var name = input(p.name, { maxlength: 120 }); var owner = select([['', 'Both of us']].concat(D.people.map(function (x) { return [x.email, x.first + ' only']; })), p.owner); var kind = select([['pitch', 'First email'], ['followup:1', 'First follow-up'], ['followup:2', 'Second follow-up'], ['followup:last', 'Last follow-up'], ['followup:', 'Any follow-up']], p.kind === 'followup' ? 'followup:' + p.useFor : 'pitch');
      var subject = input(p.subject, { maxlength: 250 }); var subjectField = field('Subject', subject); var ed = bodyEditor(p.body, 18); function kindChange() { subjectField.hidden = kind.value !== 'pitch'; } kind.addEventListener('change', kindChange); kindChange();
      function values() { var k = kind.value.split(':'); return { name: name.value, owner: owner.value, kind: k[0], useFor: k[1] || '', subject: subject.value, body: ed.area.value }; }
      var saved = JSON.stringify(values()); var entry = { dirty: function () { return JSON.stringify(values()) !== saved; }, save: function () { return Promise.resolve(); } }; unsaved.push(entry);
      var pv = previewer(function () { return { subject: subject.value || 'Follow-up', body: ed.area.value, mailbox: owner.value || me() }; });
      function store(path, method, v, m) { return api(method, path, v).then(function (d) { openPitch = d.pitch.id; unsaved = []; return refresh(m); }); }
      var tester = box(owner.value || me());
      return h('div', {}, [
        h('div', { class: 'crm-grid' }, [field('Name', name, 'Only you two see this.'), field('Used for', kind), field('Who uses it', owner)]), subjectField, ed.node,
        h('div', { class: 'crm-tags', role: 'group', 'aria-label': 'Insert a field that fills itself in' }, D.tags.map(function (t) { var b = btn(t[0], function () { insertAt(ed.area, t[0], ''); }); b.title = t[1]; return b; })),
        claudePanel({ placeholder: 'Make it half as long, and lead with lost sales', buttons: [['Rewrite', function (t, out) { if (!t) return Promise.reject(new Error('Tell Claude what to change first.')); return api('POST', '/ai/rewrite', { mailbox: owner.value || me(), subject: subject.value, body: ed.area.value, direction: t, target: kind.value === 'pitch' ? 'both' : 'body' }).then(function (d) { suggestion(out, 'Claude’s version', (kind.value === 'pitch' ? 'Subject: ' + d.subject + '\n\n' : '') + d.body, function () { subject.value = d.subject; ed.area.value = d.body; pv.update(); ed.area.focus(); }); }); }]] }),
        h('div', { class: 'crm-actions' }, [btn('Save pitch', function (b) { working(b, 'Saving…', function () { return store(p.id ? '/pitches/' + p.id : '/pitches', p.id ? 'PUT' : 'POST', values(), 'Pitch saved.'); }); }, 'btn-small--brand'), pv.button,
          tester.connected && tester.mine ? btn('Send me a test', function (b) { working(b, 'Sending…', function () { var v = values(); return api('POST', '/test', { subject: v.subject || 'Follow-up', body: v.body, mailbox: tester.mailbox }).then(function () { say('Test sent to ' + tester.mailbox + '.'); }); }); }) : null,
          p.id ? btn('Duplicate', function (b) { working(b, 'Copying…', function () { return store('/pitches', 'POST', Object.assign(values(), { name: (name.value + ' (copy)').slice(0, 120) }), 'You’re now editing the copy.'); }); }) : null,
          p.id ? sure('Delete', 'Delete this pitch?', function () { unsaved = []; api('DELETE', '/pitches/' + p.id).then(function () { openPitch = null; return refresh('Pitch deleted.'); }, oops); }, 'btn-small--danger') : null]), pv.frame]);
    }
    paint();
    var sigs = h('section', { class: 'portal-section', 'aria-labelledby': 'crm-sigs' }, [h('h2', { id: 'crm-sigs', text: 'Signatures' }), h('p', { class: 'crm-text', text: 'Added under every email, along with the line on how to opt out. Either of you can edit both.' })]);
    sigs.appendChild(h('div', { class: 'crm-sigs' }, D.signatures.map(sigForm))); view.appendChild(sigs);
  }
  function sigForm(s) {
    var c = { name: input(s.name), title: input(s.title), phone: input(s.phone), email: input(s.email, { type: 'email' }), website: input(s.website), line: input(s.line) }; var logo = h('input', { type: 'checkbox' }); logo.checked = s.logo !== 'no';
    var name = 'crm-sig-' + (++uid); var frame = h('iframe', { class: 'crm-frame crm-frame--sig', name: name, title: 'Preview of ' + s.mailbox + '’s signature', sandbox: 'allow-popups', src: API + '/signatures/' + encodeURIComponent(s.mailbox) + '/preview' });
    return h('div', {}, [h('h3', { text: s.mailbox }), h('div', { class: 'crm-two' }, [field('Name', c.name), field('Title', c.title), field('Phone', c.phone), field('Email', c.email), field('Website', c.website), field('Extra line (optional)', c.line)]), h('p', {}, h('label', { class: 'crm-check' }, [logo, 'Show the Accessrank logo'])),
      btn('Save signature', function (b) { working(b, 'Saving…', function () { var v = { logo: logo.checked ? 'yes' : 'no' }; Object.keys(c).forEach(function (k) { v[k] = c[k].value; }); return api('PUT', '/signatures/' + encodeURIComponent(s.mailbox), v).then(function (d) { Object.assign(s, d.signature); frame.src = API + '/signatures/' + encodeURIComponent(s.mailbox) + '/preview?t=' + Date.now(); say(s.mailbox + '’s signature saved.'); }); }); }), h('p', { class: 'crm-muted', text: 'Saved version:' }), frame]);
  }

  /* ------------------------------------------------------------- setup --- */

  function setupView() {
    view.appendChild(h('h2', { text: 'Setup' }));
    var m = h('section', { class: 'portal-section', 'aria-labelledby': 'crm-ms' }, [h('h3', { id: 'crm-ms', text: 'Microsoft mailboxes' }), h('p', { class: 'crm-text', text: 'Connect your own mailbox to send from the portal and have replies filed here. Email you send also shows in Outlook’s Sent Items, and email you send a prospect from Outlook is logged here. You sign in on Microsoft’s own page; the portal never sees your password.' })]);
    if (!D.microsoft) { m.appendChild(h('p', { class: 'crm-notice' }, 'Not set up on the server yet. Until it is, use Open in Outlook on each email.')); m.appendChild(h('ol', { class: 'crm-steps' }, [h('li', {}, ['At ', link('entra.microsoft.com', 'https://entra.microsoft.com'), ', register an app for this organization only, with the web redirect address ', h('code', { text: location.origin + API + '/mailbox/callback' }), '.']), h('li', { text: 'Give it the delegated Microsoft Graph permissions User.Read, Mail.ReadWrite, Mail.Send and offline_access, then grant admin consent.' }), h('li', {}, ['Create a client secret and save the three values with ', h('code', { text: 'fly secrets set MS_TENANT_ID=… MS_CLIENT_ID=… MS_CLIENT_SECRET=…' })])])); }
    D.mailboxes.forEach(function (b) {
      m.appendChild(h('div', { class: 'crm-box-row' }, [h('div', {}, [h('p', {}, h('strong', { text: b.mailbox })), h('p', { class: 'crm-muted', text: b.connected ? 'Connected by ' + b.connectedBy + (b.syncedAt ? ', last checked ' + shortDate(b.syncedAt) : '') : 'Not connected' }), b.error ? h('p', { class: 'crm-muted crm-bad', text: b.error }) : null]),
        h('div', { class: 'row-actions' }, [D.microsoft && (!b.connected || b.mine) ? h('a', { class: 'btn-small' + (b.connected ? '' : ' btn-small--brand'), href: API + '/mailbox/connect?mailbox=' + encodeURIComponent(b.mailbox), text: b.connected ? 'Reconnect' : 'Connect to Microsoft' }) : null, b.connected && b.mine ? sure('Disconnect', 'Stop sending and filing?', function () { api('POST', '/mailbox/disconnect', { mailbox: b.mailbox }).then(function () { return refresh('Disconnected.'); }, oops); }) : null])]));
    });
    view.appendChild(m);
    var s = D.settings; var address = input(s.address); var daily = input(s.daily, { type: 'number', min: 1, max: 100 }); var weekly = input(s.weekly, { type: 'number', min: 1, max: 400 }); var days = input(s.followUpDays, { type: 'number', min: 1, max: 30 }); var tries = input(s.maxTries, { type: 'number', min: 1, max: 6 });
    view.appendChild(h('section', { class: 'portal-section', 'aria-labelledby': 'crm-send' }, [h('h3', { id: 'crm-send', text: 'Sending' }), h('p', { class: 'crm-text', text: 'An email goes out the moment you press Send, at any hour. The daily and weekly numbers are only a guide: the Outbox tells you when you pass them, because a lot of cold email in a short time can land in spam.' }),
      h('div', { class: 'crm-four' }, [field('Guide: emails a day, each', daily), field('Guide: emails a week, each', weekly), field('Days before a follow-up', days), field('Emails in all', tries)]),
      s.address ? null : h('p', { class: 'crm-notice', text: 'There’s no postal address in the footer yet. US law (CAN-SPAM) requires one on sales email. A PO box or a business mailbox service counts, so it needn’t be a home address.' }),
      field('Postal address for the footer', address, 'It appears as: ' + s.footer),
      btn('Save', function (b) { working(b, 'Saving…', function () { return api('PUT', '/settings', { address: address.value, daily: daily.value, weekly: weekly.value, followUpDays: days.value, maxTries: tries.value }).then(function () { return refresh('Saved.'); }); }); }, 'btn-small--brand')]));
  }

  /* ------------------------------------------------------------- start --- */

  var OUTCOMES = { connected: ['Mailbox connected. Replies will start showing up within a few minutes.', ''], wrong_account: ['You signed in to Microsoft with a different account. Connect again and choose the mailbox you picked here.', 'error'], admin: ['Microsoft says an administrator has to approve this app first. With email bought through GoDaddy, that may mean asking GoDaddy.', 'error'], refused: ['The Microsoft sign-in was cancelled.', 'error'], expired: ['That sign-in took too long. Connect again.', 'error'], failed: ['Microsoft didn’t finish the sign-in. Check the three MS_ settings on the server, then try again.', 'error'] };
  var lastHash = location.hash; var putBack = false;
  window.addEventListener('hashchange', function () {
    if (putBack) { putBack = false; return; } if (!D) return;
    if (!mayLeave()) { putBack = true; location.hash = lastHash; return; }
    lastHash = location.hash; say(arriving); arriving = ''; draw(); window.scrollTo(0, 0);
  });
  window.addEventListener('beforeunload', function (e) { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });
  load().then(function () {
    var saved = recall('ar-crm-who'); who = saved === 'both' || D.people.some(function (p) { return p.email === saved; }) ? saved : D.me.mailbox || 'both';
    drawSwitch(); draw(true);
    var q = new URLSearchParams(location.search).get('mailbox');
    if (q && OUTCOMES[q]) { say(OUTCOMES[q][0], OUTCOMES[q][1]); history.replaceState(null, '', location.pathname + location.hash); }
  }, function (e) { clear(view).appendChild(h('p', { class: 'crm-text', text: e.message })); });
}());
