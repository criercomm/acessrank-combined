/* Accessrank — the posting engine (/portal/social, /portal/social-post) and blog editor (/portal/blog).
 *
 * Bundled after portal.js on portal pages. Like portal.js: no framework, and every value a person
 * typed is written with textContent or as a form value, never as markup. The one exception is the
 * blog preview, which shows HTML the server rendered from Markdown after escaping it.
 */
(function () {
  'use strict';

  var socialRoot = document.querySelector('[data-portal-social]');
  var postRoot = document.querySelector('[data-portal-social-post]');
  var blogRoot = document.querySelector('[data-portal-blog]');
  if (!socialRoot && !postRoot && !blogRoot) return;

  /* ------------------------------------------------------------ helpers --- */

  function api(method, path, body, file) {
    var options = { method: method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (file) { options.headers['Content-Type'] = 'application/octet-stream'; options.body = file; }
    else if (body !== undefined && body !== null) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
    return fetch(path, options).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (response.ok && data.ok) return data;
        var error = new Error(data.error || 'Something went wrong. Please try again.');
        error.code = data.code; error.field = data.field; error.status = response.status;
        throw error;
      });
    }, function () { throw new Error('We couldn’t reach the server. Check your connection and try again.'); })
      .catch(function (error) { if (error.code === 'signed_out') window.location.assign('/client-login'); throw error; });
  }

  function h(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === null || value === undefined || value === false) return;
      if (key === 'text') node.textContent = value;
      else if (key === 'class') node.className = value;
      else if (key === 'value') node.value = value;
      else node.setAttribute(key, value === true ? '' : value);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function setStatus(node, message, kind) {
    if (!node) return;
    node.textContent = message || '';
    node.classList.remove('is-error', 'is-success', 'is-working');
    if (message && kind) node.classList.add(kind === 'error' ? 'is-error' : kind === 'busy' ? 'is-working' : 'is-success');
  }
  function busy(button, label) {
    if (!button) return function () {};
    var text = button.textContent; button.disabled = true; button.setAttribute('aria-busy', 'true');
    if (label) button.textContent = label;
    return function () { button.disabled = false; button.removeAttribute('aria-busy'); if (label && button.textContent === label) button.textContent = text; };
  }
  function option(value, label, selected) { var o = h('option', { value: value, text: label }); if (selected) o.selected = true; return o; }
  function fillSelect(select, entries, current) {
    clear(select);
    entries.forEach(function (e) { select.appendChild(option(e[0], e[1], e[0] === current)); });
  }
  var dateFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  var igDateFmt = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
  var monthFmt = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  var whenFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles', timeZoneName: 'short' });
  function planDate(d) { return d ? dateFmt.format(new Date(d + 'T12:00:00Z')) : 'Unscheduled'; }
  function when(iso) { return iso ? whenFmt.format(new Date(iso)) : ''; }
  function clock(t) { var hh = +t.slice(0, 2); return (hh % 12 || 12) + (t.slice(3) === '00' ? '' : ':' + t.slice(3)) + (hh < 12 ? ' a.m.' : ' p.m.'); }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }

  /** datetime-local value in Pacific time for an ISO instant, and back. */
  function toLocalInput(iso) {
    if (!iso) return '';
    var parts = {};
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(iso)).forEach(function (p) { parts[p.type] = p.value; });
    return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute;
  }
  function fromLocalInput(value) {
    if (!value) return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
    if (!m) return null;
    var target = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    var guess = target;
    for (var i = 0; i < 2; i++) {
      var parts = {};
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        .formatToParts(new Date(guess)).forEach(function (p) { parts[p.type] = p.value; });
      guess += target - Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    }
    return new Date(guess).toISOString();
  }

  var STATUS_LABELS = { idea: 'Topic', draft: 'Draft', review: 'In review', approved: 'Approved', scheduled: 'Scheduled', published: 'Published', held: 'Held', denied: 'Denied' };
  var VSTATUS = { draft: 'Not scheduled', queued: 'Scheduled', posting: 'Posting…', posted: 'Posted', failed: 'Failed', manual: 'Post by hand' };
  var MEDIA_MODES = [['designs', 'All design slides'], ['first', 'First slide only'], ['uploads', 'Files from the media library'], ['none', 'Text only']];
  var FIELD_LABELS = {
    kicker: 'Small label at the top', headline: 'Headline', body: 'Supporting line', footer: 'Footer (bottom right)', stat: 'Big number', statLabel: 'What the number means',
    band: 'Second number', bandLabel: 'What the second number means', source: 'Source line', badLabel: 'First label', bad: 'First item', goodLabel: 'Second label', good: 'Second item',
    quote: 'Quote', attribution: 'Who said it, and where', facts: 'Facts, one per line (up to 3)', imageId: 'Photo from the media library', button: 'Button',
  };
  /** An ad's fields say where the words appear, and an ad with its own backgrounds has no photo to pick. */
  var AD_LABELS = { kicker: 'Small label at the top (optional)', headline: 'Headline in the ad', body: 'Copy in the ad', source: 'Source line (optional)', button: 'Button' };
  var AD_HINT = 'These words are drawn into the image at all four sizes. Press Enter for a line break, and put **double stars** around copy to make it bold. End the button with → to draw it as a link.';
  function fieldLabel(design, f) { return (design.layout === 'ad' && AD_LABELS[f]) || FIELD_LABELS[f] || f; }
  function designFields(design) {
    var own = design.layout === 'ad' && design.ad && Object.keys(design.ad).some(function (k) { return design.ad[k].imageId; });
    return cfg.builder.layouts[design.layout].fields.filter(function (f) {
      if (!own) return true;
      return f !== 'imageId' && (design[f] || Object.keys(design.ad).some(function (k) { return design.ad[k][f]; }));
    });
  }
  var LONG_FIELDS = { body: 1, statLabel: 1, quote: 1, facts: 1, bad: 1, good: 1, headline: 1, source: 1, bandLabel: 1 };

  var cfg = null;
  /** "Sources:" plus one line per source, the way a first comment reads. */
  function sourcesComment(lines) {
    lines = (lines || []).filter(Boolean);
    return lines.length ? 'Sources:\n' + lines.map(function (l) { return '• ' + l; }).join('\n') : '';
  }
  function loadConfig() { return cfg ? Promise.resolve(cfg) : api('GET', '/api/portal/social/config').then(function (d) { cfg = d; return d; }); }
  function bucketEntries() { return Object.keys(cfg.builder.buckets).map(function (k) { return [k, cfg.builder.buckets[k].label]; }); }
  function fillBuckets(root, current) { Array.prototype.forEach.call(root.querySelectorAll('[data-bucket-select]'), function (s) { fillSelect(s, bucketEntries(), current); }); }

  function mediaThumb(m) {
    if (m.kind === 'video') return h('video', { class: 'social-thumb', src: m.url, preload: 'metadata', muted: true, 'aria-label': m.altText || m.name });
    return h('img', { class: 'social-thumb', src: m.url + (m.url.indexOf('?') < 0 ? '?' : '&') + 'size=thumb', alt: m.altText || '', loading: 'lazy' });
  }
  function formatBytes(b) { return b < 1024 * 1024 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / 1048576).toFixed(1) + ' MB'; }

  function uploadFiles(files, query, status, done) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    var i = 0;
    (function next() {
      if (i >= list.length) { setStatus(status, plural(list.length, 'file') + ' uploaded.', 'success'); done(); return; }
      var f = list[i++];
      setStatus(status, 'Uploading ' + f.name + '…', 'busy');
      api('POST', '/api/portal/social/media?name=' + encodeURIComponent(f.name) + (query || ''), null, f)
        .then(next, function (e) { setStatus(status, f.name + ': ' + e.message, 'error'); done(); });
    }());
  }

  /* --------------------------------------------- saving and deleting --- */

  function savedText(r) {
    if (!r.saved) return 'These images are already in the media library.';
    return plural(r.saved, 'image') + ' saved to the media library' + (r.already ? '. The other ' + r.already + ' were already there.' : '.');
  }

  /** Deleting can't be undone, so it names the post and asks first. `gone` runs once the post is deleted. */
  function deleteDialog(p, opener, gone) {
    var note = h('p', { class: 'form-status', role: 'alert' });
    var no = h('button', { class: 'btn-small', type: 'button', text: 'Keep post' });
    var yes = h('button', { class: 'btn-small btn-small--danger', type: 'button', text: 'Delete post' });
    var keep = p.designs ? h('input', { type: 'checkbox', id: 'del-keep' }) : null;
    if (keep) keep.checked = true;
    var dialog = h('dialog', { class: 'ig-dialog social-delete', 'aria-labelledby': 'del-title', 'aria-describedby': 'del-text' }, [
      h('h2', { id: 'del-title', text: 'Delete this post?' }),
      h('p', { class: 'social-delete-name', text: p.title }),
      h('p', { id: 'del-text', text: (p.status === 'scheduled' ? 'It’s scheduled, and deleting it means it won’t go out. ' : '') + 'Its copy' + (p.designs ? ', editable designs' : '') + ' and approvals are deleted for good. Photos and videos uploaded to it stay in the media library.' }),
      keep ? h('div', { class: 'field field--check' }, [keep, h('label', { for: 'del-keep', text: 'Save the finished images to the media library' })]) : null,
      note, h('div', { class: 'row-actions' }, [no, yes]),
    ]);
    var deleted = false; var working = false;
    document.body.appendChild(dialog);
    no.addEventListener('click', function () { dialog.close(); });
    dialog.addEventListener('click', function (e) { if (e.target === dialog && !working) dialog.close(); });
    dialog.addEventListener('cancel', function (e) { if (working) e.preventDefault(); });
    dialog.addEventListener('close', function () { dialog.remove(); if (!deleted) opener.focus(); });
    yes.addEventListener('click', function () {
      var saving = keep && keep.checked;
      var done = busy(yes, saving ? 'Saving and deleting…' : 'Deleting…'); working = true; no.disabled = true; if (keep) keep.disabled = true;
      api('DELETE', '/api/portal/social/posts/' + p.id + (saving ? '?keepImages=1' : '')).then(function (r) {
        deleted = true; dialog.close();
        gone('“' + p.title + '” deleted.' + (r.kept ? ' ' + savedText(r.kept) : ''));
      }, function (e) { working = false; no.disabled = false; if (keep) keep.disabled = false; done(); setStatus(note, e.message, 'error'); });
    });
    dialog.showModal(); no.focus();
  }

  /** Moving a post to another day from the calendar. Saved with the button, so a stray click changes nothing. */
  function dateDialog(p, opener, moved) {
    var live = p.status === 'scheduled';
    var note = h('p', { class: 'form-status', role: 'alert' });
    var input = h('input', { type: 'date', id: 'md-date', value: p.date || '', min: live ? toLocalInput(new Date().toISOString()).slice(0, 10) : null, 'aria-describedby': 'md-text' });
    var no = h('button', { class: 'btn-small', type: 'button', text: 'Cancel' });
    var none = p.date && !live ? h('button', { class: 'btn-small', type: 'button', text: 'Remove date' }) : null;
    var yes = h('button', { class: 'btn-small btn-small--brand', type: 'submit', text: 'Save date' });
    var form = h('form', { novalidate: true }, [
      h('div', { class: 'field' }, [h('label', { for: 'md-date', text: 'Post date' }), input]),
      h('p', { id: 'md-text', class: 'field-hint', text: live ? 'This post is scheduled. Platforms still waiting move to the new day at their usual times.' : 'Approvals stay in place. The post still has to be scheduled before it goes out.' }),
      note, h('div', { class: 'row-actions' }, [none, no, yes]),
    ]);
    var dialog = h('dialog', { class: 'ig-dialog social-delete', 'aria-labelledby': 'md-title' }, [h('h2', { id: 'md-title', text: p.date ? 'Change the date' : 'Set a date' }), h('p', { class: 'social-delete-name', text: p.title }), form]);
    var saved = false; var working = false;
    document.body.appendChild(dialog);
    function save(date, button) {
      if (working) return;
      if (date === (p.date || '')) { dialog.close(); return; }
      var done = busy(button, 'Saving…'); working = true;
      api('PUT', '/api/portal/social/posts/' + p.id, { date: date }).then(function () {
        saved = true; dialog.close();
        moved('“' + p.title + '” ' + (date ? 'moved to ' + planDate(date) : 'is now unscheduled') + '.');
      }, function (e) { working = false; done(); setStatus(note, e.message, 'error'); });
    }
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!input.value) { setStatus(note, 'Pick a date first.', 'error'); input.focus(); return; }
      save(input.value, yes);
    });
    if (none) none.addEventListener('click', function () { save('', none); });
    no.addEventListener('click', function () { dialog.close(); });
    dialog.addEventListener('click', function (e) { if (e.target === dialog && !working) dialog.close(); });
    dialog.addEventListener('cancel', function (e) { if (working) e.preventDefault(); });
    dialog.addEventListener('close', function () { dialog.remove(); if (!saved) opener.focus(); });
    dialog.showModal(); input.focus();
  }

  /* ========================================================== calendar === */

  function initCalendar(root) {
    var status = root.querySelector('[data-portal-status]');
    var cal = root.querySelector('[data-social-calendar]');
    var count = root.querySelector('[data-social-count]');
    var mix = root.querySelector('[data-social-mix]');
    var loading = root.querySelector('[data-social-loading]');
    var empty = root.querySelector('[data-social-empty]');
    var newForm = root.querySelector('[data-social-new-form]');
    var filters = { status: root.querySelector('[data-filter="status"]'), bucket: root.querySelector('[data-filter="bucket"]'), posted: root.querySelector('[data-filter="posted"]') };
    var mediaFilter = root.querySelector('[data-media-filter]');
    var kindFilter = root.querySelector('[data-media-kind]');
    var mediaList = root.querySelector('[data-media-list]');
    var grouped = root.querySelector('[data-media-grouped]');
    var state = { posts: [], media: [], connections: {}, library: { tabs: {}, open: null } };
    var openEditor = postDialog(status, function () { return state.media; }, function () { return load(); });

    function askDelete(p, opener) {
      deleteDialog(p, opener, function (said) {
        var rows = Array.prototype.slice.call(cal.querySelectorAll('.social-cal-row'));
        var at = rows.map(function (r) { return r.getAttribute('data-post'); }).indexOf(p.id);
        var next = rows[at + 1] || rows[at - 1]; var nextId = next && next.getAttribute('data-post');
        function land() {
          var row = nextId && cal.querySelector('[data-post="' + nextId + '"]');
          (row ? row.querySelector('.social-cal-delete') || row.querySelector('.social-cal-preview') : root.querySelector('[data-social-new]')).focus({ preventScroll: true });
        }
        state.posts = state.posts.filter(function (x) { return x.id !== p.id; });
        renderCalendar(); land();
        setStatus(status, said, 'success');
        // The library has changed too: which posts use each file, and any images just saved.
        Promise.resolve(load()).then(function () { if (document.activeElement === document.body) land(); });
      });
    }

    function askDate(p, opener) {
      dateDialog(p, opener, function (said) {
        setStatus(status, said, 'success');
        load().then(function () {
          var at = cal.querySelector('[data-post="' + p.id + '"] .social-cal-date--button') || root.querySelector('[data-social-new]');
          at.focus({ preventScroll: true }); at.scrollIntoView({ block: 'center' });
        });
      });
    }

    function renderCalendar() {
      clear(cal);
      var shown = state.posts.filter(function (p) {
        return (!filters.status.value || p.status === filters.status.value) && (!filters.bucket.value || p.bucket === filters.bucket.value)
          && (!filters.posted.value || postedState(p) === filters.posted.value);
      });
      // A post that went out without a planned date belongs on the day it was posted, not under Unscheduled.
      function shownDay(p) { return p.date || p.posted.on || ''; }
      shown.sort(function (a, b) { 
        // Dated posts run in calendar order; unscheduled ones follow, newest first.
        if (!shownDay(a) && !shownDay(b)) return (b.createdAt || '').localeCompare(a.createdAt || '');
        return (shownDay(a) || '9999').localeCompare(shownDay(b) || '9999');
      });
      count.textContent = '(' + state.posts.length + ')';
      empty.hidden = state.posts.length > 0;
      var pillars = { access: 0, rank: 0, story: 0 };
      state.posts.forEach(function (p) { if (pillars[p.pillar] !== undefined) pillars[p.pillar]++; });
      var ar = pillars.access + pillars.rank;
      mix.textContent = state.posts.length ? 'Mix: ' + pillars.access + ' Access, ' + pillars.rank + ' Rank' + (ar ? ' (' + Math.round(100 * pillars.access / ar) + '/' + Math.round(100 * pillars.rank / ar) + ')' : '') + ', ' + pillars.story + ' origin story.' : '';
      var month = null; var list = null;
      shown.forEach(function (p) {
        var day = shownDay(p);
        var m = day ? monthFmt.format(new Date(day + 'T12:00:00Z')) : 'Unscheduled';
        if (m !== month) {
          month = m;
          cal.appendChild(h('h3', { class: 'social-month', text: m }));
          if (!day) cal.appendChild(h('p', { class: 'field-hint', text: 'Written but not on the calendar. Give a post a date to schedule it, or mark it as posted once it’s out.' }));
          list = h('ul', { class: 'social-cal' });
          cal.appendChild(list);
        }
        var platforms = h('ul', { class: 'social-platforms', 'aria-label': 'Platforms' });
        p.platforms.forEach(function (v) {
          var label = (cfg.builder.platforms[v.platform] || {}).label || v.platform;
          var said = VSTATUS[v.status] + (v.postedAt ? ' ' + shortDay(v.postedAt) : '');
          var pill = h('button', { class: 'social-pill social-pill--button social-pill--' + v.status, type: 'button', 'aria-haspopup': 'dialog', 'data-open-key': p.id + '-' + v.platform, title: label + ': ' + said }, [
            h('span', { text: (v.status === 'posted' ? '✓ ' : '') + shortPlatform(v.platform) }), h('span', { class: 'visually-hidden', text: ': ' + said + '. Preview and edit ' + p.title }),
          ]);
          pill.addEventListener('click', function () { openEditor({ id: p.id }, v.platform, pill); });
          platforms.appendChild(h('li', {}, [pill]));
        });
        var look = h('button', { class: 'btn-small social-cal-preview', type: 'button', 'aria-haspopup': 'dialog', 'data-open-key': p.id }, ['Preview and edit', h('span', { class: 'visually-hidden', text: ' ' + p.title })]);
        look.addEventListener('click', function () { openEditor({ id: p.id }, p.platforms.length ? p.platforms[0].platform : 'linkedin', look); });
        // A post that has gone out anywhere is kept as the record, so it has no Delete.
        var del = p.posted.done ? h('span', { class: 'social-cal-nodel', 'aria-hidden': 'true' })
          : h('button', { class: 'btn-small social-cal-delete', type: 'button', 'aria-haspopup': 'dialog' }, ['Delete', h('span', { class: 'visually-hidden', text: ' ' + p.title })]);
        if (!p.posted.done) del.addEventListener('click', function () { askDelete(p, del); });
        var out = postedState(p);
        // Once it has gone out everywhere the date is the record of when, so it no longer moves.
        var date = out === 'all' ? h('span', { class: 'social-cal-date', text: planDate(day) })
          : h('button', { class: 'social-cal-date social-cal-date--button', type: 'button', 'aria-haspopup': 'dialog', title: p.date ? 'Change the date' : 'Set a date' }, [p.date || p.posted.on ? planDate(day) : 'Set a date', h('span', { class: 'visually-hidden', text: '. ' + (p.date ? 'Change the date of ' : 'Set a date for ') + p.title })]);
        if (out !== 'all') date.addEventListener('click', function () { askDate(p, date); });
        list.appendChild(h('li', { class: 'social-cal-row', 'data-post': p.id }, [
          date,
          h('span', { class: 'social-bucket social-bucket--' + p.pillar, text: p.bucketLabel }),
          h('a', { class: 'social-cal-title', href: '/portal/social-post?id=' + encodeURIComponent(p.id), text: p.title }),
          h('span', { class: 'social-status social-status--' + (out === 'no' ? p.status : 'published'), text: out === 'all' ? 'Posted' : out === 'some' ? 'Posted ' + p.posted.done + ' of ' + p.posted.total : STATUS_LABELS[p.status] + (p.status === 'review' ? ' · ' + p.approvals.done + ' approved' : '') }),
          h('div', { class: 'social-cal-end' }, [platforms, look, del]),
        ]));
      });
      if (state.posts.length && !shown.length) cal.appendChild(h('p', { class: 'portal-empty', text: 'Nothing matches these filters.' }));
    }

    function renderMedia() {
      clear(mediaList);
      // Finished copies of old ads would crowd out the photos and videos, so they show only when asked for by type.
      var sources = state.media.filter(function (m) { return mediaKind(m) !== 'finished'; });
      var files = kindFilter.value === 'finished' ? state.media : sources;
      root.querySelector('[data-media-count]').textContent = '(' + sources.length + ')';
      if (!files.length) { mediaList.appendChild(h('li', { class: 'portal-empty', text: 'No files yet.' })); return; }
      var shown = files.filter(function (m) { return (!mediaFilter.value || mediaState(m) === mediaFilter.value) && (!kindFilter.value || mediaKind(m) === kindFilter.value); });
      function row(m) { return mediaRow(m, state.posts, status, load, openEditor); }
      mediaList.classList.toggle('media-grid', grouped.checked);
      if (grouped.checked) {
        // What was open stays open when the list is drawn again, so saving a file doesn't lose its place.
        var closeLast = null;
        mediaGroups(shown).forEach(function (g, n) {
          mediaGroupItem(g, n, state.library, row, function (show) { if (closeLast && closeLast !== show) closeLast(false); closeLast = show; })
            .forEach(function (li) { mediaList.appendChild(li); });
        });
      } else shown.forEach(function (m) { mediaList.appendChild(row(m)); });
      if (!shown.length) mediaList.appendChild(h('li', { class: 'portal-empty', text: 'No files match these filters.' }));
    }

    function renderConnections() {
      var ul = root.querySelector('[data-conn-list]');
      clear(ul);
      Object.keys(cfg.builder.platforms).forEach(function (key) {
        var p = cfg.builder.platforms[key];
        var c = state.connections[key] || {};
        var result = h('span', { class: 'social-conn-result', role: 'status' });
        var test = h('button', { class: 'btn-small', type: 'button', text: 'Test connection' });
        test.addEventListener('click', function () {
          var done = busy(test, 'Testing…');
          api('GET', '/api/portal/social/connections/' + key + '/test').then(function (r) {
            result.textContent = r.message; result.className = 'social-conn-result ' + (r.ok ? 'is-ok' : 'is-bad');
          }, function (e) { result.textContent = e.message; result.className = 'social-conn-result is-bad'; }).then(done);
        });
        ul.appendChild(h('li', { class: 'social-conn' }, [
          h('span', { class: 'social-conn-name', text: p.label }),
          h('span', { class: 'social-conn-state ' + (c.manual ? '' : c.connected ? 'is-ok' : 'is-bad'), text: c.manual ? 'Posted by hand' : c.connected ? 'Connected' : 'Not connected' }),
          c.manual || c.connected ? null : h('code', { class: 'social-conn-needs', text: (c.needs || []).join(', ') }),
          c.manual ? null : test,
          result,
        ]));
      });
    }

    function load() {
      return api('GET', '/api/portal/social/posts').then(function (d) {
        state.posts = d.posts; state.media = d.media; state.connections = d.connections;
        loading.hidden = true;
        renderCalendar(); renderMedia(); renderConnections();
      }).catch(function (e) { loading.hidden = true; setStatus(status, e.message, 'error'); });
    }

    root.querySelector('[data-social-new]').addEventListener('click', function () {
      newForm.hidden = false; newForm.querySelector('input').focus();
    });
    root.querySelector('[data-social-new-cancel]').addEventListener('click', function () { newForm.hidden = true; });
    newForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = { title: newForm.title.value, date: newForm.date.value, bucket: newForm.bucket.value };
      api('POST', '/api/portal/social/posts', body).then(function (d) {
        window.location.assign('/portal/social-post?id=' + encodeURIComponent(d.post.id));
      }, function (err) { setStatus(status, err.message, 'error'); });
    });
    var importBtn = root.querySelector('[data-social-import]');
    importBtn.addEventListener('click', function () {
      var done = busy(importBtn, 'Loading…');
      setStatus(status, 'Loading the plan and rendering January’s designs at every size. This takes a minute…', 'busy');
      api('POST', '/api/portal/social/import-plan').then(function (r) {
        setStatus(status, r.created ? 'Loaded ' + plural(r.created, 'post') + (r.video ? ', the first video' : '') + (r.blog ? ' and ' + plural(r.blog, 'blog draft') : '') + '.' : 'Everything in the plan is already here.', 'success');
        return load();
      }, function (e) { setStatus(status, e.message, 'error'); }).then(done);
    });
    root.querySelector('[data-media-input]').addEventListener('change', function (e) {
      uploadFiles(e.target.files, '', status, function () { e.target.value = ''; load(); });
    });
    Object.keys(filters).forEach(function (k) { filters[k].addEventListener('change', renderCalendar); });
    mediaFilter.addEventListener('change', renderMedia);
    kindFilter.addEventListener('change', renderMedia);
    grouped.addEventListener('change', renderMedia);

    return loadConfig().then(function () {
      fillBuckets(root, 'lawsuit');
      cfg.builder.statuses.forEach(function (s) { filters.status.appendChild(option(s, STATUS_LABELS[s])); });
      bucketEntries().forEach(function (b) { filters.bucket.appendChild(option(b[0], b[1])); });
      return load();
    });
  }

  function shortPlatform(p) {
    return { linkedin: 'LI', facebook: 'FB', instagram: 'IG', instagram_story: 'Story', x: 'X', linkedin_jp: 'JP', linkedin_carlos: 'CM' }[p] || p;
  }

  var dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });
  function shortDay(iso) { return iso ? dayFmt.format(new Date(iso)) : ''; }
  /** 'all' when every platform version has gone out, 'some' when part of it has, otherwise 'no'. */
  function postedState(p) { return !p.posted.done ? 'no' : p.posted.done === p.posted.total ? 'all' : 'some'; }
  function wasPosted(m) { return (m.usedIn || []).some(function (u) { return u.platforms.some(function (v) { return v.status === 'posted'; }); }); }
  /** A finished ad has its words drawn in; a photo can be used to build a new one. */
  function mediaKind(m) { return m.kind === 'video' ? 'video' : m.finished ? 'finished' : 'photo'; }
  function mediaState(m) { return wasPosted(m) ? 'posted' : (m.usedIn || []).length ? 'used' : 'unused'; }

  /** Where a library file is used: each post it's in, with what has gone out and what hasn't. */
  function mediaUses(m, posts, open) {
    var box = h('div', { class: 'social-uses' });
    (m.usedIn || []).forEach(function (u) {
      var p = posts.filter(function (x) { return x.id === u.postId; })[0];
      if (!p) return;
      var out = u.platforms.filter(function (v) { return v.status === 'posted'; });
      var rest = u.platforms.filter(function (v) { return v.status !== 'posted'; });
      function name(v) { return (cfg.builder.platforms[v.platform] || {}).label || v.platform; }
      var line = h('p', { class: 'social-use' }, [h('strong', { text: p.title }), ' · ' + (p.date ? planDate(p.date) : p.posted.on ? 'No planned date' : 'Unscheduled')]);
      if (out.length) {
        line.appendChild(h('span', { class: 'social-use-posted' }, [' · ✓ Posted: ']));
        out.forEach(function (v, i) {
          if (i) line.appendChild(document.createTextNode(', '));
          var text = name(v) + ' ' + shortDay(v.postedAt);
          line.appendChild(v.url ? h('a', { href: v.url, target: '_blank', rel: 'noopener', text: text }) : document.createTextNode(text));
        });
      }
      if (rest.length) line.appendChild(document.createTextNode(' · Not posted: ' + rest.map(name).join(', ')));
      if (!u.platforms.length) line.appendChild(document.createTextNode(' · No written version uses it yet'));
      var btn = h('button', { class: 'btn-small', type: 'button', 'aria-haspopup': 'dialog', 'data-open-key': m.id + '-' + p.id }, ['Preview and edit', h('span', { class: 'visually-hidden', text: ' ' + p.title })]);
      btn.addEventListener('click', function () { open({ id: p.id }, (u.platforms[0] || p.platforms[0] || { platform: 'linkedin' }).platform, btn); });
      box.appendChild(h('div', { class: 'social-use-row' }, [line, btn]));
    });
    if (!box.firstChild) box.appendChild(h('p', { class: 'social-use', text: 'Not used in a post yet.' }));
    return box;
  }

  /** One media library row: thumbnail, name, where it's used, alt text, download, delete. */
  function mediaRow(m, posts, status, reload, open) {
    var alt = h('textarea', { rows: '2', maxlength: '1000', 'aria-label': 'Alt text for ' + m.name, value: m.altText });
    var postSel = null;
    if (posts) {
      postSel = h('select', { 'aria-label': 'Post for ' + m.name });
      postSel.appendChild(option('', 'Library (any post)', !m.postId));
      posts.forEach(function (p) { postSel.appendChild(option(p.id, planDate(p.date) + ': ' + p.title, p.id === m.postId)); });
    }
    var save = h('button', { class: 'btn-small', type: 'button', text: 'Save' });
    save.addEventListener('click', function () {
      var done = busy(save, 'Saving…');
      api('PUT', '/api/portal/social/media/' + m.id, postSel ? { altText: alt.value, postId: postSel.value || null } : { altText: alt.value })
        .then(function () { setStatus(status, m.name + ' saved.', 'success'); reload(); }, function (e) { setStatus(status, e.message, 'error'); }).then(done);
    });
    var del = h('button', { class: 'btn-small btn-small--danger', type: 'button', text: 'Delete' });
    var armed = false;
    del.addEventListener('click', function () {
      if (!armed) { armed = true; del.textContent = 'Confirm delete'; setTimeout(function () { armed = false; del.textContent = 'Delete'; }, 4000); return; }
      api('DELETE', '/api/portal/social/media/' + m.id).then(function () { setStatus(status, m.name + ' deleted.', 'success'); reload(); }, function (e) { setStatus(status, e.message, 'error'); });
    });
    var start = null;
    if (open) {
      start = h('button', { class: 'btn-small' + ((m.usedIn || []).length ? '' : ' btn-small--brand'), type: 'button', 'aria-haspopup': 'dialog', 'data-open-key': m.id }, [(m.usedIn || []).length ? 'New post with this file' : 'Preview and write a post', h('span', { class: 'visually-hidden', text: ': ' + m.name })]);
      start.addEventListener('click', function () { open({ file: m }, 'linkedin', start); });
    }
    return h('li', { class: 'social-media-row' }, [
      mediaThumb(m),
      h('div', { class: 'social-media-main' }, [
        h('p', { class: 'file-name', text: m.name }),
        h('p', { class: 'file-meta', text: { video: 'Video', finished: 'Finished image', photo: 'Photo' }[mediaKind(m)] + ' · ' + formatBytes(m.bytes) + (m.notes ? ' · ' + m.notes : '') }),
        open ? mediaUses(m, posts, open) : null,
        h('label', { class: 'social-mini-label', text: 'Alt text' }), alt,
        h('div', { class: 'row-actions' }, [start, postSel, save, h('a', { class: 'btn-small', href: m.url + '?download=1', text: 'Download' }), del]),
      ]),
    ]);
  }

  /**
   * What a library file belongs with, read from its name: "15-Fourteen-Lawsuits-Square.mp4" is the 15 Square
   * version of "Fourteen Lawsuits". Sizes, lengths, slide and version numbers say which one it is.
   */
  function mediaFamily(m) {
    var name = m.name.replace(/\.[a-z0-9]+$/i, ''); var which = [];
    var number = /^(\d{1,2})-(?=\D)/.exec(name);
    if (number) { which.push(number[1]); name = name.slice(number[0].length); }
    var words = name.replace(/[-_\s]+/g, ' ').trim().split(' ');
    if (words.length > 2 && /^accessrank$/i.test(words[0]) && /-/.test(name)) words.shift();
    var tail = [];
    while (words.length > 1) {
      var last = words[words.length - 1];
      if (/^(square|portrait|story|landscape|vertical|horizontal|feed)$/i.test(last) || /^\d{1,2}[x×]\d{1,2}$/i.test(last) || /^\d{1,3}s$/i.test(last) || /^v\d{1,2}$/i.test(last)) tail.unshift(words.pop());
      else if (words.length > 2 && /^\d{1,2}$/.test(last) && /^slide$/i.test(words[words.length - 2])) { tail.unshift('Slide ' + words.pop()); words.pop(); }
      else break;
    }
    var title = words.join(' ');
    return { key: mediaKind(m) + '|' + title.toLowerCase(), title: title, which: which.concat(tail).join(' ') || 'Original' };
  }

  /** Files that are versions of one another, in the order the library gives them. */
  function mediaGroups(files) {
    var by = {}; var groups = [];
    files.forEach(function (m) {
      var f = mediaFamily(m);
      if (!by[f.key]) { by[f.key] = { key: f.key, title: f.title, files: [] }; groups.push(by[f.key]); }
      by[f.key].files.push({ m: m, which: f.which });
    });
    return groups;
  }

  var SIZE_ORDER = ['square', 'portrait', 'story', 'vertical', 'landscape'];
  function sizeRank(which) {
    which = which.replace(/16[x×]9/, 'landscape').replace(/4[x×]5/, 'portrait');
    for (var i = 0; i < SIZE_ORDER.length; i++) if (which.toLowerCase().indexOf(SIZE_ORDER[i]) >= 0) return i;
    return SIZE_ORDER.length;
  }

  /**
   * One ad in the library: a single picture, with a tab for each size it comes in. `keep` remembers the tab and
   * whether the details are open, so both survive the list being drawn again. Returns the item and its details,
   * which take the full width under the row.
   */
  function mediaGroupItem(g, n, keep, makeRow, onlyOpen) {
    var files = g.files.map(function (f, i) { return { m: f.m, which: f.which, i: i }; })
      .sort(function (a, b) { return sizeRank(a.which) - sizeRank(b.which) || a.i - b.i; });
    var one = files.length === 1;
    var bytes = files.reduce(function (t, f) { return t + (f.m.bytes || 0); }, 0);
    var used = files.filter(function (f) { return (f.m.usedIn || []).length; }).length;
    var out = files.filter(function (f) { return wasPosted(f.m); }).length;
    var bare = files.filter(function (f) { return !(f.m.altText || '').trim(); }).length;
    var title = one ? files[0].m.name : g.title;
    var kind = { video: 'Video', finished: 'Finished image', photo: 'Photo' }[mediaKind(files[0].m)];
    function some(k, all, part) { return k === files.length ? all : k + ' of ' + files.length + ' ' + part; }

    var at = Math.max(0, files.map(function (f) { return f.m.id; }).indexOf(keep.tabs[g.key]));
    var frame = h('div', { class: 'media-frame', id: 'mp-' + n });
    var tabs = []; var list = null;
    if (!one) {
      frame.setAttribute('role', 'tabpanel');
      list = h('div', { class: 'media-tabs', role: 'tablist', 'aria-label': 'Versions of ' + title });
      files.forEach(function (f, i) {
        var tab = h('button', { class: 'media-tab', type: 'button', role: 'tab', id: 'mt-' + n + '-' + i, 'aria-controls': 'mp-' + n, title: f.m.name, text: f.which });
        tab.addEventListener('click', function () { pick(i); });
        tab.addEventListener('keydown', function (e) {
          var to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: files.length - 1 }[e.key];
          if (to === undefined) return;
          e.preventDefault(); to = (to + files.length) % files.length; pick(to); tabs[to].focus();
        });
        tabs.push(tab); list.appendChild(tab);
      });
    }

    var details = h('li', { class: 'media-details', id: 'md-' + n, hidden: true });
    var toggle = h('button', { class: 'btn-small', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'md-' + n });
    var item = h('li', { class: 'media-item' }, [
      frame,
      list || h('div'),
      h('div', { class: 'media-item-text' }, [
        h('p', { class: 'file-name', text: title }),
        h('p', { class: 'file-meta', text: kind + (one ? '' : ' · ' + files.length + ' versions') + ' · ' + formatBytes(bytes) }),
        h('p', { class: 'file-meta', text: (out ? some(out, 'Posted', 'posted') : used ? some(used, 'In a post', 'in a post') : 'Not used in a post yet') + (bare ? ' · ' + (one ? 'Needs alt text' : bare + ' of ' + files.length + ' need alt text') : '') }),
      ]),
      h('div', {}, [toggle]),
    ]);

    function fill() { clear(details); details.appendChild(h('ul', { class: 'social-media-list' }, [makeRow(files[at].m)])); }
    function show(on) {
      if (on) fill();
      details.hidden = !on; item.classList.toggle('is-open', on);
      toggle.setAttribute('aria-expanded', String(on));
      clear(toggle);
      toggle.appendChild(document.createTextNode(on ? 'Close' : 'Edit and use'));
      toggle.appendChild(h('span', { class: 'visually-hidden', text: ': ' + title }));
    }
    function pick(i) {
      at = i; keep.tabs[g.key] = files[i].m.id;
      var f = files[i]; var pic = mediaThumb(f.m); pic.className = 'media-pic';
      if (f.m.kind === 'video') { pic.setAttribute('aria-hidden', 'true'); pic.removeAttribute('aria-label'); pic.tabIndex = -1; } else pic.alt = '';
      clear(frame);
      frame.appendChild(h('a', { href: f.m.url, target: '_blank', rel: 'noopener', title: 'Open full size' }, [pic, h('span', { class: 'visually-hidden', text: 'Open ' + f.m.name + ' full size in a new tab' })]));
      tabs.forEach(function (t, k) { t.setAttribute('aria-selected', String(k === i)); t.tabIndex = k === i ? 0 : -1; });
      if (tabs[i]) frame.setAttribute('aria-labelledby', tabs[i].id);
      if (!details.hidden) fill();
    }
    toggle.addEventListener('click', function () {
      var on = details.hidden;
      if (on) onlyOpen(show); // one at a time, so the details always sit under the row they belong to
      show(on); keep.open = on ? g.key : null;
    });
    pick(at);
    show(keep.open === g.key);
    if (keep.open === g.key) onlyOpen(show);
    return [item, details];
  }

  /* ================================================= Instagram preview === */

  var IG_HANDLE = 'accessrank';
  var IG_FOLD = 125; // Instagram doesn't publish the number; about 125 characters is the usual cut.
  var IG_HASHTAGS = 5;
  var IG_ICONS = {
    like: 'M12 20s-7.5-4.6-9-9.2C1.9 7.200 4.200 4.500 7.200 4.500c2 0 3.600 1.100 4.800 2.900 1.200-1.800 2.800-2.900 4.800-2.900 3 0 5.300 2.700 4.200 6.300C19.500 15.400 12 20 12 20z',
    comment: 'M4 5h16v11h-8l-4.500 4v-4H4z',
    share: 'M5 12h13M12.500 6.500 18 12l-5.500 5.500',
    save: 'M6.500 4h11v16.500L12 16l-5.500 4.500z',
    repost: 'M4 11V8.500h13.500M14.500 5l3.500 3.500-3.500 3.500M20 13v2.500H6.500M9.500 19 6 15.500 9.500 12',
    prev: 'M14.500 6 8.500 12l6 6',
    next: 'M9.500 6l6 6-6 6',
  };
  function igIcon(name) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'ig-icon');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', IG_ICONS[name]); svg.appendChild(path);
    return svg;
  }
  /** Caption text with its hashtags and mentions colored, the way Instagram shows them. */
  function igText(text) {
    return text.split(/([#@][\w.]*\w)/).map(function (part, i) { return i % 2 ? h('span', { class: 'ig-tag', text: part }) : document.createTextNode(part); });
  }
  /** Where the feed cuts a caption: about 125 characters, or the second line break if that's sooner. */
  function igFold(text) {
    var second = text.indexOf('\n', text.indexOf('\n') + 1);
    var cut = text.indexOf('\n') >= 0 && second > 0 ? Math.min(IG_FOLD, second) : IG_FOLD;
    return text.length > cut ? cut : -1;
  }

  /** Previews open with all the copy showing; this says how much of it people see before they tap "more". */
  function foldNote(first) {
    first = first.replace(/\s+/g, ' ').trim();
    return 'Before “more”, people see: “' + (first.length > 90 ? '…' + first.slice(-80) : first) + '”';
  }

  /**
   * A live preview of the Instagram feed post or Story. `read()` returns what the form holds now:
   * { body, comment, date, media: [{ kind, url, alt }], unsaved }. The media must already be in the
   * order and number the publisher would send (see mediaFor in server/lib/social-publish.js).
   */
  function igPreview(story, read) {
    var index = 0; var expanded = true; var shownKey = null; var ratioNote = '';
    var frame = h('div', { class: 'ig-media' });
    var dots = h('span', { class: 'ig-dots', 'aria-hidden': 'true' });
    var caption = h('p', { class: 'ig-caption' });
    var comment = h('p', { class: 'ig-caption ig-comment' });
    var date = h('p', { class: 'ig-date' });
    var notes = h('ul', { class: 'ig-notes' });
    var who = h('div', { class: 'ig-who' }, [h('img', { class: 'ig-avatar', src: '/assets/img/apple-touch-icon.png', alt: '' }), h('strong', { text: IG_HANDLE })]);
    var card = story
      ? h('div', { class: 'ig-card ig-card--story' }, [frame, h('span', { class: 'ig-progress', 'aria-hidden': 'true' }), who])
      : h('div', { class: 'ig-card' }, [who, frame, h('div', { class: 'ig-actions' }, [igIcon('like'), igIcon('comment'), igIcon('share'), dots, igIcon('save')]), caption, comment, date]);

    function checkRatio(w, hgt, video) {
      var r = w / hgt;
      ratioNote = '';
      if (video || story) {
        if (r > 0.6) ratioNote = (video ? 'This video' : 'This image') + ' isn’t 9:16, so it shows with bars above and below. Export a vertical version first.';
      } else {
        if (r < 0.795 || r > 1.915) ratioNote = 'Instagram only accepts feed images between 4:5 and 1.91:1. Crop this one before it goes out.';
        frame.style.aspectRatio = String(Math.max(0.8, Math.min(1.91, r)));
      }
      renderNotes(read());
    }

    function renderMedia(d) {
      if (index >= d.media.length) index = 0;
      var m = d.media[index];
      var key = m ? d.media.map(function (x) { return x.url; }).join('|') + '#' + index : '';
      if (key === shownKey) return;
      shownKey = key;
      var held = document.activeElement && frame.contains(document.activeElement) ? document.activeElement.getAttribute('data-step') : null;
      clear(frame); clear(dots);
      if (!m) { ratioNote = ''; frame.style.aspectRatio = ''; frame.appendChild(h('p', { class: 'ig-empty', text: 'No image yet. Instagram won’t take a post without an image or a video.' })); return; }
      var el;
      if (m.kind === 'video') {
        el = h('video', { src: m.url, controls: true, playsinline: true, preload: 'metadata', 'aria-label': m.alt || 'Video for this post' });
        el.addEventListener('loadedmetadata', function () { checkRatio(el.videoWidth, el.videoHeight, true); });
        frame.style.aspectRatio = '';
      } else {
        el = h('img', { src: m.url, alt: m.alt || 'Image ' + (index + 1) + ', no alt text yet' });
        // A carousel takes its shape from the first image and crops the rest to match.
        if (index === 0) el.addEventListener('load', function () { checkRatio(el.naturalWidth, el.naturalHeight, false); });
      }
      frame.appendChild(el);
      if (d.media.length < 2) return;
      frame.appendChild(h('span', { class: 'ig-count', text: (index + 1) + '/' + d.media.length }));
      [['prev', -1, 'Previous image'], ['next', 1, 'Next image']].forEach(function (b) {
        var to = index + b[1];
        if (to < 0 || to >= d.media.length) return;
        var btn = h('button', { class: 'ig-step ig-step--' + b[0], type: 'button', 'aria-label': b[2], 'data-step': b[0] }, [igIcon(b[0])]);
        btn.addEventListener('click', function () { index = to; update(); });
        frame.appendChild(btn);
      });
      d.media.forEach(function (x, i) { dots.appendChild(h('span', { class: i === index ? 'is-current' : '' })); });
      // The buttons are rebuilt on every step; keep the keyboard where it was.
      if (held) (frame.querySelector('[data-step="' + held + '"]') || frame.querySelector('[data-step]')).focus();
    }

    function renderCaption(d) {
      clear(caption); clear(comment);
      var text = d.body.trim();
      comment.hidden = !d.comment.trim();
      var cut = expanded ? -1 : igFold(text);
      caption.appendChild(h('strong', { text: IG_HANDLE + ' ' }));
      if (!text) caption.appendChild(h('span', { class: 'feed-none', text: 'No caption written yet' }));
      igText(cut < 0 ? text : text.slice(0, cut).trim() + '… ').forEach(function (n) { caption.appendChild(n); });
      if (igFold(text) >= 0) {
        var more = h('button', { class: 'ig-more', type: 'button', 'aria-expanded': expanded ? 'true' : 'false', text: expanded ? ' less' : 'more' });
        more.addEventListener('click', function () { expanded = !expanded; renderCaption(read()); caption.querySelector('.ig-more').focus(); });
        caption.appendChild(more);
      }
      comment.appendChild(h('strong', { text: IG_HANDLE + ' ' }));
      igText(d.comment.trim()).forEach(function (n) { comment.appendChild(n); });
      date.textContent = d.date;
    }

    function renderNotes(d) {
      var list = [];
      if (d.included === false) list.push('This version isn’t included, so it won’t be posted.');
      if (d.unsaved) list.push('The designs have unsaved changes. Save designs to see them here.');
      if (ratioNote) list.push(ratioNote);
      if (story) {
        list.push('Only the image or video is posted. The Story text and any link sticker aren’t added automatically; to include a link sticker, post the Story by hand.');
      } else {
        if (igFold(d.body.trim()) >= 0) list.push(foldNote(d.body.trim().slice(0, igFold(d.body.trim()))));
        var tags = (d.body.match(/#\w+/g) || []).length;
        if (tags > IG_HASHTAGS) list.push(tags + ' hashtags. Instagram now limits posts to ' + IG_HASHTAGS + '.');
        if (/(https?:\/\/|www\.)\S+/i.test(d.body)) list.push('The web address in this caption won’t be clickable on Instagram.');
      }
      clear(notes);
      list.forEach(function (t) { notes.appendChild(h('li', { text: t })); });
      notes.hidden = !list.length;
    }

    function update() {
      var d = read();
      renderMedia(d);
      if (!story) renderCaption(d);
      renderNotes(d);
    }
    return {
      update: update,
      go: function (i) { index = i; update(); },
      node: h('div', { class: 'ig-preview', role: 'group', 'aria-label': story ? 'Instagram Story preview' : 'Instagram feed preview' }, [
        h('p', { class: 'ig-title', text: 'Preview' }), card, notes,
      ]),
    };
  }

  /** The images or video an Instagram version would carry; mirrors mediaFor on the server. */
  function previewMedia(saved, mode, ids, fmt, pool, max) {
    var out;
    if (mode === 'none') return [];
    if (mode === 'uploads') {
      out = ids.map(function (i) { return pool.filter(function (m) { return m.id === i; })[0]; }).filter(Boolean)
        .map(function (m) { return { kind: m.kind, url: m.url, alt: m.altText }; });
      var videos = out.filter(function (m) { return m.kind === 'video'; });
      if (videos.length) return videos.slice(0, 1);
    } else {
      out = saved.slice(0, mode === 'first' ? 1 : undefined).filter(function (s) { return s.renders && s.renders[fmt]; })
        .map(function (s) { return { kind: 'image', url: '/api/portal/social/renders/' + s.id + '/' + fmt + '.png?v=' + encodeURIComponent(s.renders[fmt].at), alt: s.altText }; });
    }
    return out.slice(0, max);
  }
  function igDate(date) { return date ? igDateFmt.format(new Date(date + 'T12:00:00Z')) : ''; }

  /** Named by where the words show up in the post. A Story has no caption, so its text is only a note. */
  function bodyLabel(key) { return key === 'instagram_story' ? 'Story note (not posted)' : key === 'instagram' ? 'Copy below the image (caption)' : 'Copy above the image'; }
  function tabName(key) { return { linkedin: 'LinkedIn', facebook: 'Facebook', instagram: 'Instagram', instagram_story: 'Story', x: 'X', linkedin_jp: 'JP’s LinkedIn', linkedin_carlos: 'Carlos’s LinkedIn' }[key] || key; }
  /** The preview for one platform, whichever it is. */
  function channelPreview(key, read) {
    return key === 'instagram' || key === 'instagram_story' ? igPreview(key === 'instagram_story', read) : feedPreview(key, read);
  }

  /** Every platform's preview behind one row of buttons. `reads` is { platform: read() }, in the order to show them. */
  function channelSwitcher(reads, start, onSwitch) {
    var tabs = h('div', { class: 'social-format-tabs', role: 'group', 'aria-label': 'Which platform to preview' });
    var box = h('div'); var views = {};
    function show(key) {
      Object.keys(views).forEach(function (k) {
        var on = k === key;
        views[k].preview.node.hidden = !on;
        views[k].button.classList.toggle('is-current', on); views[k].button.setAttribute('aria-pressed', on ? 'true' : 'false');
        var video = views[k].preview.node.querySelector('video');
        if (!on && video) video.pause();
      });
      if (onSwitch) onSwitch(key);
    }
    Object.keys(reads).forEach(function (key) {
      var button = h('button', { class: 'btn-small', type: 'button', text: tabName(key) });
      button.addEventListener('click', function () { show(key); });
      var preview = channelPreview(key, reads[key]);
      preview.update();
      views[key] = { button: button, preview: preview };
      tabs.appendChild(button); box.appendChild(preview.node);
    });
    show(views[start] ? start : Object.keys(views)[0]);
    return { node: h('div', { class: 'ig-switcher' }, [tabs, box]), update: function () { Object.keys(views).forEach(function (k) { views[k].preview.update(); }); } };
  }

  /* ================================ LinkedIn, Facebook and X previews === */

  var FEEDS = {
    linkedin: { name: 'Accessrank', sub: 'Just now', fold: 210, more: '…more', actions: [['Like', 'like'], ['Comment', 'comment'], ['Repost', 'repost'], ['Send', 'share']] },
    facebook: { name: 'Accessrank', sub: 'Just now', fold: 477, more: 'See more', actions: [['Like', 'like'], ['Comment', 'comment'], ['Share', 'share']] },
    x: { name: 'Accessrank', sub: '@accessrankai · now', fold: 0, actions: [['Reply', 'comment'], ['Repost', 'repost'], ['Like', 'like'], ['Bookmark', 'save']] },
    linkedin_jp: { name: 'JP Lincoln', sub: 'Just now', fold: 210, more: '…more', actions: [['Like', 'like'], ['Comment', 'comment'], ['Repost', 'repost'], ['Send', 'share']], person: true },
    linkedin_carlos: { name: 'Carlos Marruffo', sub: 'Just now', fold: 210, more: '…more', actions: [['Like', 'like'], ['Comment', 'comment'], ['Repost', 'repost'], ['Send', 'share']], person: true },
  };
  /** The text as it goes out: the publisher adds the link at the end unless it's already in the text. */
  function sentText(d) {
    var text = d.body.trim();
    return d.link && text.indexOf(d.link.replace(/^https?:\/\//, '')) < 0 ? (text ? text + '\n\n' : '') + d.link : text;
  }

  /** A live preview of a LinkedIn, Facebook or X version. `read()` is the same as for igPreview, plus `link` and `page`. */
  function feedPreview(key, read) {
    var f = FEEDS[key];
    var expanded = true; var shownKey = null;
    var text = h('div', { class: 'feed-text' });
    var media = h('div', { class: 'feed-media' });
    var comment = h('div', { class: 'feed-comment' });
    var notes = h('ul', { class: 'ig-notes' });
    var avatar = f.person ? h('span', { class: 'feed-initials', 'aria-hidden': 'true', text: f.name.split(' ').map(function (w) { return w.charAt(0); }).join('').slice(0, 2) }) : h('img', { class: 'ig-avatar', src: '/assets/img/apple-touch-icon.png', alt: '' });
    var card = h('div', { class: 'ig-card feed-card feed-card--' + key.split('_')[0] }, [
      h('div', { class: 'ig-who' }, [avatar, h('div', {}, [h('strong', { text: f.name }), h('p', { class: 'feed-sub', text: f.sub })])]),
      text, media,
      h('p', { class: 'feed-actions', 'aria-hidden': 'true' }, f.actions.map(function (a) { return h('span', {}, [igIcon(a[1]), key === 'x' ? null : a[0]]); })),
      comment,
    ]);
    function tags(t) { return t.split(/([#@][\w.]*\w|https?:\/\/\S+)/).map(function (part, i) { return i % 2 ? h('span', { class: 'ig-tag', text: part }) : document.createTextNode(part); }); }
    function renderText(d) {
      clear(text);
      var t = sentText(d);
      if (!t) { text.appendChild(h('span', { class: 'feed-none', text: 'No text written yet' })); return; }
      var cut = f.fold && !expanded && t.length > f.fold;
      tags(cut ? t.slice(0, f.fold).trim() + '… ' : t).forEach(function (n) { text.appendChild(n); });
      if (f.fold && t.length > f.fold) {
        var more = h('button', { class: 'ig-more', type: 'button', 'aria-expanded': expanded ? 'true' : 'false', text: expanded ? ' less' : f.more.replace('…', '') });
        more.addEventListener('click', function () { expanded = !expanded; renderText(read()); text.querySelector('.ig-more').focus(); });
        text.appendChild(more);
      }
    }
    /* Several images: a grid the way this platform lays it out, or pages you swipe through. LinkedIn does
       both. A post sent from here is a photo grid; a PDF uploaded by hand is a carousel. */
    var isLinkedIn = key.indexOf('linkedin') === 0;
    var asPages = isLinkedIn && !(((cfg.connections || {}).linkedin || {}).connected);
    var page = 0; var opened = false;
    var choice = h('div', { class: 'feed-choice', role: 'group', 'aria-label': 'How the pages are posted' });
    [['Swipe carousel', true], ['Photo grid', false]].forEach(function (c) {
      var b = h('button', { class: 'btn-small', type: 'button', text: c[0] });
      b.addEventListener('click', function () { asPages = c[1]; opened = false; page = 0; update(); });
      choice.appendChild(b);
    });
    // The PDF is made from what's saved, so it waits while the images or slides have changes.
    var pdf = h('button', { class: 'btn-small feed-pdf', type: 'button', text: 'Download as PDF' });
    var pdfNote = h('span', { class: 'feed-pdf-note', role: 'status' });
    choice.appendChild(pdf);
    pdf.addEventListener('click', function () {
      var url = read().pdf; if (!url) return;
      var done = busy(pdf, 'Making the PDF…'); pdfNote.textContent = '';
      fetch(url, { credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) return res.json().catch(function () { return {}; }).then(function (e) { throw new Error(e.error || 'The PDF couldn’t be made. Please try again.'); });
        var name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
        return res.blob().then(function (blob) {
          var href = URL.createObjectURL(blob); var a = h('a', { href: href, download: name ? name[1] : 'LinkedIn Carousel.pdf' });
          card.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(href); }, 10000);
          pdfNote.textContent = 'Downloaded. In LinkedIn, start a post, choose Add a document and upload it.';
        });
      }).catch(function (e) { pdfNote.textContent = e.message; }).then(done);
    });
    var GRIDS = { linkedin: 5, facebook: 5, x: 4 };

    function renderPages(box, list) {
      if (page >= list.length) page = 0;
      var m = list[page];
      var frame = h('div', { class: 'feed-pages' }, [h('img', { src: m.url, alt: m.alt || 'Page ' + (page + 1) + ', no alt text yet' }), h('span', { class: 'ig-count', text: (page + 1) + ' / ' + list.length })]);
      [['prev', -1, 'Previous page'], ['next', 1, 'Next page']].forEach(function (b) {
        var to = page + b[1]; if (to < 0 || to >= list.length) return;
        var btn = h('button', { class: 'ig-step ig-step--' + b[0], type: 'button', 'aria-label': b[2], 'data-step': b[0] }, [igIcon(b[0])]);
        btn.addEventListener('click', function () { page = to; update(); (media.querySelector('[data-step="' + b[0] + '"]') || media.querySelector('[data-step]')).focus(); });
        frame.appendChild(btn);
      });
      box.appendChild(frame);
      if (!opened) return;
      var back = h('button', { class: 'ig-more feed-back', type: 'button', text: 'Back to the post' });
      back.addEventListener('click', function () { var was = page; opened = false; update(); var cells = media.querySelectorAll('.feed-cell'); if (cells.length) cells[Math.min(was, cells.length - 1)].focus(); });
      box.appendChild(back);
    }
    function renderGrid(box, list) {
      var most = GRIDS[key.split('_')[0]]; var shown = list.slice(0, most);
      var grid = h('div', { class: 'feed-grid feed-grid--' + key.split('_')[0] + ' feed-grid--' + shown.length });
      shown.forEach(function (m, i) {
        var hidden = i === most - 1 ? list.length - most : 0;
        var cell = h('button', { class: 'feed-cell', type: 'button', 'aria-label': 'Open image ' + (i + 1) + ' of ' + list.length + (hidden > 0 ? ', and ' + hidden + ' more' : '') }, [
          h('img', { src: m.url, alt: '' }), hidden > 0 ? h('span', { class: 'feed-extra', text: '+' + hidden }) : null]);
        cell.addEventListener('click', function () { opened = true; page = i; update(); (media.querySelector('[data-step="next"]') || media.querySelector('[data-step]')).focus(); });
        grid.appendChild(cell);
      });
      box.appendChild(grid);
    }
    function renderMedia(d) {
      var reshare = f.person && !d.media.length;
      var list = reshare ? (d.page && d.page.media) || [] : d.media;
      var many = list.length > 1;
      choice.hidden = !(isLinkedIn && many);
      pdf.hidden = reshare; pdfNote.hidden = reshare || !many;
      if (!pdf.hasAttribute('aria-busy')) pdf.disabled = !d.pdf;
      if (!d.pdf) pdfNote.textContent = 'Save the slides to download them as a PDF.'; else if (/^Save the slides/.test(pdfNote.textContent)) pdfNote.textContent = '';
      Array.prototype.slice.call(choice.children, 0, 2).forEach(function (b, i) { var on = (i === 0) === asPages; b.classList.toggle('is-current', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      var k = [reshare ? 'reshare' + ((d.page && d.page.body) || '') : '', asPages, opened, page].concat(list.map(function (m) { return m.url; })).join('|');
      if (k === shownKey) return;
      shownKey = k;
      clear(media);
      media.className = 'feed-media' + (reshare ? ' feed-media--reshare' : '');
      media.hidden = !list.length && !reshare;
      if (reshare) media.appendChild(h('p', { class: 'feed-sub', text: 'Reshares the Accessrank page post' }));
      if (many && (asPages || opened)) renderPages(media, list);
      else if (many) renderGrid(media, list);
      else if (list[0]) media.appendChild(list[0].kind === 'video'
        ? h('video', { src: list[0].url, controls: true, playsinline: true, preload: 'metadata', 'aria-label': list[0].alt || 'Video for this post' })
        : h('img', { src: list[0].url, alt: list[0].alt || 'Image 1, no alt text yet' }));
      if (reshare && d.page && d.page.body) media.appendChild(h('p', { class: 'feed-quote', text: d.page.body.trim().slice(0, 120) + (d.page.body.trim().length > 120 ? '…' : '') }));
    }
    function update() {
      var d = read();
      renderText(d); renderMedia(d);
      clear(comment); comment.hidden = !d.comment.trim();
      comment.appendChild(h('strong', { text: f.name + ' ' })); tags(d.comment.trim()).forEach(function (n) { comment.appendChild(n); });
      var list = [];
      if (d.included === false) list.push('This version isn’t included, so it won’t be posted.');
      if (f.fold && sentText(d).length > f.fold) list.push(foldNote(sentText(d).slice(0, f.fold)));
      if (key === 'linkedin' && d.media.length > 1) list.push(asPages ? 'LinkedIn shows swipeable pages only when a PDF is uploaded by hand: use Download as PDF. Posted from here, it goes out as the photo grid.' : 'This is how it looks when it’s posted from here.');
      if (key === 'x' && d.media.some(function (m) { return m.kind === 'video'; })) list.push('Video posts to X go out by hand for now.');
      if (d.media.some(function (m) { return !m.alt; })) list.push('Some images or videos here have no alt text yet.');
      clear(notes); list.forEach(function (t) { notes.appendChild(h('li', { text: t })); }); notes.hidden = !list.length;
    }
    // While a slide is being edited, turn to its page.
    return { update: update, go: function (i) { page = i; update(); }, node: h('div', { class: 'ig-preview', role: 'group', 'aria-label': (cfg.builder.platforms[key] || {}).label + ' preview' }, [choice, pdfNote, card, notes]) };
  }

  /* ============================================ preview and edit pop-up === */

  /**
   * One pop-up for the calendar and the media library: every platform's version of a post, editable,
   * with a live preview. `target` is { id } for a saved post, or { file } to start a new post from a
   * library file; a new post is created only when something is saved.
   */
  function postDialog(status, library, changed) {
    var heading = h('h2', { id: 'pe-title' });
    var meta = h('p', { class: 'file-meta' });
    var close = h('button', { class: 'btn-small', type: 'button', text: 'Close' });
    var message = h('p', { class: 'form-status', role: 'status', 'aria-live': 'polite' });
    var content = h('div');
    var opener = null; var post = null; var file = null; var panes = {}; var touched = false; var armed = false; var titleInput = null;
    // The post's designed slides, shared by every platform, as they stand in this pop-up. `extra` holds files uploaded here.
    var deck = { slides: [], dirty: false, editing: null }; var extra = [];
    var dialog = h('dialog', { class: 'ig-dialog', 'aria-labelledby': 'pe-title' }, [
      h('div', { class: 'ig-dialog-inner' }, [h('div', { class: 'pe-top' }, [h('div', { class: 'ig-dialog-head' }, [h('div', {}, [heading, meta]), close]), message]), content]),
    ]);
    document.body.appendChild(dialog);

    function dirty() { return deck.dirty || Object.keys(panes).some(function (k) { return panes[k].dirty; }); }
    /** Closing with unsaved text asks once more first. */
    function tryClose() {
      if (dirty() && !armed) {
        armed = true; close.textContent = 'Close without saving';
        setStatus(message, 'You have unsaved changes. Save them, or press Close without saving.', 'error');
        return;
      }
      dialog.close();
    }
    close.addEventListener('click', tryClose);
    dialog.addEventListener('cancel', function (e) { if (dirty() && !armed) { e.preventDefault(); tryClose(); } });
    // The dialog has no padding of its own, so a click that lands on it is a click outside the panel.
    dialog.addEventListener('click', function (e) { if (e.target === dialog) tryClose(); });
    dialog.addEventListener('close', function () {
      clear(content); panes = {};
      var back = opener; var key = back && back.getAttribute('data-open-key');
      if (back && document.contains(back)) back.focus();
      if (touched) {
        // The lists behind are rebuilt and the post may have moved, so find the same control again by its key.
        changed().then(function () { var now = key && document.querySelector('[data-open-key="' + key + '"]'); if (now) now.focus(); });
      }
    });

    function variant(key) { return post.variants.filter(function (v) { return v.platform === key; })[0]; }
    function pool() {
      var all = library().slice();
      (post.media || []).concat(extra).forEach(function (m) { if (!all.some(function (x) { return x.id === m.id; })) all.push(m); });
      return all;
    }

    /* ---- slides ---- */

    function loadDeck() {
      deck = { dirty: false, editing: null, slides: post.slides.map(function (s) {
        return { id: s.id, design: JSON.parse(JSON.stringify(s.design)), altText: s.altText || '', renders: s.renders || {}, saved: JSON.stringify(s.design), src: {} };
      }) };
      // A single ad opens with its text fields showing, since the words are what people come to change.
      if (deck.slides.length === 1 && deck.slides[0].design.layout === 'ad') deck.editing = deck.slides[0];
    }
    /** The picture for one slide at one size: the saved render, or a fresh one while it's being edited. */
    function slideUrl(slide, fmt) {
      var now = JSON.stringify(slide.design); var r = slide.renders[fmt];
      if (now === slide.saved && r) return '/api/portal/social/renders/' + slide.id + '/' + fmt + '.png?v=' + encodeURIComponent(r.at);
      var got = slide.src[fmt];
      if (!got || got.of !== now) renderSoon(slide, fmt);
      return got ? got.url : r ? '/api/portal/social/renders/' + slide.id + '/' + fmt + '.png?v=' + encodeURIComponent(r.at) : null;
    }
    function slideName(s) { return s.design.headline || s.design.quote || s.design.stat || cfg.builder.layouts[s.design.layout].label; }
    var rendering = [];
    function renderSoon(slide, fmt) {
      var job = rendering.filter(function (j) { return j.slide === slide && j.fmt === fmt; })[0];
      if (job) { clearTimeout(job.timer); } else { job = { slide: slide, fmt: fmt }; rendering.push(job); }
      job.timer = setTimeout(function () {
        rendering.splice(rendering.indexOf(job), 1);
        var of = JSON.stringify(slide.design);
        api('POST', '/api/portal/social/preview', { design: slide.design, format: fmt }).then(function (d) {
          slide.src[fmt] = { of: of, url: d.src };
          if (deck.slides.indexOf(slide) >= 0) Object.keys(panes).forEach(function (k) { if (!panes[k].node.hidden) { panes[k].refresh(); panes[k].paint(); } });
        }, function (e) { slide.src[fmt] = { of: of, url: slide.src[fmt] ? slide.src[fmt].url : null }; setStatus(message, e.message, 'error'); });
      }, 450);
    }
    function deckMedia(mode, fmt, max) {
      return deck.slides.slice(0, mode === 'first' ? 1 : max).map(function (s) { return { kind: 'image', url: slideUrl(s, fmt), alt: s.altText }; }).filter(function (m) { return m.url; });
    }
    function readFor(key) { return panes[key] ? panes[key].read() : null; }

    function renderHead() {
      heading.textContent = post.id ? post.title || 'Untitled post' : 'New post from ' + file.name;
      clear(meta);
      if (!post.id) { meta.textContent = 'Saved as an unscheduled post the first time you press Save.'; return; }
      var out = post.posted.done ? 'Posted ' + post.posted.done + ' of ' + post.posted.total : STATUS_LABELS[post.status];
      meta.appendChild(document.createTextNode((post.date ? planDate(post.date) : post.posted.on ? 'No planned date' : 'Unscheduled') + ' · ' + out + ' · '));
      meta.appendChild(h('a', { href: '/portal/social-post?id=' + encodeURIComponent(post.id), text: 'Open the full post' }));
    }

    function buildPane(key) {
      var v = variant(key); var p = cfg.builder.platforms[key];
      var fid = 'pe-' + key; var ids = v.mediaIds.slice(); var max = p.maxImages || 9; var person = !p.auto; var locked = v.status === 'posted' || v.status === 'posting';
      var story = key === 'instagram_story';
      var pane = { dirty: false };
      var on = h('input', { type: 'checkbox', id: fid + '-on' }); on.checked = v.enabled;
      var body = h('textarea', { id: fid + '-body', rows: story || key === 'x' ? '4' : '9', value: v.body });
      var counter = h('span', { class: 'social-counter' });
      var link = h('input', { id: fid + '-link', type: 'url', value: v.link, placeholder: 'https://accessrank.ai/…' });
      var comment = h('textarea', { id: fid + '-comment', rows: '2', value: v.firstComment });
      var mode = h('select', { id: fid + '-mode' }); 
      // A personal account reshares the page post unless something else was chosen for it.
      fillSelect(mode, person ? MEDIA_MODES.map(function (m) { return m[0] === 'none' ? ['none', 'None (reshare the page post)'] : m; }) : MEDIA_MODES, person && !v.enabled && !v.body ? 'none' : v.mediaMode);
      var strip = h('div', { class: 'pe-slides' });

      pane.read = function () {
        return {
          body: body.value, link: link.value.trim(), comment: comment.value, included: on.checked,
          date: igDate(post.date) || (v.postedAt ? shortDay(v.postedAt) : ''),
          media: mode.value === 'designs' || mode.value === 'first' ? deckMedia(mode.value, p.format, max) : previewMedia([], mode.value, ids, p.format, pool(), max),
          page: FEEDS[key] && FEEDS[key].person ? readFor('linkedin') : null,
          pdf: post.id && !deck.dirty && mode.value === v.mediaMode && ids.join() === v.mediaIds.join() ? '/api/portal/social/posts/' + post.id + '/variants/' + key + '/carousel.pdf' : null,
        };
      };
      var preview = channelPreview(key, pane.read);

      function refresh() {
        var n = body.value.length + (key === 'x' && link.value && body.value.indexOf(link.value.replace(/^https?:\/\//, '')) < 0 ? link.value.length + 2 : 0);
        counter.textContent = n.toLocaleString('en-US') + ' / ' + p.limit.toLocaleString('en-US');
        counter.classList.toggle('is-over', n > p.limit);
        preview.update();
      }
      pane.refresh = refresh;

      /* The list under "Images or video": this post's slides, or this platform's files, in the order they go out. */
      function fileChanged() { pane.dirty = true; armed = false; close.textContent = 'Close'; pane.tab.classList.add('is-dirty'); refresh(); }
      function deckChanged() { deck.dirty = true; armed = false; close.textContent = 'Close'; Object.keys(panes).forEach(function (k) { panes[k].refresh(); }); }
      function redraw(focusOn) {
        renderStrip();
        var el = focusOn && (strip.querySelector('[data-at="' + focusOn + '"]:not([disabled])') || strip.querySelector('[data-at="' + focusOn.replace(/^(up|down)/, function (w) { return w === 'up' ? 'down' : 'up'; }) + '"]:not([disabled])') || strip.querySelector('[data-at="add"]'));
        if (el) el.focus();
      }
      /** One row: picture, name, and the buttons that act on it. */
      function row(list, i, opts) {
        var n = i + 1; var acts = h('div', { class: 'pe-slide-acts' });
        function act(at, text, label, run, off) {
          var b = h('button', { class: 'btn-small', type: 'button', 'aria-label': label, 'data-at': at + '-' + i, disabled: off || null, text: text });
          b.addEventListener('click', run); acts.appendChild(b); return b;
        }
        function move(by) { var x = list.splice(i, 1)[0]; list.splice(i + by, 0, x); opts.changed(); redraw((by < 0 ? 'up-' : 'down-') + (i + by)); setStatus(message, opts.word + ' ' + n + ' is now ' + (n + by) + ' of ' + list.length + '. Save to keep it.'); }
        if (!locked) {
          if (opts.edit) act('edit', opts.editing ? 'Done' : 'Edit', (opts.editing ? 'Done editing slide ' : 'Edit slide ') + n, opts.edit).setAttribute('aria-expanded', opts.editing ? 'true' : 'false');
          act('up', '↑', 'Move ' + opts.word.toLowerCase() + ' ' + n + ' earlier', function () { move(-1); }, i === 0);
          act('down', '↓', 'Move ' + opts.word.toLowerCase() + ' ' + n + ' later', function () { move(1); }, i === list.length - 1);
          act('del', 'Delete', opts.word === 'Slide' ? 'Delete slide ' + n : 'Remove file ' + n + ' from ' + p.label, function () {
            list.splice(i, 1); if (opts.gone) opts.gone(); opts.changed(); redraw('del-' + Math.min(i, list.length - 1));
            setStatus(message, opts.word === 'Slide' ? 'Slide ' + n + ' removed. It’s deleted from the post when you save.' : 'Removed from ' + p.label + '. The file stays in the library. Save to keep it.');
          }).textContent = opts.word === 'Slide' ? 'Delete' : 'Remove';
        }
        return h('li', { class: 'pe-slide' + (opts.out ? ' is-out' : '') }, [h('div', { class: 'pe-slide-row' }, [
          h('span', { class: 'pe-slide-pic' }, [opts.pic]), h('span', { class: 'pe-slide-name' }, [h('strong', { text: n + '. ' }), opts.name, opts.out ? h('span', { class: 'pe-slide-out', text: ' Not sent on ' + p.label }) : null]), acts,
        ]), opts.panel || null]);
      }

      function firstField() { return strip.querySelector('.pe-slide-form select, .pe-slide-form input, .pe-slide-form textarea'); }
      /** The fields for one slide, open under its row. */
      function slideForm(slide, i) {
        var d = slide.design; var box = h('div', { class: 'pe-slide-form' }); var pic = h('img', { class: 'pe-slide-big', alt: 'Slide ' + (i + 1) + ' as it will look' });
        var first = slideUrl(slide, p.format); if (first) pic.src = first;
        function field(id, label, input) { return h('div', { class: 'field' }, [h('label', { for: id, text: label }), input]); }
        var lay = h('select', { id: fid + '-s-layout', 'data-first': '' }); fillSelect(lay, Object.keys(cfg.builder.layouts).map(function (k) { return [k, cfg.builder.layouts[k].label]; }), d.layout);
        var theme = h('select', { id: fid + '-s-theme' }); fillSelect(theme, cfg.builder.themes.map(function (t) { return [t, t.charAt(0).toUpperCase() + t.slice(1)]; }), d.theme);
        lay.addEventListener('change', function () { d.layout = lay.value; deckChanged(); renderStrip(); strip.querySelector('[data-first]').focus(); });
        theme.addEventListener('change', function () { d.theme = theme.value; deckChanged(); });
        box.appendChild(pic);
        // An ad's look is set; only its words are meant to change here.
        if (d.layout === 'ad' && d.ad) theme.disabled = lay.disabled = true;
        if (!(d.layout === 'ad' && d.ad)) box.appendChild(h('div', { class: 'social-grid' }, [field(lay.id, 'Layout', lay), field(theme.id, d.layout === 'ad' ? 'Colors (ads with no photo)' : 'Colors', theme)]));
        if (d.layout === 'ad') box.appendChild(h('p', { class: 'field-hint', text: AD_HINT }));
        designFields(d).forEach(function (f) {
          var id = fid + '-s-' + f; var input;
          if (f === 'imageId') {
            input = h('select', { id: id }); input.appendChild(option('', 'No photo', !d.imageId));
            pool().filter(function (m) { return mediaKind(m) === 'photo'; }).forEach(function (m) { input.appendChild(option(m.id, m.name, m.id === d.imageId)); });
          } else input = LONG_FIELDS[f] ? h('textarea', { id: id, rows: f === 'facts' ? '3' : '2', value: d[f] || '' }) : h('input', { id: id, type: 'text', value: d[f] === undefined ? (f === 'footer' ? 'accessrank.ai' : '') : d[f] });
          input.addEventListener('input', function () { d[f] = input.value; deckChanged(); strip.querySelectorAll('[data-name]')[i].textContent = slideName(slide); });
          box.appendChild(field(id, fieldLabel(d, f), input));
        });
        var alt = h('textarea', { id: fid + '-s-alt', rows: '2', value: slide.altText });
        alt.addEventListener('input', function () { slide.altText = alt.value; deckChanged(); });
        box.appendChild(field(alt.id, 'Alt text for this slide', alt));
        return box;
      }

      function renderStrip() {
        clear(strip); strip.hidden = mode.value === 'none';
        if (strip.hidden) return;
        var list = h('ol', { class: 'pe-slide-list' }); var foot = h('div', { class: 'pe-slide-add' }); var hint;
        if (mode.value === 'uploads') {
          var hasVideo = ids.some(function (x) { return pool().some(function (m) { return m.id === x && m.kind === 'video'; }); });
          ids.forEach(function (x, i) {
            var m = pool().filter(function (y) { return y.id === x; })[0];
            var firstVideo = hasVideo && ids.filter(function (y) { return pool().some(function (z) { return z.id === y && z.kind === 'video'; }); })[0] === x;
            list.appendChild(row(ids, i, { word: 'File', name: m ? m.name : 'A deleted file', pic: m ? mediaThumb(m) : h('span'), changed: fileChanged, out: hasVideo ? !firstVideo : i >= max }));
          });
          hint = hasVideo ? 'A post carries one video on its own, so the other files here won’t be sent.' : p.label + (max === 1 ? ' takes one image or video.' : ' takes up to ' + max + ' images, or one video.') + ' These files are only for ' + p.label + '.';
          if (!locked) {
            var full = ids.length >= max;
            var rest = pool().filter(function (m) { return ids.indexOf(m.id) < 0; });
            var pick = h('select', { id: fid + '-add', 'aria-label': 'Add a file from the library', 'data-at': 'add', disabled: full || !rest.length || null });
            pick.appendChild(option('', full ? 'Full. Remove a file to add another' : rest.length ? 'Add a file from the library…' : 'No other files in the library', true));
            rest.forEach(function (m) { pick.appendChild(option(m.id, m.name)); });
            pick.addEventListener('change', function () { if (!pick.value) return; ids.push(pick.value); fileChanged(); redraw('add'); });
            var up = h('input', { class: 'visually-hidden', type: 'file', id: fid + '-up', multiple: max > 1 || null, disabled: full || null, accept: 'image/png,image/jpeg,image/webp,image/gif,video/mp4,video/quicktime' });
            up.addEventListener('change', function () {
              var chosen = Array.prototype.slice.call(up.files); var room = max - ids.length;
              var over = chosen.length > room ? ' ' + (chosen.length - room) + ' didn’t fit.' : ''; chosen = chosen.slice(0, room);
              (function next(done) {
                if (!chosen.length) { fileChanged(); redraw('add'); setStatus(message, plural(done, 'file') + ' uploaded to the library and added here.' + over + ' Save to keep ' + (done === 1 ? 'it' : 'them') + ' on ' + p.label + '.', 'success'); return; }
                var f = chosen.shift(); setStatus(message, 'Uploading ' + f.name + '…', 'busy');
                api('POST', '/api/portal/social/media?name=' + encodeURIComponent(f.name), null, f).then(function (d) { extra.push(d.media); touched = true; ids.push(d.media.id); next(done + 1); }, function (e) { fileChanged(); redraw('add'); setStatus(message, f.name + ': ' + e.message, 'error'); });
              }(0));
            });
            foot.appendChild(pick); foot.appendChild(up); foot.appendChild(h('label', { class: 'btn-small upload-button' + (full ? ' is-disabled' : ''), for: up.id, text: 'Upload' }));
          }
        } else {
          deck.slides.forEach(function (slide, i) {
            var url = slideUrl(slide, p.format); var editing = deck.editing === slide && !locked;
            list.appendChild(row(deck.slides, i, {
              word: 'Slide', name: h('span', { 'data-name': '', text: slideName(slide) }), pic: h('img', { class: 'social-thumb', src: url || null, alt: '' }),
              changed: deckChanged, out: mode.value === 'first' ? i > 0 : i >= max, editing: editing, panel: editing ? slideForm(slide, i) : null,
              gone: function () { if (deck.editing === slide) deck.editing = null; },
              edit: function () { deck.editing = editing ? null : slide; renderStrip(); if (preview.go) preview.go(i); (editing ? strip.querySelector('[data-at="edit-' + i + '"]') : firstField()).focus(); },
            }));
          });
          var shares = post.variants.filter(function (x) { return x.platform !== key && x.enabled && (x.mediaMode === 'designs' || x.mediaMode === 'first') && (x.body || x.status !== 'draft'); });
          var gone = shares.filter(function (x) { return x.status === 'posted'; });
          function names(l) { return l.map(function (x) { return x.label; }).join(', '); }
          hint = (shares.length ? 'These slides are shared: changes also show on ' + names(shares) + '.' : 'Slides belong to the post, so any other platform set to design slides uses them too.')
            + (gone.length ? ' ' + names(gone) + ' already went out with the slides as they were; what’s live there won’t change.' : '');
          if (!deck.slides.length) list = h('p', { class: 'field-hint', text: 'No slides yet.' });
          else if (post.id) {
            var toLib = h('button', { class: 'btn-small', type: 'button', 'data-at': 'library', text: 'Save images to library' });
            toLib.addEventListener('click', function () {
              if (deck.dirty) { setStatus(message, 'Save this post first, so the library gets the images as they are now.', 'error'); return; }
              var done = busy(toLib, 'Saving images…');
              api('POST', '/api/portal/social/posts/' + post.id + '/save-images').then(function (r) { touched = true; setStatus(message, savedText(r), 'success'); }, function (e) { setStatus(message, e.message, 'error'); }).then(done);
            });
          }
          if (!locked) {
            var add = h('button', { class: 'btn-small', type: 'button', 'data-at': 'add', text: 'Add a slide', disabled: deck.slides.length >= 10 || null });
            add.addEventListener('click', function () {
              var last = deck.slides[deck.slides.length - 1];
              var fresh = { design: { layout: 'headline', theme: last ? last.design.theme : 'navy', kicker: last ? last.design.kicker || '' : '', headline: '', footer: 'accessrank.ai' }, altText: '', renders: {}, saved: null, src: {} };
              deck.slides.push(fresh); deck.editing = fresh; deckChanged(); renderStrip(); firstField().focus();
            });
            foot.appendChild(add);
            if (deck.slides.length >= 10) foot.appendChild(h('span', { class: 'field-hint', text: 'A post can have up to 10 slides.' }));
          }
          if (toLib) foot.appendChild(toLib);
        }
        strip.appendChild(list); if (foot.firstChild) strip.appendChild(foot); strip.appendChild(h('p', { class: 'field-hint', text: hint }));
      }
      pane.renderStrip = renderStrip;
      pane.blank = function () { clear(strip); };
      /** New pictures arrived: swap them in without rebuilding the fields someone is typing in. */
      pane.paint = function () {
        if (mode.value !== 'designs' && mode.value !== 'first') return;
        Array.prototype.forEach.call(strip.querySelectorAll('.pe-slide'), function (li, i) {
          var s = deck.slides[i]; var url = s && slideUrl(s, p.format); if (!url) return;
          Array.prototype.forEach.call(li.querySelectorAll('.pe-slide-pic img, .pe-slide-big'), function (x) { if (x.getAttribute('src') !== url) x.src = url; });
        });
      };

      var save = h('button', { class: 'btn-small btn-small--brand', type: 'button', text: 'Save ' + p.label });
      save.addEventListener('click', function () {
        var fields = { enabled: on.checked, body: body.value, firstComment: comment.value, link: link.value, mediaMode: mode.value, mediaIds: ids };
        var slides = deck.dirty;
        var done = busy(save, slides ? 'Rendering slides…' : 'Saving…');
        if (slides) setStatus(message, 'Saving the slides and rendering every size…', 'busy');
        // A new post from a file is created here, so opening the pop-up to look never leaves an empty post behind.
        var ready = post.id ? Promise.resolve() : api('POST', '/api/portal/social/posts', { title: titleInput.value, mediaId: file.id }).then(function (d) { post = d.post; touched = true; titleInput.closest('.field').hidden = true; });
        ready.then(function () {
          if (!deck.dirty) return null;
          return api('PUT', '/api/portal/social/posts/' + post.id + '/slides', { slides: deck.slides.map(function (s) { return { id: s.id, design: s.design, altText: s.altText }; }) })
            .then(function (d) { post = d.post; touched = true; loadDeck(); });
        }).then(function () { return api('PUT', '/api/portal/social/posts/' + post.id + '/variants/' + key, fields); }).then(function (d) {
          post = d.post; touched = true; armed = false; close.textContent = 'Close';
          done(); rebuild(key); renderHead();
          setStatus(message, p.label + (slides ? ' and the slides saved.' : ' saved.'), 'success');
          Object.keys(panes).forEach(function (k) { panes[k].refresh(); });
          panes[key].focus();
        }, function (e) { done(); if (post.id) renderHead(); setStatus(message, e.message, 'error'); });
      });

      var state = h('p', { class: 'social-vstatus' }, [
        h('strong', { text: (v.status === 'posted' ? '✓ ' : '') + VSTATUS[v.status] }),
        v.postedAt ? ' · ' + shortDay(v.postedAt) : v.scheduledAt ? ' · ' + when(v.scheduledAt) : '',
        v.externalUrl ? ' · ' : '', v.externalUrl ? h('a', { href: v.externalUrl, target: '_blank', rel: 'noopener', text: 'View the post' }) : null,
        locked ? ' · It has gone out, so it can’t be edited here.' : '',
        v.error ? h('span', { class: 'social-verror', text: ' · ' + v.error }) : null,
      ]);

      var mark = null;
      if (post.id && !locked && v.enabled && v.body) {
        var today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        var md = h('input', { id: fid + '-md', type: 'date', max: today, value: today });
        var mu = h('input', { id: fid + '-mu', type: 'url', placeholder: 'https://…' });
        var mb = h('button', { class: 'btn-small', type: 'button', text: 'Record as posted' });
        mb.addEventListener('click', function () {
          if (pane.dirty || deck.dirty) { setStatus(message, 'Save this version first, so the record matches what went out.', 'error'); return; }
          var done = busy(mb, 'Saving…');
          api('POST', '/api/portal/social/posts/' + post.id + '/variants/' + key + '/mark-posted', { url: mu.value, date: md.value }).then(function (d) {
            post = d.post; touched = true; done(); rebuild(key); renderHead();
            setStatus(message, p.label + ' marked as posted.', 'success');
            panes[key].focus();
          }, function (e) { done(); setStatus(message, e.message, 'error'); });
        });
        mark = h('details', { class: 'pe-mark' }, [h('summary', { text: 'Already posted by hand? Mark as posted' }),
          h('div', { class: 'social-grid' }, [h('div', { class: 'field' }, [h('label', { for: fid + '-md', text: 'Day it went out' }), md]), h('div', { class: 'field' }, [h('label', { for: fid + '-mu', text: 'Link to the post (optional)' }), mu])]),
          h('p', { class: 'field-hint', text: 'This version can’t be edited afterwards.' }), mb]);
      }

      var form = h('div', {}, [
        state,
        p.note ? h('p', { class: 'field-hint', text: p.note }) : null,
        h('div', { class: 'field field--check' }, [on, h('label', { for: fid + '-on', text: 'Include this platform' })]),
        h('div', { class: 'field' }, [h('label', { for: fid + '-body' }, [bodyLabel(key) + ' ', counter]), body]),
        story ? null : h('div', { class: 'social-grid' }, [
          h('div', { class: 'field' }, [h('label', { for: fid + '-link', text: key === 'instagram' ? 'Link (for the bio)' : 'Link' }), link]),
          h('div', { class: 'field' }, [h('label', { for: fid + '-comment', text: 'Copy below the post (first comment)' }), comment]),
        ]),
        h('div', { class: 'field' }, [h('label', { for: fid + '-mode', text: 'Images or video' }), mode]), strip,
        !locked && ['approved', 'scheduled'].indexOf(post.status) >= 0 ? h('p', { class: 'field-hint pe-warn', text: 'This post is ' + post.status + '. Saving a change clears its approvals and takes it off the schedule.' }) : null,
        locked ? null : h('div', { class: 'row-actions pe-save' }, [save]),
      ]);
      if (locked) Array.prototype.forEach.call(form.querySelectorAll('input, textarea, select'), function (x) { x.disabled = true; });
      function edited() { pane.dirty = true; armed = false; close.textContent = 'Close'; pane.tab.classList.add('is-dirty'); Object.keys(panes).forEach(function (k) { panes[k].refresh(); }); }
      form.addEventListener('input', edited); form.addEventListener('change', edited);
      if (mark) form.appendChild(mark);
      mode.addEventListener('change', renderStrip);
      // Rows and slide fields record their own changes; they aren't edits to this platform's text.
      ['input', 'change'].forEach(function (t) { strip.addEventListener(t, function (e) { e.stopPropagation(); }); });
      // Filling in the "posted" details isn't an edit to the post.
      if (mark) ['input', 'change'].forEach(function (t) { mark.addEventListener(t, function (e) { e.stopPropagation(); }); });
      pane.focus = function () { pane.tab.focus(); };
      // Press the copy in the preview to go to its field. The fields are in the tab order already, so this is a shortcut for the mouse.
      if (!locked) {
        preview.node.classList.add('is-editable');
        preview.node.addEventListener('click', function (e) {
          if (e.target.closest('button, a')) return;
          var to = e.target.closest('.ig-comment, .feed-comment') ? comment : e.target.closest('.ig-caption, .feed-text') ? body : null;
          if (to) { to.focus({ preventScroll: true }); to.scrollIntoView({ block: 'center' }); }
        });
      }
      pane.node = h('div', { class: 'pe-cols', role: 'group', 'aria-label': p.label }, [form, preview.node]);
      pane.tab = h('button', { class: 'btn-small', type: 'button', 'aria-pressed': 'false' }, [(v.status === 'posted' ? '✓ ' : '') + tabName(key), v.status === 'posted' ? h('span', { class: 'visually-hidden', text: ' (posted)' }) : null]);
      pane.tab.addEventListener('click', function () { show(key); });
      return pane;
    }

    var tabs; var box;
    function show(key) {
      Object.keys(panes).forEach(function (k) {
        var isOn = k === key; panes[k].node.hidden = !isOn;
        panes[k].tab.classList.toggle('is-current', isOn); panes[k].tab.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        var video = panes[k].node.querySelector('video'); if (!isOn && video) video.pause();
        // Slides are shared, so a platform catches up with changes made on another when it's opened.
        if (isOn) { panes[k].renderStrip(); panes[k].refresh(); } else panes[k].blank();
      });
    }
    /** Rebuild one platform after a save; text being written for the others is left alone. */
    function rebuild(key) {
      var old = panes[key]; var fresh = buildPane(key);
      tabs.replaceChild(fresh.tab, old.tab); box.replaceChild(fresh.node, old.node);
      panes[key] = fresh; fresh.refresh(); show(key);
    }

    function render(start) {
      clear(content); panes = {}; loadDeck(); extra = []; renderHead(); setStatus(message, '');
      armed = false; close.textContent = 'Close';
      tabs = h('div', { class: 'social-format-tabs', role: 'group', 'aria-label': 'Platform' }); box = h('div');
      if (!post.id) {
        titleInput = h('input', { id: 'pe-name', type: 'text', maxlength: '200', value: file.name.replace(/\.[^.]+$/, '') });
        content.appendChild(h('div', { class: 'field' }, [h('label', { for: 'pe-name', text: 'Working title' }), titleInput]));
      }
      content.appendChild(tabs); content.appendChild(box);
      Object.keys(cfg.builder.platforms).forEach(function (key) { panes[key] = buildPane(key); tabs.appendChild(panes[key].tab); box.appendChild(panes[key].node); });
      Object.keys(panes).forEach(function (k) { panes[k].refresh(); });
      show(panes[start] ? start : 'linkedin');
    }

    /** What a post started from a file looks like before it's saved; matches createPost on the server. */
    function blankPost(m) {
      return { id: null, title: '', date: null, status: 'draft', slides: [], media: [], posted: { done: 0, total: 0, on: null },
        variants: Object.keys(cfg.builder.platforms).map(function (key) {
          var auto = cfg.builder.platforms[key].auto;
          return { platform: key, enabled: auto, body: '', firstComment: '', link: '', mediaMode: auto ? 'uploads' : 'none', mediaIds: auto ? [m.id] : [], status: 'draft' };
        }) };
    }

    return function open(target, platform, button) {
      var done = busy(button);
      (target.id ? api('GET', '/api/portal/social/posts/' + target.id).then(function (d) { return d.post; }) : Promise.resolve(blankPost(target.file))).then(function (p) {
        post = p; file = target.file || null; touched = false;
        render(platform);
        done(); opener = button;
        if (!dialog.open) dialog.showModal();
      }).catch(function (e) { done(); setStatus(status, e.message, 'error'); });
    };
  }

  /* ========================================================== one post === */

  function initPost(root) {
    var status = root.querySelector('[data-portal-status]');
    var id = new URLSearchParams(location.search).get('id');
    var state = { post: null, slides: [], library: [] };
    var title = root.querySelector('[data-post-title]');
    var details = root.querySelector('[data-details]');
    var slidesBox = root.querySelector('[data-slides]');
    var variantsBox = root.querySelector('[data-variants]');
    var dirtySlides = false;

    function fail(e) { setStatus(status, e.message, 'error'); throw e; }

    function render() {
      var p = state.post;
      root.querySelector('[data-post]').hidden = false;
      root.querySelector('[data-post-kicker]').textContent = p.bucketLabel + ' · ' + planDate(p.date);
      title.textContent = p.title || 'Untitled post';
      document.title = (p.title || 'Post') + ' — Accessrank team';
      root.querySelector('[data-post-meta]').textContent = STATUS_LABELS[p.status] + ' · version ' + p.version + (p.updatedBy ? ' · last edited by ' + p.updatedBy : '');
      renderApproval(); renderDetails(); renderSlides(); renderPostMedia(); renderVariants(); renderLog();
    }

    function renderApproval() {
      var p = state.post; var a = p.approval;
      var me = (cfg.me.email || '').toLowerCase();
      var mine = a.approvedBy.some(function (x) { return x.email === me; });
      var no = p.status === 'denied' && (p.log || []).filter(function (l) { return l.action === 'Denied'; }).sort(function (x, y) { return x.at < y.at ? 1 : -1; })[0];
      root.querySelector('[data-deny-form]').hidden = true;
      root.querySelector('[data-approve-state]').textContent = p.status === 'denied'
        ? 'Denied' + (no ? ' by ' + no.actor + (/^Version \d+$/.test(no.detail) ? '.' : ': ' + no.detail) : '.') + ' Edit it or send it for review again to reopen it.'
        : a.complete
        ? (p.status === 'scheduled' ? 'Approved and scheduled. ' : p.status === 'published' ? 'Published. ' : 'Approved. Ready to schedule. ')
          + (a.overriddenBy ? 'Approved alone by ' + a.overriddenBy + ' (override). ' : '') + 'Version ' + p.version + '.'
        : 'Version ' + p.version + ' needs approval from ' + a.needed.join(', ') + '.';
      var ul = root.querySelector('[data-approvers]'); clear(ul);
      a.approvedBy.forEach(function (x) { ul.appendChild(h('li', { text: '✓ ' + (x.name || x.email) + (x.override ? ' (override)' : '') + ', ' + when(x.at) })); });
      var canOverride = Boolean(cfg.me.canOverride);
      root.querySelector('[data-override-hint]').hidden = !canOverride;
      var show = {
        review: ['idea', 'draft', 'held', 'denied'].indexOf(p.status) >= 0,
        deny: ['draft', 'review', 'approved', 'scheduled'].indexOf(p.status) >= 0 && !p.posted.done,
        approve: ['draft', 'review'].indexOf(p.status) >= 0 && !mine,
        override: canOverride && !a.complete && ['draft', 'review'].indexOf(p.status) >= 0,
        withdraw: mine && ['review', 'approved'].indexOf(p.status) >= 0,
        schedule: p.status === 'approved',
        postnow: a.complete && ['approved', 'scheduled'].indexOf(p.status) >= 0 && p.variants.some(function (v) { return v.enabled && v.body && ['posted', 'posting'].indexOf(v.status) < 0; }),
        unschedule: p.status === 'scheduled',
        hold: ['draft', 'review', 'approved', 'scheduled'].indexOf(p.status) >= 0,
        release: p.status === 'held',
      };
      Object.keys(show).forEach(function (k) { root.querySelector('[data-act="' + k + '"]').hidden = !show[k]; });
    }

    function renderDetails() {
      var p = state.post;
      details.title.value = p.title; details.date.value = p.date || ''; details.angle.value = p.angle;
      details.sources.value = (p.sources || []).join('\n'); details.altText.value = p.altText; details.notes.value = p.notes;
      fillSelect(details.bucket, bucketEntries(), p.bucket);
      fillSelect(details.cta, Object.keys(cfg.builder.ctas).map(function (k) { return [k, cfg.builder.ctas[k]]; }), p.cta);
    }

    /* ---- designs ---- */

    function slideFromServer(s) { return { id: s.id, design: s.design, altText: s.altText, renders: s.renders, preview: {}, format: 'square' }; }

    function renderSlides() {
      clear(slidesBox);
      root.querySelector('[data-slide-count]').textContent = '(' + state.slides.length + ')';
      if (!state.slides.length) slidesBox.appendChild(h('p', { class: 'portal-empty', text: 'No designs yet. Add a slide to build one.' }));
      state.slides.forEach(function (slide, index) { slidesBox.appendChild(slideCard(slide, index)); });
    }

    var previewTimer = null;
    function slideCard(slide, index) {
      var d = slide.design;
      var layoutSel = h('select', { 'aria-label': 'Layout for slide ' + (index + 1) });
      fillSelect(layoutSel, Object.keys(cfg.builder.layouts).map(function (k) { return [k, cfg.builder.layouts[k].label]; }), d.layout);
      var themeSel = h('select', { 'aria-label': 'Colors for slide ' + (index + 1) });
      fillSelect(themeSel, cfg.builder.themes.map(function (t) { return [t, t.charAt(0).toUpperCase() + t.slice(1)]; }), d.theme);
      // An ad with its own backgrounds would lose them in another layout.
      if (d.layout === 'ad' && d.ad) layoutSel.disabled = themeSel.disabled = true;
      var fields = h('div', { class: 'social-slide-fields' });
      var img = h('img', { class: 'social-preview', alt: 'Preview of slide ' + (index + 1) });
      var formatTabs = h('div', { class: 'social-format-tabs', role: 'group', 'aria-label': 'Preview size' });
      var downloads = h('p', { class: 'social-downloads' });

      function refreshPreview() {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(function () {
          img.classList.add('is-loading');
          api('POST', '/api/portal/social/preview', { design: slide.design, format: slide.format }).then(function (r) {
            img.src = r.src; img.classList.remove('is-loading');
          }, function (e) { img.classList.remove('is-loading'); setStatus(status, e.message, 'error'); });
        }, 450);
      }

      function buildFields() {
        clear(fields);
        if (slide.design.layout === 'ad') fields.appendChild(h('p', { class: 'field-hint', text: AD_HINT }));
        designFields(slide.design).forEach(function (f) {
          var fid = 'slide' + index + '-' + f;
          var input;
          if (f === 'imageId') {
            input = h('select', { id: fid });
            input.appendChild(option('', 'No photo', !slide.design.imageId));
            state.library.filter(function (m) { return mediaKind(m) === 'photo'; }).forEach(function (m) { input.appendChild(option(m.id, m.name, m.id === slide.design.imageId)); });
          } else if (LONG_FIELDS[f]) {
            input = h('textarea', { id: fid, rows: f === 'facts' ? '3' : '2', value: slide.design[f] || '' });
          } else {
            input = h('input', { id: fid, type: 'text', value: slide.design[f] === undefined ? (f === 'footer' ? 'accessrank.ai' : '') : slide.design[f] });
          }
          input.addEventListener('input', function () { slide.design[f] = input.value; dirtySlides = true; refreshPreview(); });
          input.addEventListener('change', function () { slide.design[f] = input.value; dirtySlides = true; refreshPreview(); });
          fields.appendChild(h('div', { class: 'field' }, [h('label', { for: fid, text: fieldLabel(slide.design, f) }), input]));
        });
        var altId = 'slide' + index + '-alt';
        var alt = h('textarea', { id: altId, rows: '2', value: slide.altText || '' });
        alt.addEventListener('input', function () { slide.altText = alt.value; dirtySlides = true; });
        fields.appendChild(h('div', { class: 'field' }, [h('label', { for: altId, text: 'Alt text for this slide' }), alt]));
      }

      Object.keys(cfg.builder.formats).forEach(function (fmt) {
        var b = h('button', { class: 'btn-small' + (fmt === slide.format ? ' is-current' : ''), type: 'button', 'aria-pressed': fmt === slide.format ? 'true' : 'false', text: fmt.charAt(0).toUpperCase() + fmt.slice(1), title: cfg.builder.formats[fmt].label + ' · ' + cfg.builder.formats[fmt].use });
        b.addEventListener('click', function () {
          slide.format = fmt;
          Array.prototype.forEach.call(formatTabs.children, function (x) { x.classList.toggle('is-current', x === b); x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
          refreshPreview();
        });
        formatTabs.appendChild(b);
      });

      if (slide.id && slide.renders && Object.keys(slide.renders).length) {
        downloads.appendChild(document.createTextNode('Saved sizes: '));
        Object.keys(slide.renders).forEach(function (fmt, i) {
          if (i) downloads.appendChild(document.createTextNode(' · '));
          downloads.appendChild(h('a', { href: '/api/portal/social/renders/' + slide.id + '/' + fmt + '.png?download=1', text: fmt }));
        });
      }

      layoutSel.addEventListener('change', function () { slide.design.layout = layoutSel.value; dirtySlides = true; buildFields(); refreshPreview(); });
      themeSel.addEventListener('change', function () { slide.design.theme = themeSel.value; dirtySlides = true; refreshPreview(); });

      var up = h('button', { class: 'btn-small', type: 'button', text: 'Move up', disabled: index === 0 });
      var down = h('button', { class: 'btn-small', type: 'button', text: 'Move down', disabled: index === state.slides.length - 1 });
      var dup = h('button', { class: 'btn-small', type: 'button', text: 'Duplicate' });
      var del = h('button', { class: 'btn-small btn-small--danger', type: 'button', text: 'Remove' });
      up.addEventListener('click', function () { move(index, -1); });
      down.addEventListener('click', function () { move(index, 1); });
      dup.addEventListener('click', function () { state.slides.splice(index + 1, 0, { design: JSON.parse(JSON.stringify(slide.design)), altText: slide.altText, format: slide.format }); dirtySlides = true; renderSlides(); });
      del.addEventListener('click', function () { state.slides.splice(index, 1); dirtySlides = true; renderSlides(); });

      buildFields();
      refreshPreviewNow();
      function refreshPreviewNow() {
        if (slide.id && slide.renders && slide.renders[slide.format] && !dirtySlides) {
          img.src = '/api/portal/social/renders/' + slide.id + '/' + slide.format + '.png?v=' + encodeURIComponent(slide.renders[slide.format].at);
        } else refreshPreview();
      }

      return h('article', { class: 'social-slide', 'aria-label': 'Slide ' + (index + 1) }, [
        h('div', { class: 'social-slide-edit' }, [
          h('div', { class: 'social-slide-head' }, [h('h3', { text: 'Slide ' + (index + 1) }), h('div', { class: 'row-actions' }, [up, down, dup, del])]),
          h('div', { class: 'social-grid' }, [
            h('div', { class: 'field' }, [h('label', { text: 'Layout' }), layoutSel]),
            h('div', { class: 'field' }, [h('label', { text: 'Colors' }), themeSel]),
          ]),
          fields,
        ]),
        h('div', { class: 'social-slide-preview' }, [formatTabs, img, downloads]),
      ]);
    }

    function move(index, delta) {
      var s = state.slides.splice(index, 1)[0];
      state.slides.splice(index + delta, 0, s); dirtySlides = true; renderSlides();
    }

    root.querySelector('[data-slide-add]').addEventListener('click', function () {
      var last = state.slides[state.slides.length - 1];
      state.slides.push({ design: { layout: 'headline', theme: last ? last.design.theme : 'navy', kicker: last ? last.design.kicker : '', headline: '', footer: 'accessrank.ai' }, altText: '', format: 'square' });
      dirtySlides = true; renderSlides();
    });
    var copy = root.querySelector('[data-post-copy]');
    copy.addEventListener('click', function () {
      if (dirtySlides) { setStatus(status, 'Save the designs first, so the new ad gets them as they are now.', 'error'); return; }
      var done = busy(copy, 'Making a copy…');
      api('POST', '/api/portal/social/posts/' + id + '/copy').then(function (r) { window.location.assign('/portal/social-post?id=' + encodeURIComponent(r.post.id)); }, fail).catch(function () {}).then(done);
    });
    var toLibrary = root.querySelector('[data-slides-library]');
    toLibrary.addEventListener('click', function () {
      if (dirtySlides) { setStatus(status, 'Save the designs first, so the library gets the images as they are now.', 'error'); return; }
      var done = busy(toLibrary, 'Saving images…');
      api('POST', '/api/portal/social/posts/' + id + '/save-images').then(function (r) { setStatus(status, savedText(r), 'success'); }, fail).catch(function () {}).then(done);
    });
    var saveSlides = root.querySelector('[data-slides-save]');
    saveSlides.addEventListener('click', function () {
      var done = busy(saveSlides, 'Rendering…');
      setStatus(status, 'Saving and rendering every size…', 'busy');
      api('PUT', '/api/portal/social/posts/' + id + '/slides', { slides: state.slides.map(function (s) { return { id: s.id, design: s.design, altText: s.altText }; }) })
        .then(function (d) { dirtySlides = false; take(d.post); setStatus(status, 'Designs saved at every size.', 'success'); }, fail).catch(function () {}).then(done);
    });

    /* ---- media for this post ---- */

    function renderPostMedia() {
      var ul = root.querySelector('[data-post-media]'); clear(ul);
      var mine = state.post.media;
      if (!mine.length) ul.appendChild(h('li', { class: 'portal-empty', text: 'None yet.' }));
      mine.forEach(function (m) { ul.appendChild(mediaRow(m, null, status, reload)); });
    }
    root.querySelector('[data-post-media-input]').addEventListener('change', function (e) {
      uploadFiles(e.target.files, '&postId=' + encodeURIComponent(id), status, function () { e.target.value = ''; reload(); });
    });

    /* ---- platform versions ---- */

    var previews = [];
    var topBox = root.querySelector('[data-ig-top]');
    var topShown = 'linkedin';
    function updatePreviews() { previews.forEach(function (p) { p.update(); }); }
    // Editing a design marks the previews out of date until the designs are saved.
    ['input', 'change', 'click'].forEach(function (type) { slidesBox.addEventListener(type, updatePreviews); });

    function renderVariants() {
      clear(variantsBox);
      previews = [];
      var reads = {}; var all = {};
      var anyWritten = state.post.variants.some(function (x) { return x.enabled && x.body; });
      var approved = state.post.approval.complete;
      state.post.variants.forEach(function (v) {
        var key = v.platform;
        var p = cfg.builder.platforms[key];
        var conn = (cfg.connections || {})[key] || {};
        var fid = 'v-' + key;
        var enabled = h('input', { type: 'checkbox', id: fid + '-on' }); enabled.checked = v.enabled;
        var body = h('textarea', { id: fid + '-body', rows: key === 'x' || key === 'instagram_story' ? '3' : '8', value: v.body });
        var counter = h('span', { class: 'social-counter', 'aria-live': 'polite' });
        function count() {
          var n = body.value.length + (key === 'x' && link.value && body.value.indexOf(link.value.replace(/^https?:\/\//, '')) < 0 ? link.value.length + 2 : 0);
          counter.textContent = n.toLocaleString('en-US') + ' / ' + p.limit.toLocaleString('en-US');
          counter.classList.toggle('is-over', n > p.limit);
        }
        var comment = h('textarea', { id: fid + '-comment', rows: '2', value: v.firstComment });
        var link = h('input', { id: fid + '-link', type: 'url', value: v.link, placeholder: 'https://accessrank.ai/…' });
        var mode = h('select', { id: fid + '-mode' }); fillSelect(mode, MEDIA_MODES, v.mediaMode);
        var picks = h('div', { class: 'social-picks' });
        var pool = state.library.concat(state.post.media.filter(function (m) { return !state.library.some(function (x) { return x.id === m.id; }); }));
        function pickedIds() { return Array.prototype.map.call(picks.querySelectorAll('input:checked'), function (x) { return x.value; }); }
        function renderPicks() {
          clear(picks);
          picks.hidden = mode.value !== 'uploads';
          if (!pool.length) picks.appendChild(h('p', { class: 'field-hint', text: 'Upload a file first.' }));
          // This post's own files (and any already ticked) come first, then the rest of the library.
          // Each list keeps the library's order, because saved files go out in the order shown here.
          function isOurs(m) { return m.postId === id || v.mediaIds.indexOf(m.id) >= 0; }
          var ours = pool.filter(isOurs);
          var rest = pool.filter(function (m) { return !isOurs(m); });
          [['This post’s files', ours], ['Other files in the library', rest]].forEach(function (g, i) {
            if (!g[1].length) return;
            var headId = fid + '-picks-' + i;
            var list = h('div', { class: 'social-pick-list', role: 'group', 'aria-labelledby': headId });
            g[1].forEach(function (m) {
              var cb = h('input', { type: 'checkbox', id: fid + '-m-' + m.id, value: m.id }); cb.checked = v.mediaIds.indexOf(m.id) >= 0;
              list.appendChild(h('label', { class: 'social-pick', for: fid + '-m-' + m.id }, [cb, h('span', { text: m.name })]));
            });
            picks.appendChild(h('p', { class: 'social-picks-head', id: headId, text: g[0] }));
            picks.appendChild(list);
          });
        }
        mode.addEventListener('change', renderPicks);
        var at = h('input', { id: fid + '-at', type: 'datetime-local', value: toLocalInput(v.scheduledAt) });
        body.addEventListener('input', count); link.addEventListener('input', count);
        count(); renderPicks();

        var save = h('button', { class: 'btn-small btn-small--brand', type: 'button', text: 'Save' });
        save.addEventListener('click', function () {
          var ids = pickedIds();
          var done = busy(save, 'Saving…');
          api('PUT', '/api/portal/social/posts/' + id + '/variants/' + key, {
            enabled: enabled.checked, body: body.value, firstComment: comment.value, link: link.value, mediaMode: mode.value, mediaIds: ids, scheduledAt: fromLocalInput(at.value),
          }).then(function (d) { take(d.post); setStatus(status, p.label + ' saved.', 'success'); }, fail).catch(function () {}).then(done);
        });
        var copy = h('button', { class: 'btn-small', type: 'button', text: 'Copy text' });
        copy.addEventListener('click', function () {
          var text = body.value + (link.value && key !== 'instagram' && body.value.indexOf(link.value.replace(/^https?:\/\//, '')) < 0 ? '\n\n' + link.value : '');
          navigator.clipboard.writeText(text).then(function () { setStatus(status, p.label + ' text copied.', 'success'); }, function () { setStatus(status, 'Your browser blocked copying. Select the text and copy it.', 'error'); });
        });
        var actions = [save, copy];
        if (key !== 'instagram_story') {
          var fill = h('button', { class: 'btn-small', type: 'button', text: 'Fill first comment from sources' });
          fill.addEventListener('click', function () {
            var lines = (state.post.sources && state.post.sources.length) ? state.post.sources : (cfg.savedSources || []);
            if (!lines.length) { setStatus(status, 'Add sources to the post’s details first.', 'error'); return; }
            comment.value = sourcesComment(lines);
            updatePreviews();
            setStatus(status, p.label + ': first comment filled from the sources. Save to keep it.', 'success');
            comment.focus();
          });
          actions.splice(2, 0, fill);
        }
        if (p.auto && approved && ['draft', 'queued', 'failed', 'manual'].indexOf(v.status) >= 0 && v.body) {
          var now = h('button', { class: 'btn-small', type: 'button', text: conn.connected ? 'Post now' : 'Post now (not connected)' , disabled: !conn.connected });
          var armed = false;
          now.addEventListener('click', function () {
            if (!armed) { armed = true; now.textContent = 'Confirm: post to ' + p.label; setTimeout(function () { armed = false; now.textContent = 'Post now'; }, 5000); return; }
            var done = busy(now, 'Posting…');
            api('POST', '/api/portal/social/posts/' + id + '/variants/' + key + '/post-now').then(function (d) {
              take(d.post);
              setStatus(status, d.result.posted ? p.label + ': posted.' : d.result.manual ? p.label + ' isn’t connected; it’s waiting to be posted by hand.' : p.label + ': ' + d.result.error, d.result.failed ? 'error' : 'success');
            }, fail).catch(function () {}).then(done);
          });
          actions.push(now);
        }
        if (['manual', 'failed', 'queued', 'draft'].indexOf(v.status) >= 0 && v.body) {
          var mark = h('button', { class: 'btn-small', type: 'button', text: 'I posted this by hand' });
          mark.addEventListener('click', function () {
            var url = window.prompt('Paste the address of the post (optional):', '');
            if (url === null) return;
            api('POST', '/api/portal/social/posts/' + id + '/variants/' + key + '/mark-posted', { url: url }).then(function (d) { take(d.post); setStatus(status, p.label + ' marked as posted.', 'success'); }, fail).catch(function () {});
          });
          actions.push(mark);
        }

        var images = h('p', { class: 'social-downloads' });
        var fmt = p.format;
        var slides = state.post.slides.filter(function (s) { return s.renders && s.renders[fmt]; });
        if (v.mediaMode === 'designs' || v.mediaMode === 'first') {
          var chosen = v.mediaMode === 'first' ? slides.slice(0, 1) : slides;
          if (chosen.length) {
            images.appendChild(document.createTextNode('Images (' + cfg.builder.formats[fmt].label + '): '));
            chosen.forEach(function (s, i) {
              if (i) images.appendChild(document.createTextNode(' · '));
              images.appendChild(h('a', { href: '/api/portal/social/renders/' + s.id + '/' + fmt + '.png?download=1', text: 'slide ' + (s.slide + 1) }));
            });
          }
        }

        var statusLine = h('p', { class: 'social-vstatus social-vstatus--' + v.status }, [
          h('strong', { text: VSTATUS[v.status] }),
          v.scheduledAt && v.status !== 'posted' ? ' · ' + when(v.scheduledAt) : '',
          v.postedAt ? ' · ' + when(v.postedAt) : '',
          v.externalUrl ? ' · ' : '', v.externalUrl ? h('a', { href: v.externalUrl, target: '_blank', rel: 'noopener', text: 'View the post' }) : null,
          v.error ? h('span', { class: 'social-verror', text: ' · ' + v.error }) : null,
          !p.auto ? ' · posted by hand' : !conn.connected ? ' · not connected yet, so it will wait to be posted by hand' : '',
        ]);

        var form = [
          statusLine,
          p.note ? h('p', { class: 'field-hint', text: p.note }) : null,
          h('div', { class: 'field field--check' }, [enabled, h('label', { for: fid + '-on', text: 'Include this platform' })]),
          h('div', { class: 'field' }, [h('label', { for: fid + '-body' }, [bodyLabel(key) + ' ', counter]), body]),
          key === 'instagram_story' ? null : h('div', { class: 'social-grid' }, [
            h('div', { class: 'field' }, [h('label', { for: fid + '-link', text: key === 'instagram' ? 'Link (for the bio; Instagram captions can’t link)' : 'Link' }), link]),
            h('div', { class: 'field' }, [h('label', { for: fid + '-comment', text: 'Copy below the post (first comment)' }), comment]),
          ]),
          p.auto ? h('div', { class: 'social-grid' }, [
            h('div', { class: 'field' }, [h('label', { for: fid + '-mode', text: 'Images or video' }), mode]),
            h('div', { class: 'field' }, [h('label', { for: fid + '-at', text: 'Goes out (Pacific time)' }), at, h('p', { class: 'field-hint', text: 'Leave empty to use the post’s date at ' + clock(p.time) + ' Pacific.' })]),
          ]) : h('div', { class: 'field' }, [h('label', { for: fid + '-at', text: 'Reminder time (Pacific)' }), at]),
          picks,
          images,
          h('div', { class: 'row-actions' }, actions),
        ];
        var story = key === 'instagram_story';
        var person = !p.auto;
        var read = function () {
          return {
            body: body.value, link: link.value.trim(), comment: comment.value, date: igDate(state.post.date), included: enabled.checked,
            media: previewMedia(state.post.slides, person && !v.body && !v.enabled ? 'none' : mode.value, pickedIds(), fmt, pool, p.maxImages || 9),
            page: person && all.linkedin ? all.linkedin() : null,
            pdf: !dirtySlides && mode.value === v.mediaMode && (mode.value !== 'uploads' || pickedIds().slice().sort().join() === v.mediaIds.slice().sort().join()) ? '/api/portal/social/posts/' + id + '/variants/' + key + '/carousel.pdf' : null,
            unsaved: dirtySlides && (mode.value === 'designs' || mode.value === 'first'),
          };
        };
        all[key] = read;
        // The switcher at the top of the page shows what's going out, or everything if nothing is written yet.
        if (v.enabled && (v.body || v.status !== 'draft' || !anyWritten)) reads[key] = read;
        var preview = channelPreview(key, read);
        previews.push(preview);
        var left = h('div', { class: 'social-variant-form' }, form);
        left.addEventListener('input', updatePreviews); left.addEventListener('change', updatePreviews);
        preview.update();
        form = [h('div', { class: 'social-variant-cols' }, [left, preview.node])];
        variantsBox.appendChild(h('details', { class: 'social-variant', open: v.body ? true : null }, [
          h('summary', {}, [h('span', { class: 'social-variant-name', text: p.label }), h('span', { class: 'social-pill social-pill--' + v.status, text: VSTATUS[v.status] })]),
        ].concat(form)));
      });
      // The same previews again at the top of the page, next to the approval buttons.
      var top = channelSwitcher(Object.keys(reads).length ? reads : all, topShown, function (key) { topShown = key; });
      previews.push(top);
      clear(topBox); topBox.appendChild(top.node);
    }

    function renderLog() {
      var ul = root.querySelector('[data-log]'); clear(ul);
      state.post.log.forEach(function (l) { ul.appendChild(h('li', {}, [h('span', { class: 'file-meta', text: when(l.at) + ' · ' + (l.actor || '') }), ' ', h('strong', { text: l.action }), l.detail ? ' · ' + l.detail : ''])); });
    }

    function take(post) {
      state.post = post;
      if (!dirtySlides) state.slides = post.slides.map(slideFromServer);
      render();
    }

    function reload() {
      return Promise.all([api('GET', '/api/portal/social/posts/' + id), api('GET', '/api/portal/social/media')]).then(function (r) {
        state.library = r[1].media.filter(function (m) { return !m.postId || m.postId === id; });
        take(r[0].post);
      }).catch(function (e) {
        if (e.code === 'not_found') { root.querySelector('[data-post-missing]').hidden = false; root.querySelector('[data-post]').hidden = true; return; }
        setStatus(status, e.message, 'error');
      });
    }

    root.querySelector('[data-sources-add]').addEventListener('click', function () {
      var have = details.sources.value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
      var saved = cfg.savedSources || [];
      if (!saved.length) { setStatus(status, 'No standard sources are saved yet.', 'error'); return; }
      var added = saved.filter(function (l) { return have.indexOf(l) < 0; });
      details.sources.value = have.concat(added).join('\n');
      setStatus(status, added.length ? 'Added ' + added.length + ' saved source' + (added.length === 1 ? '' : 's') + '. Save details to keep them.' : 'The saved sources are already here.', 'success');
    });
    root.querySelector('[data-sources-save]').addEventListener('click', function (e) {
      var lines = details.sources.value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
      if (!lines.length) { setStatus(status, 'Write at least one source first.', 'error'); return; }
      var done = busy(e.currentTarget, 'Saving…');
      api('PUT', '/api/portal/social/saved-sources', { sources: lines }).then(function (d) {
        cfg.savedSources = d.sources;
        setStatus(status, 'Saved as the standard sources. "Add saved sources" adds them to any post.', 'success');
      }, fail).catch(function () {}).then(done);
    });

    details.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = details.querySelector('button[type="submit"]'); var done = busy(btn, 'Saving…');
      api('PUT', '/api/portal/social/posts/' + id, {
        title: details.title.value, date: details.date.value, bucket: details.bucket.value, cta: details.cta.value, angle: details.angle.value,
        sources: details.sources.value, altText: details.altText.value, notes: details.notes.value,
      }).then(function (d) { take(d.post); setStatus(status, 'Details saved.', 'success'); }, fail).catch(function () {}).then(done);
    });

    var actions = {
      review: function () { return api('POST', '/api/portal/social/posts/' + id + '/review'); },
      approve: function () { return api('POST', '/api/portal/social/posts/' + id + '/approve', { version: state.post.version }); },
      override: function () { return api('POST', '/api/portal/social/posts/' + id + '/approve', { version: state.post.version, override: true }); },
      withdraw: function () { return api('POST', '/api/portal/social/posts/' + id + '/withdraw'); },
      schedule: function () { return api('POST', '/api/portal/social/posts/' + id + '/schedule'); },
      postnow: function () { return api('POST', '/api/portal/social/posts/' + id + '/post-now'); },
      unschedule: function () { return api('POST', '/api/portal/social/posts/' + id + '/unschedule'); },
      hold: function () { return api('POST', '/api/portal/social/posts/' + id + '/hold', { held: true }); },
      release: function () { return api('POST', '/api/portal/social/posts/' + id + '/hold', { held: false }); },
    };
    function postNowSummary(results) {
      var posted = [], hand = [], failed = [];
      results.forEach(function (r) {
        if (r.posted) posted.push(r.label);
        else if (r.manual) hand.push(r.label);
        else if (r.failed) failed.push(r.label + ' (' + r.error + ')');
      });
      var parts = [];
      if (posted.length) parts.push('Posted to ' + posted.join(', ') + '.');
      if (hand.length) parts.push('Ready to post by hand: ' + hand.join(', ') + '.');
      if (failed.length) parts.push('Failed: ' + failed.join('; ') + '.');
      return parts.join(' ');
    }
    var messages = { review: 'Sent for review.', approve: 'Approved.', override: 'Approved with override. Ready to schedule.', withdraw: 'Approval withdrawn.', schedule: 'Scheduled.', unschedule: 'Taken off the schedule.', hold: 'Held.', release: 'Released.' };
    Object.keys(actions).forEach(function (k) {
      var b = root.querySelector('[data-act="' + k + '"]');
      b.addEventListener('click', function () {
        if (dirtySlides && (k === 'approve' || k === 'override' || k === 'schedule' || k === 'postnow')) { setStatus(status, 'Save the designs first, so the approval covers what you see.', 'error'); return; }
        var confirmText = { override: 'Confirm: approve on my own', postnow: 'Confirm: post everywhere now' };
        var plainText = { override: 'Approve with override', postnow: 'Post now' };
        if (confirmText[k] && !b.hasAttribute('data-armed')) {
          // A second click confirms: these skip a review or can't be taken back.
          b.setAttribute('data-armed', ''); b.textContent = confirmText[k];
          setTimeout(function () { b.removeAttribute('data-armed'); b.textContent = plainText[k]; }, 5000);
          return;
        }
        if (confirmText[k]) { b.removeAttribute('data-armed'); b.textContent = plainText[k]; }
        var done = busy(b, k === 'postnow' ? 'Posting…' : undefined);
        actions[k]().then(function (d) {
          take(d.post);
          if (k === 'postnow') { setStatus(status, postNowSummary(d.results), d.results.some(function (r) { return r.failed; }) ? 'error' : 'success'); return; }
          setStatus(status, messages[k], 'success');
        }, fail).catch(function () {}).then(done);
      });
    });
    // Deny asks for a reason first, so the writer knows what to change.
    var denyBtn = root.querySelector('[data-act="deny"]');
    var denyForm = root.querySelector('[data-deny-form]');
    var denyReason = root.querySelector('[data-deny-reason]');
    denyBtn.addEventListener('click', function () { denyForm.hidden = false; denyReason.value = ''; denyReason.focus(); });
    root.querySelector('[data-deny-cancel]').addEventListener('click', function () { denyForm.hidden = true; denyBtn.focus(); });
    root.querySelector('[data-deny-confirm]').addEventListener('click', function () {
      var done = busy(this);
      api('POST', '/api/portal/social/posts/' + id + '/deny', { version: state.post.version, reason: denyReason.value }).then(function (d) {
        take(d.post); setStatus(status, 'Denied. It won’t go out.', 'success');
      }, fail).catch(function () {}).then(done);
    });
    var delBtn = root.querySelector('[data-act="delete"]');
    delBtn.addEventListener('click', function () {
      deleteDialog({ id: id, title: state.post.title, status: state.post.status, designs: state.post.slides.length }, delBtn, function () {
        dirtySlides = false; window.location.assign('/portal/social');
      });
    });
    window.addEventListener('beforeunload', function (e) { if (dirtySlides) { e.preventDefault(); e.returnValue = ''; } });

    if (!id) { root.querySelector('[data-post-missing]').hidden = false; return Promise.resolve(); }
    return loadConfig().then(reload);
  }

  /* ============================================================== blog === */

  function initBlog(root) {
    var status = root.querySelector('[data-portal-status]');
    var list = root.querySelector('[data-blog-list]');
    var editor = root.querySelector('[data-blog-editor]');
    var form = root.querySelector('[data-blog-form]');
    var preview = root.querySelector('[data-blog-preview]');
    var publish = root.querySelector('[data-blog-publish]');
    var view = root.querySelector('[data-blog-view]');
    var state = { posts: [], current: null, dirty: false };
    var timer = null;

    function renderList() {
      clear(list);
      root.querySelector('[data-blog-count]').textContent = '(' + state.posts.length + ')';
      root.querySelector('[data-blog-empty]').hidden = state.posts.length > 0;
      state.posts.forEach(function (p) {
        var open = h('button', { class: 'link-button', type: 'button', text: p.title || 'Untitled' });
        open.addEventListener('click', function () { openPost(p.id); });
        list.appendChild(h('li', { class: 'social-blog-row' + (state.current && state.current.id === p.id ? ' is-current' : '') }, [
          open,
          h('span', { class: 'social-status social-status--' + (p.status === 'published' ? 'published' : 'draft'), text: p.status === 'published' ? 'Published ' + when(p.publishedAt) : 'Draft' }),
          h('span', { class: 'file-meta', text: p.authorName + ' · ' + p.words + ' words' }),
        ]));
      });
    }

    function refreshPreview() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        api('POST', '/api/portal/blog/preview', { body: form.body.value }).then(function (r) {
          // Server-rendered from Markdown with every character escaped first; links limited to safe schemes.
          preview.innerHTML = '<h1>' + escapeHtml(form.title.value) + '</h1>' + r.html;
        });
      }, 300);
    }
    function escapeHtml(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

    function fillForm(p) {
      state.current = p; state.dirty = false;
      editor.hidden = false;
      root.querySelector('[data-blog-edit-title]').textContent = p.title || 'New article';
      form.title.value = p.title; form.slug.value = p.slug; form.author.value = p.author; form.description.value = p.description;
      form.relatedUrl.value = p.relatedUrl || ''; form.body.value = p.body || '';
      fillSelect(form.bucket, bucketEntries(), p.bucket);
      form.slug.readOnly = p.status === 'published';
      root.querySelector('[data-slug-echo]').textContent = p.slug;
      publish.textContent = p.status === 'published' ? 'Unpublish' : 'Publish';
      view.href = '/blog/' + p.slug + (p.status === 'published' ? '' : '?preview=1');
      view.textContent = p.status === 'published' ? 'Open on the site' : 'Preview on the site';
      root.querySelector('[data-blog-meta]').textContent = (p.status === 'published' ? 'Live since ' + when(p.publishedAt) + '. ' : 'Draft. ') + p.words + ' words, about ' + p.minutes + ' min read.' + (p.updatedBy ? ' Last saved by ' + p.updatedBy + ', ' + when(p.updatedAt) + '.' : '');
      countDesc(); refreshPreview(); renderList();
    }
    function countDesc() {
      var n = form.description.value.length;
      root.querySelector('[data-desc-count]').textContent = '(' + n + ' characters)';
    }

    function openPost(postId) {
      if (state.dirty && !window.confirm('Leave this article without saving?')) return;
      api('GET', '/api/portal/blog/' + postId).then(function (d) { fillForm(d.post); root.querySelector('[data-blog-edit-title]').focus(); }, function (e) { setStatus(status, e.message, 'error'); });
    }

    function load(selectId) {
      return api('GET', '/api/portal/blog').then(function (d) {
        state.posts = d.posts; renderList();
        var want = selectId || new URLSearchParams(location.search).get('id');
        if (want && !state.current) openPost(want);
      }, function (e) { setStatus(status, e.message, 'error'); });
    }

    root.querySelector('[data-blog-new]').addEventListener('click', function () {
      var t = window.prompt('Title for the new article:', '');
      if (!t) return;
      api('POST', '/api/portal/blog', { title: t, body: '**Short answer:** ' }).then(function (d) { fillForm(d.post); return load(); }, function (e) { setStatus(status, e.message, 'error'); });
    });

    ['input', 'change'].forEach(function (ev) {
      form.addEventListener(ev, function (e) {
        state.dirty = true;
        if (e.target === form.body || e.target === form.title) refreshPreview();
        if (e.target === form.description) countDesc();
        if (e.target === form.slug) root.querySelector('[data-slug-echo]').textContent = form.slug.value;
      });
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!state.current) return;
      var btn = form.querySelector('button[type="submit"]'); var done = busy(btn, 'Saving…');
      var body = { title: form.title.value, author: form.author.value, bucket: form.bucket.value, description: form.description.value, relatedUrl: form.relatedUrl.value, body: form.body.value };
      if (state.current.status !== 'published') body.slug = form.slug.value;
      api('PUT', '/api/portal/blog/' + state.current.id, body).then(function (d) { fillForm(d.post); setStatus(status, 'Saved.', 'success'); return load(); }, function (err) { setStatus(status, err.message, 'error'); }).then(done);
    });

    publish.addEventListener('click', function () {
      if (!state.current) return;
      if (state.dirty) { setStatus(status, 'Save your changes first.', 'error'); return; }
      var going = state.current.status !== 'published';
      if (going && !window.confirm('Publish “' + state.current.title + '” to accessrank.ai/blog? Carlos and JP should both have read it.')) return;
      var done = busy(publish);
      api('POST', '/api/portal/blog/' + state.current.id + '/publish', { published: going }).then(function (d) {
        fillForm(d.post); setStatus(status, going ? 'Published. It’s live at accessrank.ai/blog/' + d.post.slug + '.' : 'Unpublished. It’s a draft again.', 'success'); return load();
      }, function (err) { setStatus(status, err.message, 'error'); }).then(done);
    });

    var del = root.querySelector('[data-blog-delete]'); var armed = false;
    del.addEventListener('click', function () {
      if (!state.current) return;
      if (!armed) { armed = true; del.textContent = 'Confirm delete'; setTimeout(function () { armed = false; del.textContent = 'Delete'; }, 4000); return; }
      api('DELETE', '/api/portal/blog/' + state.current.id).then(function () { state.current = null; editor.hidden = true; setStatus(status, 'Deleted.', 'success'); load(); }, function (err) { setStatus(status, err.message, 'error'); });
    });
    window.addEventListener('beforeunload', function (e) { if (state.dirty) { e.preventDefault(); e.returnValue = ''; } });

    return loadConfig().then(function () { fillBuckets(root, 'lawsuit'); return load(); });
  }

  if (socialRoot) initCalendar(socialRoot);
  if (postRoot) initPost(postRoot);
  if (blogRoot) initBlog(blogRoot);
}());
