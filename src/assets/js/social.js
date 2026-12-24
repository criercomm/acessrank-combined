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
  function planDate(d) { return d ? dateFmt.format(new Date(d + 'T12:00:00Z')) : 'No date'; }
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

  var STATUS_LABELS = { idea: 'Topic', draft: 'Draft', review: 'In review', approved: 'Approved', scheduled: 'Scheduled', published: 'Published', held: 'Held' };
  var VSTATUS = { draft: 'Not scheduled', queued: 'Scheduled', posting: 'Posting…', posted: 'Posted', failed: 'Failed', manual: 'Post by hand' };
  var MEDIA_MODES = [['designs', 'All design slides'], ['first', 'First slide only'], ['uploads', 'Files from the media library'], ['none', 'Text only']];
  var FIELD_LABELS = {
    kicker: 'Small label at the top', headline: 'Headline', body: 'Supporting line', footer: 'Footer (bottom right)', stat: 'Big number', statLabel: 'What the number means',
    band: 'Second number', bandLabel: 'What the second number means', source: 'Source line', badLabel: 'First label', bad: 'First item', goodLabel: 'Second label', good: 'Second item',
    quote: 'Quote', attribution: 'Who said it, and where', facts: 'Facts, one per line (up to 3)', imageId: 'Photo from the media library',
  };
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
    return h('img', { class: 'social-thumb', src: m.url, alt: m.altText || '', loading: 'lazy' });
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

  /* ========================================================== calendar === */

  function initCalendar(root) {
    var status = root.querySelector('[data-portal-status]');
    var cal = root.querySelector('[data-social-calendar]');
    var count = root.querySelector('[data-social-count]');
    var mix = root.querySelector('[data-social-mix]');
    var loading = root.querySelector('[data-social-loading]');
    var empty = root.querySelector('[data-social-empty]');
    var newForm = root.querySelector('[data-social-new-form]');
    var filters = { status: root.querySelector('[data-filter="status"]'), bucket: root.querySelector('[data-filter="bucket"]') };
    var mediaList = root.querySelector('[data-media-list]');
    var state = { posts: [], media: [], connections: {} };
    var openPreview = igDialog(status, function () { return state.media; });

    function renderCalendar() {
      clear(cal);
      var shown = state.posts.filter(function (p) {
        return (!filters.status.value || p.status === filters.status.value) && (!filters.bucket.value || p.bucket === filters.bucket.value);
      });
      count.textContent = '(' + state.posts.length + ')';
      empty.hidden = state.posts.length > 0;
      var pillars = { access: 0, rank: 0, story: 0 };
      state.posts.forEach(function (p) { if (pillars[p.pillar] !== undefined) pillars[p.pillar]++; });
      var ar = pillars.access + pillars.rank;
      mix.textContent = state.posts.length ? 'Mix: ' + pillars.access + ' Access, ' + pillars.rank + ' Rank' + (ar ? ' (' + Math.round(100 * pillars.access / ar) + '/' + Math.round(100 * pillars.rank / ar) + ')' : '') + ', ' + pillars.story + ' origin story.' : '';
      var month = null; var list = null;
      shown.forEach(function (p) {
        var m = p.date ? monthFmt.format(new Date(p.date + 'T12:00:00Z')) : 'No date';
        if (m !== month) {
          month = m;
          cal.appendChild(h('h3', { class: 'social-month', text: m }));
          list = h('ul', { class: 'social-cal' });
          cal.appendChild(list);
        }
        var first = null;
        var platforms = h('ul', { class: 'social-platforms', 'aria-label': 'Platforms' });
        p.platforms.forEach(function (v) {
          var label = (cfg.builder.platforms[v.platform] || {}).label || v.platform;
          var inner = [h('span', { text: shortPlatform(v.platform) }), h('span', { class: 'visually-hidden', text: ': ' + VSTATUS[v.status] })];
          if (v.platform !== 'instagram' && v.platform !== 'instagram_story') {
            platforms.appendChild(h('li', { class: 'social-pill social-pill--' + v.status, title: label + ': ' + VSTATUS[v.status] }, inner));
            return;
          }
          inner.push(h('span', { class: 'visually-hidden', text: '. Preview ' + p.title }));
          var pill = h('button', { class: 'social-pill social-pill--button social-pill--' + v.status, type: 'button', 'aria-haspopup': 'dialog', title: 'Preview the ' + label + ' version (' + VSTATUS[v.status].toLowerCase() + ')' }, inner);
          pill.addEventListener('click', function () { openPreview(p, v.platform, pill); });
          platforms.appendChild(h('li', {}, [pill]));
          first = first || v.platform;
        });
        var look = null;
        if (first) {
          look = h('button', { class: 'btn-small social-cal-preview', type: 'button', 'aria-haspopup': 'dialog' }, ['Preview', h('span', { class: 'visually-hidden', text: ' ' + p.title + ' on Instagram' })]);
          look.addEventListener('click', function () { openPreview(p, first, look); });
        }
        list.appendChild(h('li', { class: 'social-cal-row' }, [
          h('span', { class: 'social-cal-date', text: planDate(p.date) }),
          h('span', { class: 'social-bucket social-bucket--' + p.pillar, text: p.bucketLabel }),
          h('a', { class: 'social-cal-title', href: '/portal/social-post?id=' + encodeURIComponent(p.id), text: p.title }),
          h('span', { class: 'social-status social-status--' + p.status, text: STATUS_LABELS[p.status] + (p.status === 'review' ? ' · ' + p.approvals.done + ' approved' : '') }),
          h('div', { class: 'social-cal-end' }, [platforms, look]),
        ]));
      });
      if (state.posts.length && !shown.length) cal.appendChild(h('p', { class: 'portal-empty', text: 'Nothing matches these filters.' }));
    }

    function renderMedia() {
      clear(mediaList);
      root.querySelector('[data-media-count]').textContent = '(' + state.media.length + ')';
      if (!state.media.length) { mediaList.appendChild(h('li', { class: 'portal-empty', text: 'No files yet.' })); return; }
      state.media.forEach(function (m) { mediaList.appendChild(mediaRow(m, state.posts, status, load)); });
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

  /** One media library row: thumbnail, name, alt text, which post it belongs to, download, delete. */
  function mediaRow(m, posts, status, reload) {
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
    return h('li', { class: 'social-media-row' }, [
      mediaThumb(m),
      h('div', { class: 'social-media-main' }, [
        h('p', { class: 'file-name', text: m.name }),
        h('p', { class: 'file-meta', text: (m.kind === 'video' ? 'Video' : 'Image') + ' · ' + formatBytes(m.bytes) + (m.notes ? ' · ' + m.notes : '') }),
        h('label', { class: 'social-mini-label', text: 'Alt text' }), alt,
        h('div', { class: 'row-actions' }, [postSel, save, h('a', { class: 'btn-small', href: m.url + '?download=1', text: 'Download' }), del]),
      ]),
    ]);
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

  /**
   * A live preview of the Instagram feed post or Story. `read()` returns what the form holds now:
   * { body, comment, date, media: [{ kind, url, alt }], unsaved }. The media must already be in the
   * order and number the publisher would send (see mediaFor in server/lib/social-publish.js).
   */
  function igPreview(story, read) {
    var index = 0; var expanded = false; var shownKey = null; var ratioNote = '';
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
      caption.hidden = !text; comment.hidden = !d.comment.trim();
      var cut = expanded ? -1 : igFold(text);
      caption.appendChild(h('strong', { text: IG_HANDLE + ' ' }));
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

  /** The feed and Story previews behind one pair of buttons. `reads` is { instagram, instagram_story }, each a read() for igPreview. */
  function igSwitcher(reads, start, onSwitch) {
    var tabs = h('div', { class: 'social-format-tabs', role: 'group', 'aria-label': 'Which Instagram preview' });
    var box = h('div');
    var views = {};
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
    [['instagram', 'Instagram feed'], ['instagram_story', 'Instagram Story']].forEach(function (t) {
      if (!reads[t[0]]) return;
      var button = h('button', { class: 'btn-small', type: 'button', text: t[1] });
      button.addEventListener('click', function () { show(t[0]); });
      var preview = igPreview(t[0] === 'instagram_story', reads[t[0]]);
      preview.update();
      views[t[0]] = { button: button, preview: preview };
      tabs.appendChild(button); box.appendChild(preview.node);
    });
    show(views[start] ? start : Object.keys(views)[0]);
    return { node: h('div', { class: 'ig-switcher' }, [tabs, box]), update: function () { Object.keys(views).forEach(function (k) { views[k].preview.update(); }); } };
  }

  /** A pop-up over the calendar with a saved post's Instagram previews. */
  function igDialog(status, library) {
    var heading = h('h2', { id: 'ig-dialog-title' });
    var meta = h('p', { class: 'file-meta' });
    var close = h('button', { class: 'btn-small', type: 'button', text: 'Close' });
    var content = h('div');
    var edit = h('a', { text: 'Open this post' });
    var day = h('span');
    var opener = null;
    var dialog = h('dialog', { class: 'ig-dialog', 'aria-labelledby': 'ig-dialog-title' }, [
      h('div', { class: 'ig-dialog-inner' }, [h('div', { class: 'ig-dialog-head' }, [h('div', {}, [heading, meta]), close]), content]),
    ]);
    meta.appendChild(day); meta.appendChild(edit);
    document.body.appendChild(dialog);
    close.addEventListener('click', function () { dialog.close(); });
    // The dialog has no padding of its own, so a click that lands on it is a click outside the panel.
    dialog.addEventListener('click', function (e) { if (e.target === dialog) dialog.close(); });
    dialog.addEventListener('close', function () { clear(content); if (opener && document.contains(opener)) opener.focus(); });

    return function open(summary, platform, button) {
      var done = busy(button);
      api('GET', '/api/portal/social/posts/' + summary.id).then(function (d) {
        var post = d.post; var reads = {};
        var pool = library().concat(post.media);
        post.variants.forEach(function (v) {
          if ((v.platform !== 'instagram' && v.platform !== 'instagram_story') || !v.enabled) return;
          reads[v.platform] = function () {
            return { body: v.body, comment: v.firstComment, date: igDate(post.date), media: previewMedia(post.slides, v.mediaMode, v.mediaIds, cfg.builder.platforms[v.platform].format, pool, v.platform === 'instagram' ? 10 : 1) };
          };
        });
        heading.textContent = post.title || 'Untitled post';
        day.textContent = planDate(post.date) + ' · ';
        edit.href = '/portal/social-post?id=' + encodeURIComponent(post.id);
        clear(content);
        content.appendChild(Object.keys(reads).length ? igSwitcher(reads, platform).node : h('p', { text: 'Instagram is no longer included in this post.' }));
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
      root.querySelector('[data-approve-state]').textContent = a.complete
        ? (p.status === 'scheduled' ? 'Approved and scheduled. ' : p.status === 'published' ? 'Published. ' : 'Approved. Ready to schedule. ')
          + (a.overriddenBy ? 'Approved alone by ' + a.overriddenBy + ' (override). ' : '') + 'Version ' + p.version + '.'
        : 'Version ' + p.version + ' needs approval from ' + a.needed.join(', ') + '.';
      var ul = root.querySelector('[data-approvers]'); clear(ul);
      a.approvedBy.forEach(function (x) { ul.appendChild(h('li', { text: '✓ ' + (x.name || x.email) + (x.override ? ' (override)' : '') + ', ' + when(x.at) })); });
      var canOverride = Boolean(cfg.me.canOverride);
      root.querySelector('[data-override-hint]').hidden = !canOverride;
      var show = {
        review: ['idea', 'draft', 'held'].indexOf(p.status) >= 0,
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
        cfg.builder.layouts[slide.design.layout].fields.forEach(function (f) {
          var fid = 'slide' + index + '-' + f;
          var input;
          if (f === 'imageId') {
            input = h('select', { id: fid });
            input.appendChild(option('', 'No photo', !slide.design.imageId));
            state.library.filter(function (m) { return m.kind === 'image'; }).forEach(function (m) { input.appendChild(option(m.id, m.name, m.id === slide.design.imageId)); });
          } else if (LONG_FIELDS[f]) {
            input = h('textarea', { id: fid, rows: f === 'facts' ? '3' : '2', value: slide.design[f] || '' });
          } else {
            input = h('input', { id: fid, type: 'text', value: slide.design[f] === undefined ? (f === 'footer' ? 'accessrank.ai' : '') : slide.design[f] });
          }
          input.addEventListener('input', function () { slide.design[f] = input.value; dirtySlides = true; refreshPreview(); });
          input.addEventListener('change', function () { slide.design[f] = input.value; dirtySlides = true; refreshPreview(); });
          fields.appendChild(h('div', { class: 'field' }, [h('label', { for: fid, text: FIELD_LABELS[f] || f }), input]));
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
    var topShown = 'instagram';
    function updatePreviews() { previews.forEach(function (p) { p.update(); }); }
    // Editing a design marks the previews out of date until the designs are saved.
    ['input', 'change', 'click'].forEach(function (type) { slidesBox.addEventListener(type, updatePreviews); });

    function renderVariants() {
      clear(variantsBox);
      previews = [];
      var reads = {};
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
        if (['manual', 'failed', 'queued', 'draft'].indexOf(v.status) >= 0 && v.body && approved) {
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
          h('div', { class: 'field' }, [h('label', { for: fid + '-body' }, [p.label + ' text ', counter]), body]),
          key === 'instagram_story' ? null : h('div', { class: 'social-grid' }, [
            h('div', { class: 'field' }, [h('label', { for: fid + '-link', text: key === 'instagram' ? 'Link (for the bio; Instagram captions can’t link)' : 'Link' }), link]),
            h('div', { class: 'field' }, [h('label', { for: fid + '-comment', text: 'First comment (sources)' }), comment]),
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
        if (story || key === 'instagram') {
          reads[key] = function () {
            return {
              body: body.value, comment: comment.value, date: igDate(state.post.date), included: enabled.checked,
              media: previewMedia(state.post.slides, mode.value, pickedIds(), fmt, pool, story ? 1 : 10),
              unsaved: dirtySlides && (mode.value === 'designs' || mode.value === 'first'),
            };
          };
          var preview = igPreview(story, reads[key]);
          previews.push(preview);
          var left = h('div', { class: 'social-variant-form' }, form);
          left.addEventListener('input', updatePreviews); left.addEventListener('change', updatePreviews);
          preview.update();
          form = [h('div', { class: 'social-variant-cols' }, [left, preview.node])];
        }
        variantsBox.appendChild(h('details', { class: 'social-variant', open: v.body ? true : null }, [
          h('summary', {}, [h('span', { class: 'social-variant-name', text: p.label }), h('span', { class: 'social-pill social-pill--' + v.status, text: VSTATUS[v.status] })]),
        ].concat(form)));
      });
      // The same previews again at the top of the page, next to the approval buttons.
      var top = igSwitcher(reads, topShown, function (key) { topShown = key; });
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
    var delBtn = root.querySelector('[data-act="delete"]'); var delArmed = false;
    delBtn.addEventListener('click', function () {
      if (!delArmed) { delArmed = true; delBtn.textContent = 'Confirm: delete this post'; setTimeout(function () { delArmed = false; delBtn.textContent = 'Delete post'; }, 5000); return; }
      api('DELETE', '/api/portal/social/posts/' + id).then(function () { window.location.assign('/portal/social'); }, function (e) { setStatus(status, e.message, 'error'); });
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
