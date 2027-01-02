/* Accessrank — the Blog tab in the client portal (/portal#blog) and the team's Client blogs page (/portal/client-blogs).
 *
 * Bundled after portal.js on portal pages. No framework. Everything a person types or the server sends is written with
 * textContent or .value. The one exception is an article's own text: the server builds that HTML from Markdown with
 * everything escaped (server/lib/markdown.js), and it goes back to the server as Markdown, never as HTML.
 */
(function () {
  'use strict';

  var A = window.Accessrank = window.Accessrank || {};
  var clientRoot = document.querySelector('[data-portal-client-blog]');
  var teamRoot = document.querySelector('[data-portal-client-blogs]');
  if (!clientRoot && !teamRoot) return;

  /* ------------------------------------------------------------ helpers --- */

  function api(method, path, body, raw) {
    var options = { method: method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (body !== undefined) { options.headers['Content-Type'] = raw ? 'application/octet-stream' : 'application/json'; options.body = JSON.stringify(body); }
    return fetch(path, options).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (response.ok && data.ok) return data;
        var error = new Error(data.error || 'Something went wrong. Please try again.'); error.code = data.code; error.field = data.field; throw error;
      });
    }, function () { throw new Error('We couldn\u2019t reach the server. Check your connection and try again.'); })
      .catch(function (error) { if (error.code === 'signed_out') window.location.assign('/client-login'); throw error; });
  }
  function h(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key]; if (value === null || value === undefined || value === false) return;
      if (key === 'text') node.textContent = value; else if (key === 'class') node.className = value; else if (key === 'on') node.addEventListener('click', value);
      else node.setAttribute(key, value === true ? '' : value);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
  function say(node, message, kind) {
    node.textContent = message || ''; node.classList.remove('is-error', 'is-success', 'is-working');
    if (message && kind) node.classList.add(kind === 'error' ? 'is-error' : kind === 'busy' ? 'is-working' : 'is-success');
  }
  var dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
  function day(iso) { var d = new Date(iso); return isNaN(d.getTime()) ? '' : dayFmt.format(d); }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  var uid = 0;
  function button(text, on, brand) { return h('button', { class: 'btn-small' + (brand ? ' btn-small--brand' : ''), type: 'button', text: text, on: on }); }
  function link(text, on) { return h('button', { class: 'cb-link', type: 'button', text: text, on: on }); }
  function field(label, control, hint) {
    var id = control.id || (control.id = 'cb-' + (++uid)); var hintId = hint ? id + '-hint' : null;
    if (hintId) control.setAttribute('aria-describedby', hintId);
    return h('div', { class: 'field' }, [h('label', { for: id, text: label }), control, hint ? h('p', { class: 'field-hint', id: hintId, text: hint }) : null]);
  }
  function options(type, legend, name, items, chosen, hint) {
    var inputs = [];
    var box = h('fieldset', { class: 'cb-set' }, [h('legend', { text: legend }), hint ? h('p', { class: 'field-hint', text: hint }) : null, h('div', { class: 'cb-opts' }, items.map(function (i) {
      var input = h('input', { type: type, name: name, value: i.id, checked: chosen.indexOf(i.id) >= 0 }); inputs.push(input);
      return h('label', { class: 'cb-opt' }, [input, h('span', { text: i.label })]);
    }))]);
    return { node: box, inputs: inputs, values: function () { return inputs.filter(function (i) { return i.checked; }).map(function (i) { return i.value; }); } };
  }

  /** A photo from the visitor's device, made small enough to send and big enough for a blog header. */
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader(); var img = new Image();
      var no = function () { reject(new Error('That photo could not be read. Save it as a JPEG or PNG and try again.')); };
      reader.onerror = no; img.onerror = no; reader.onload = function () { img.src = reader.result; };
      img.onload = function () {
        var out = ''; var sides = [2400, 2000, 1600, 1200];
        for (var i = 0; i < sides.length; i++) {
          var scale = Math.min(1, sides[i] / Math.max(img.naturalWidth, img.naturalHeight)); var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          var ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          out = canvas.toDataURL('image/jpeg', 0.84); if (out.length * 0.75 < 2.5 * 1024 * 1024) break;
        }
        resolve(out);
      };
      reader.readAsDataURL(file);
    });
  }

  /** The editor's text as the Markdown the server keeps. Anything it doesn't know becomes plain text. */
  function toMarkdown(root) {
    var out = [];
    function inline(node) {
      var s = '';
      Array.prototype.forEach.call(node.childNodes, function (n) {
        if (n.nodeType === 3) { s += n.nodeValue.replace(/[\s\u00a0]+/g, ' '); return; }
        if (n.nodeType !== 1) return;
        var t = n.tagName; var inner = inline(n); var words = inner.trim();
        if (t === 'BR') s += ' ';
        else if (!words) s += inner;
        else if (t === 'A' && n.getAttribute('href')) s += '[' + inner + '](' + n.getAttribute('href') + ')';
        else {
          var bold = t === 'B' || t === 'STRONG'; var italic = t === 'I' || t === 'EM'; var mark = bold ? '**' : italic ? '*' : '';
          s += mark ? inner.replace(/^(\s*)([\s\S]*?)(\s*)$/, function (_, a, b, c) { return a + mark + b + mark + c; }) : inner;
        }
      });
      return s;
    }
    function list(node, mark) { var n = 0; return Array.prototype.filter.call(node.children, function (c) { return c.tagName === 'LI'; }).map(function (li) { n += 1; return (mark || n + '.') + ' ' + inline(li).replace(/\s+/g, ' ').trim(); }).join('\n'); }
    var loose = '';
    function flush() { if (loose.trim()) out.push(loose.trim()); loose = ''; }
    (function walk(node) {
      Array.prototype.forEach.call(node.childNodes, function (n) {
        if (n.nodeType === 3) { loose += n.nodeValue.replace(/[\s\u00a0]+/g, ' '); return; }
        if (n.nodeType !== 1) return;
        var t = n.tagName;
        // Browsers put a list typed by hand inside the paragraph it started in, so look inside P as well.
        if (/^(P|DIV|SECTION|ARTICLE)$/.test(t) && n.querySelector('p,div,ul,ol,h1,h2,h3,h4')) { flush(); walk(n); flush(); return; }
        if (!/^(P|DIV|H[1-6]|UL|OL|BLOCKQUOTE|HR)$/.test(t)) { var wrap = document.createElement('span'); wrap.appendChild(n.cloneNode(true)); loose += inline(wrap); return; }
        flush();
        var text = t === 'UL' ? list(n, '-') : t === 'OL' ? list(n) : t === 'HR' ? '---' : inline(n).trim();
        if (text) out.push((t === 'H1' || t === 'H2' ? '## ' : /^H[3-6]$/.test(t) ? '### ' : t === 'BLOCKQUOTE' ? '> ' : '') + text);
      });
    })(root);
    flush();
    return out.join('\n\n');
  }

  /* ================================================================ the client === */

  function initClient(root) {
    var as = new URLSearchParams(window.location.search).get('as'); var q = as ? '?as=' + encodeURIComponent(as) : '';
    var base = '/api/portal/client-blog'; var view = root.querySelector('[data-cb-view]'); var status = root.querySelector('[data-cb-status]');
    var data = null; var dirty = false;
    window.addEventListener('beforeunload', function (e) { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

    function show(nodes, title) {
      clear(view); nodes.forEach(function (n) { if (n) view.appendChild(n); });
      if (title) { title.setAttribute('tabindex', '-1'); title.focus({ preventScroll: true }); root.scrollIntoView({ block: 'start' }); }
    }
    function leave() { return !dirty || window.confirm('Leave without saving your changes?'); }
    function refresh(after) { return api('GET', base + q).then(function (d) { data = d; if (after) after(); }); }
    function back(onLeave) { return link('Back to your posts', function () {
      if (!leave()) return;
      if (onLeave) onLeave();
      say(status, '');
      refresh(function () { dirty = false; home(true); }).catch(function (e) { say(status, e.message, 'error'); });
    }); }

    /* ---- start --- */
    function home(focus) {
      var a = data.allowance; var title = h('h2', { text: data.readOnly ? data.brand + '\u2019s posts' : 'How would you like to begin?' });
      function rows(list, empty, word) {
        if (!list.length) return h('p', { class: 'cb-none', text: empty });
        return h('ul', { class: 'cb-rows' }, list.map(function (p) {
          var when = (p.status === 'draft' ? 'Saved ' + day(p.updatedAt) : p.status === 'live' ? 'Live ' + day(p.approvedAt) : 'Approved ' + day(p.approvedAt) + '. Our team is posting it.') + (p.ai ? ', drafted with AI' : '');
          return h('li', {}, [h('span', {}, [h('strong', { text: p.title }), h('span', { class: 'cb-when', text: when })]),
            p.status === 'live' && p.liveUrl ? h('a', { class: 'cb-link', href: p.liveUrl, target: '_blank', rel: 'noopener', 'aria-label': 'See \u201c' + p.title + '\u201d on your store, opens in a new tab', text: 'See it' }) : (function () { var b = link(word, function () { open(p.id); }); b.setAttribute('aria-label', word + ' \u201c' + p.title + '\u201d'); return b; })()]);
        }));
      }
      var of = function (s) { return data.posts.filter(function (p) { return p.status === s; }); };
      show([
        h('div', { class: 'portal-section-head' }, [title, h('p', { class: 'portal-count', text: a.limit === null ? '' : a.used + ' of ' + plural(a.limit, 'post') + ' approved in ' + a.month })]),
        data.readOnly ? null : h('div', { class: 'cb-begin' }, [
          h('div', {}, [h('h3', { text: 'Write my own' }), h('p', { text: 'Open a blank page and write in your own words. Add a photo and your sources, then approve it when you\u2019re ready. AI helps only if you ask.' }), button('Start writing', function () { editor(null); })]),
          h('div', {}, [h('h3', { text: 'Help me write one' }), h('p', { text: 'Give a topic and say how it should read. You get a first draft to check, change and approve. Nothing goes on your store until you say so.' }), data.ai ? button('Set up a draft', function () { help(); }, true) : h('p', { class: 'cb-none', text: 'AI help isn\u2019t switched on yet.' })])]),
        h('div', { class: 'cb-lists' }, [h('div', {}, [h('h3', { text: 'Drafts' }), rows(of('draft'), 'No drafts right now.', data.readOnly ? 'Read' : 'Open')]),
          h('div', {}, [h('h3', { text: 'On your store' }), rows(of('approved').concat(of('live')), 'Nothing posted yet.', 'Read')])])
      ], focus ? title : null);
    }
    function open(id) {
      say(status, 'Opening\u2026', 'busy');
      api('GET', base + '/posts/' + id + q).then(function (d) { say(status, ''); editor(d.post); }, function (e) { say(status, e.message, 'error'); });
    }

    /* ---- help me write one --- */
    function help() {
      var c = data.choices; var title = h('h2', { text: 'What would you like to write about?' });
      var topic = h('textarea', { rows: '2', maxlength: '1000', required: true }); var notes = h('textarea', { rows: '2', maxlength: '3000' }); var search = h('input', { type: 'text', maxlength: '200', autocomplete: 'off' });
      var kind = options('radio', 'Kind of post', 'cb-kind', c.kinds, ['recipe']);
      var products = data.products.length ? options('checkbox', 'Products in it', 'cb-prod', data.products.map(function (p) { return { id: p.key, label: p.product }; }), [], 'Nutrition, ingredients and allergens come from your approved labels.') : null;
      var length = options('radio', 'Length', 'cb-length', c.lengths, ['standard']); var voice = options('radio', 'Voice', 'cb-voice', c.voices, ['warm']); var reader = options('radio', 'Written for', 'cb-reader', c.audiences, ['new']);
      var extra = options('checkbox', 'Include', 'cb-extra', [{ id: 'faq', label: 'Three questions shoppers ask' }, { id: 'headlines', label: 'Three more headline choices' }], ['faq']);
      var said = h('p', { class: 'form-status', role: 'status' }); var go = h('button', { class: 'btn-small btn-small--brand', type: 'submit', text: 'Draft it for me' });
      var form = h('form', { class: 'cb-help', novalidate: true }, [
        field('Topic', topic, 'A sentence or two is plenty.'), field('Anything to include (optional)', notes, 'A point you want made, a detail only you know, or something to leave out.'), field('What would a shopper search for? (optional)', search, 'For example: nut-free pasta sauce for school lunches'),
        kind.node, products && products.node, h('div', { class: 'cb-pair' }, [length.node, voice.node, reader.node, extra.node]),
        h('div', { class: 'cb-go' }, [go, h('p', { class: 'field-hint', text: 'Takes about a minute. Your draft stays unpublished. Your authorized Accessrank team can read it.' })]), said]);
      form.addEventListener('submit', function (e) {
        e.preventDefault(); topic.removeAttribute('aria-invalid');
        if (!topic.value.trim()) { say(said, 'Say what the post is about.', 'error'); topic.setAttribute('aria-invalid', 'true'); topic.focus(); return; }
        var x = extra.values(); go.disabled = true; say(said, 'Writing your draft. This takes about a minute. Please keep this page open.', 'busy');
        api('POST', base + '/draft', { topic: topic.value, notes: notes.value, search: search.value, kind: kind.values()[0], products: products ? products.values() : [], length: length.values()[0], voice: voice.values()[0], audience: reader.values()[0], faq: x.indexOf('faq') >= 0, headlines: x.indexOf('headlines') >= 0 })
          .then(function (d) { dirty = false; say(status, ''); editor(d.post, d.headlines); }, function (err) { go.disabled = false; say(said, err.message, 'error'); });
      });
      show([h('p', { class: 'cb-back' }, [back()]), title, form], title);
    }

    /* ---- the editor --- */
    function editor(post, headlines) {
      var saved = post; var ro = data.readOnly || Boolean(post && post.status !== 'draft'); var ai = post ? post.ai : false; dirty = false;
      var title = h('h2', { text: ro ? (post.status === 'live' ? 'On your store' : post.status === 'approved' ? 'Approved' : 'Draft') : post ? 'Your draft' : 'Write your own' });
      var head = h('input', { type: 'text', maxlength: '160', autocomplete: 'off', class: 'cb-headline' }); head.value = post ? post.title : '';
      var sum = h('textarea', { rows: '2', maxlength: '400' }); sum.value = post ? post.summary : '';
      var text = h('div', { class: 'cb-text', contenteditable: ro ? 'false' : 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-labelledby': 'cb-text-label', 'aria-readonly': ro ? 'true' : null, tabindex: '0', id: 'cb-text' });
      text.innerHTML = post ? post.bodyHtml : '';
      var alt = h('input', { type: 'text', maxlength: '300', autocomplete: 'off' }); alt.value = post ? post.photoAlt : '';
      var social = h('textarea', { rows: '4', maxlength: '600' }); social.value = post ? post.social : '';
      var byline = h('p', { class: 'cb-byline' });
      var hand = h('div', { class: 'cb-hand', role: 'status' }); var said = h('p', { class: 'form-status', role: 'status' });
      var approveButton = button('Approve and post', approve, true); var saveButton = button('Save draft', saveDraft);
      var saveState = h('p', { class: 'form-status', role: 'status', 'aria-atomic': 'true' });
      var warnings = h('div', { class: 'cb-hand', role: 'status' });
      var revision = 0; var timer; var saving = false; var uploading = false; var closing = false;
      var checkedClaims = false;
      var backButton = back(cancelAutosave);
      var deleteButton = link('Delete this draft', removeDraft);
      var still = h('p', { class: 'field-hint' });
      var picture = h('div', { class: 'cb-photo' });
      var products = data.products.length ? options('checkbox', 'Products in this post', 'cb-p', data.products.map(function (p) { return { id: p.key, label: p.product }; }), post ? post.products : []) : null;
      var sourceBox = h('div', {}); var sources = null;
      var checks = options('checkbox', 'Before you approve', 'cb-c', [{ id: 'read', label: 'I\u2019ve read the whole post' }, { id: 'checked', label: 'I\u2019ve checked each fact against our label or its source' }, { id: 'stand', label: 'I\u2019m happy for this to go out in our name' }], []);
      [head, sum, alt, social].forEach(function (i) { i.readOnly = ro; });

      function setByline() { byline.textContent = 'By ' + (data.byline || data.brand) + (ai ? '. ' + data.aiLabel : ''); }
      function setPicture() {
        clear(picture); if (!saved || !saved.hasPhoto) { picture.appendChild(h('p', { text: 'No photo yet' })); return; }
        picture.appendChild(h('img', { alt: saved.photoAlt || 'Photo waiting for a description', src: base + '/posts/' + saved.id + '/photo?v=' + encodeURIComponent(saved.updatedAt) + (as ? '&as=' + encodeURIComponent(as) : '') }));
      }
      function setSources(ticked) {
        clear(sourceBox); sources = null;
        if (data.sources.length) { sources = options('checkbox', 'Sources for this post', 'cb-s', data.sources.map(function (s) { return { id: s.url, label: s.title }; }), ticked, 'They\u2019re listed at the end of the post.'); sources.inputs.forEach(function (i) { i.disabled = ro; }); sourceBox.appendChild(sources.node); }
        if (!ro) sourceBox.appendChild(addSource());
      }
      function addSource() {
        var t = h('input', { type: 'text', maxlength: '160', autocomplete: 'off' }); var u = h('input', { type: 'url', maxlength: '500', autocomplete: 'off' }); var err = h('p', { class: 'form-status', role: 'alert' });
        return h('details', { class: 'cb-more' }, [h('summary', { text: 'Add a source' }), field('Name', t), field('Web address', u), button('Add it', function () {
          if (!u.value.trim()) { say(err, 'Add a web address.', 'error'); u.focus(); return; }
          var had = sources ? sources.values() : [];
          api('PUT', base + '/sources', { sources: data.sources.concat([{ title: t.value, url: u.value }]) }).then(function (d) { data.sources = d.sources; setSources(had.concat([d.sources[d.sources.length - 1].url])); touched(); }, function (e) { say(err, e.message, 'error'); });
        }), err]);
      }
      function collect() { return { title: head.value, summary: sum.value, body: toMarkdown(text), photoAlt: alt.value, social: social.value, ai: ai, products: products ? products.values() : [], sources: sources ? sources.values() : [] }; }
      function missing() {
        var m = []; if (!head.value.trim()) m.push('a headline'); if (!sum.value.trim()) m.push('a summary'); if (text.textContent.trim().length < 200) m.push('more of the article');
        if (/\[ADD FACT/i.test(head.value + sum.value + text.textContent + social.value)) m.push('the [ADD FACT] gaps filled in'); if (!saved || !saved.hasPhoto) m.push('a photo'); if (!alt.value.trim()) m.push('a description of the photo');
        var left = 3 - checks.values().length; if (left) m.push(plural(left, 'check')); return m;
      }
      function refreshButtons() {
        var m = missing();
        backButton.disabled = deleteButton.disabled = saveButton.disabled = file.disabled = saving || uploading || closing;
        deleteButton.hidden = !saved;
        approveButton.disabled = saveButton.disabled || dirty || m.length > 0;
        still.textContent = m.length ? 'Still needed: ' + m.join(', ') + '.' : data.direct ? 'This puts it on your store\u2019s blog now.' : 'We\u2019ll post it on your store\u2019s blog and show you the link here.';
      }
      function cancelAutosave() { window.clearTimeout(timer); }
      function scheduleSave() {
        cancelAutosave();
        if (saving || uploading || closing || !dirty || !grid.isConnected) return;
        if (!saved && !head.value.trim() && !text.textContent.trim()) return;
        timer = window.setTimeout(saveDraft, 1500);
      }
      function touched() {
        if (ro || closing || !grid.isConnected) return;
        revision++;
        if (saveState.textContent !== 'Unsaved changes') say(saveState, 'Unsaved changes');
        dirty = true;
        checks.inputs.forEach(function (i) { i.checked = false; });
        clear(warnings);
        if (checkedClaims) {
          clear(hand).textContent = 'The draft changed. Check the claims again.';
          checkedClaims = false;
        }
        refreshButtons(); scheduleSave();
      }
      function saveDraft() {
        if (saving || uploading || closing || !grid.isConnected) return;
        save().catch(function () { /* saveState shows the error and the draft stays editable. */ });
      }
      // Serialize saves. A slow response must not mark newer keystrokes as saved.
      async function save() {
        cancelAutosave();
        var version = revision;
        saving = true; refreshButtons(); say(saveState, 'Saving\u2026', 'busy');
        try {
          var d = await api(saved ? 'PUT' : 'POST', base + '/posts' + (saved ? '/' + saved.id : ''), collect());
          saved = d.post;
          if (version === revision) {
            dirty = false; watchList(saved.watch);
            say(saveState, 'All changes saved. Nothing has been published.', 'success');
            var image = picture.querySelector('img');
            if (image) image.alt = saved.photoAlt || 'Photo waiting for a description';
          } else say(saveState, 'Unsaved changes');
        } catch (e) {
          say(saveState, 'Changes not saved. ' + e.message, 'error');
          throw e;
        } finally {
          saving = false; refreshButtons();
          if (version !== revision) scheduleSave();
        }
      }
      function removeDraft() {
        if (!window.confirm('Delete this draft for good?')) return;
        cancelAutosave(); closing = true; refreshButtons(); grid.inert = true;
        api('DELETE', base + '/posts/' + saved.id).then(function () {
          dirty = false;
          return refresh(function () { home(true); say(status, 'Draft deleted.', 'success'); });
        }).catch(function (e) { closing = false; grid.inert = false; refreshButtons(); say(said, e.message, 'error'); });
      }
      function approve() {
        cancelAutosave(); closing = true; refreshButtons(); grid.inert = true; say(status, data.direct ? 'Posting it\u2026' : 'Sending it\u2026', 'busy'); var ticks = checks.values(); var body = collect(); ticks.forEach(function (k) { body[k] = true; });
        api('POST', base + '/posts/' + saved.id + '/approve', body).then(function (d) {
          dirty = false; return refresh(function () { home(true); say(status, d.post.status === 'live' ? 'Your post is live.' : 'Approved. Our team will post it and the link will appear here.', 'success'); });
        }).catch(function (e) { closing = false; grid.inert = false; refreshButtons(); say(status, ''); say(said, e.message, 'error'); });
      }

      /* ---- help from AI --- */
      var helpers = [];
      function helper(label, action) { var b = link(label, function () { run(action); }); helpers.push(b); return b; }
      function busy(on) { helpers.forEach(function (b) { b.disabled = on; }); }
      function usedAi() { ai = true; setByline(); touched(); }
      function headlineList(items) {
        clear(hand); hand.appendChild(h('p', { class: 'cb-hand-title', text: 'Pick one, or keep yours' }));
        hand.appendChild(h('ul', { class: 'cb-rows' }, items.map(function (t) { var use = link('Use it', function () { head.value = t; usedAi(); head.focus(); }); use.setAttribute('aria-label', 'Use \u201c' + t + '\u201d'); return h('li', {}, [h('span', { text: t }), use]); })));
      }
      function checkList(d) {
        checkedClaims = true;
        clear(hand); var words = { label: 'Compare with your label', source: 'Suggested source. Verification required.', none: 'Needs a source' };
        hand.appendChild(h('p', { class: 'cb-hand-title', text: d.claims.length ? plural(d.claims.length, 'claim') + ' to check' : d.watch.length ? 'Review the wording flagged below.' : 'No claims flagged. Check the facts yourself before approval.' }));
        if (d.claims.length) hand.appendChild(h('ul', { class: 'cb-claims' }, d.claims.map(function (c) {
          var where = c.url ? h('a', { class: 'cb-link', href: c.url, target: '_blank', rel: 'noopener noreferrer', text: c.where + ' (opens in a new tab)' }) : c.where ? h('span', { class: 'cb-when', text: c.where }) : null;
          return h('li', { class: 'is-' + c.support }, [h('span', { text: fieldName(c) + c.claim }), h('strong', { text: words[c.support] }), where]);
        })));
        watchList(d.watch);
        hand.appendChild(h('p', { class: 'field-hint', text: 'These suggestions do not replace a legal review. Your text is unchanged.' }));
      }
      function fieldName(item) { return item.field === 'social' ? 'Social post — ' : 'Article — '; }
      function watchList(list) {
        clear(warnings);
        if (!list || !list.length) return;
        warnings.appendChild(h('p', { class: 'cb-hand-title', text: 'Look again at this wording' }));
        warnings.appendChild(h('ul', { class: 'cb-claims' }, list.map(function (w) { return h('li', { class: 'is-none' }, [h('span', { text: fieldName(w) + '\u201c' + w.words + '\u201d' }), h('span', { class: 'cb-when', text: w.note })]); })));
      }
      function run(action, direction) {
        var version = revision; checkedClaims = false;
        clear(hand).appendChild(h('p', { class: 'form-status is-working', text: 'Working on it\u2026' })); busy(true);
        var body = collect(); body.action = action; body.direction = direction || '';
        api('POST', base + '/assist', body).then(function (d) {
          busy(false); clear(hand);
          if (closing || !grid.isConnected) return;
          if (version !== revision) { hand.textContent = 'The draft changed. Try again with the latest text.'; return; }
          if (d.kind === 'headlines') headlineList(d.items);
          else if (d.kind === 'outline') { hand.appendChild(h('p', { class: 'cb-hand-title', text: 'An outline to work from' })); hand.appendChild(h('ol', { class: 'cb-outline' }, d.items.map(function (t) { return h('li', { text: t }); }))); }
          else if (d.kind === 'check') checkList(d);
          else if (d.kind === 'social') { var was = social.value; social.value = d.text; touched(); hand.appendChild(h('p', {}, ['Your social post is filled in, under the article. ', link('Undo', function () { social.value = was; clear(hand); touched(); })])); }
          else { var keep = text.innerHTML; var before = ai; text.innerHTML = d.bodyHtml; usedAi(); hand.appendChild(h('p', {}, ['The post has been changed. Read it through. ', link('Undo', function () { text.innerHTML = keep; ai = before; setByline(); clear(hand); touched(); text.focus(); })])); }
        }, function (e) { busy(false); clear(hand).appendChild(h('p', { class: 'form-status is-error', text: e.message })); });
      }
      var ask = h('textarea', { rows: '2', maxlength: '1500' });
      var changeIt = button('Change the draft', function () { if (!ask.value.trim()) { ask.focus(); return; } run('rewrite', ask.value); }); helpers.push(changeIt);

      function tool(label, command, value) { var b = h('button', { class: 'cb-tool', type: 'button', text: label }); b.addEventListener('mousedown', function (e) { e.preventDefault(); }); b.addEventListener('click', function () {
        text.focus();
        if (command === 'link') { var u = window.prompt('Paste the web address, starting with https://'); if (u && /^https?:\/\//.test(u)) document.execCommand('createLink', false, u); } else document.execCommand(command, false, value);
        touched(); }); return b; }
      text.addEventListener('focus', function () { try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch (e) { /* older browsers use div, which toMarkdown reads too */ } });
      text.addEventListener('paste', function (e) { e.preventDefault(); document.execCommand('insertText', false, (e.clipboardData || window.clipboardData).getData('text/plain')); });

      var file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', class: 'visually-hidden', id: 'cb-file' });
      file.addEventListener('change', function () {
        if (!file.files[0]) return; var f = file.files[0]; file.value = ''; say(said, 'Adding the photo\u2026', 'busy');
        cancelAutosave(); uploading = true; refreshButtons();
        shrink(f).then(function (src) { return (saved ? Promise.resolve() : save()).then(function () { return api('POST', base + '/posts/' + saved.id + '/photo', { photo: src }, true); }); })
          .then(function (d) {
            saved = d.post; setPicture(); checks.inputs.forEach(function (i) { i.checked = false; });
            say(said, 'Photo added. Now describe it.', 'success'); alt.focus();
          }).catch(function (e) { say(said, e.message, 'error'); })
          .finally(function () { uploading = false; refreshButtons(); scheduleSave(); });
      });

      var main = h('div', { class: 'cb-main' }, [
        field('Headline', head), field('Summary', sum, ro ? '' : 'One or two sentences. Shown in search results and on your blog page.'), byline,
        h('p', { class: 'cb-text-label', id: 'cb-text-label', text: 'Post' }),
        ro ? null : h('div', { class: 'cb-tools', role: 'group', 'aria-label': 'Formatting' }, [tool('Bold', 'bold'), tool('Italic', 'italic'), tool('Heading', 'formatBlock', 'h2'), tool('Text', 'formatBlock', 'p'), tool('List', 'insertUnorderedList'), tool('Steps', 'insertOrderedList'), tool('Link', 'link')]),
        text,
        h('div', { class: 'cb-under' }, [h('section', {}, [products && products.node, sourceBox]),
          h('section', { 'aria-labelledby': 'cb-social-h' }, [h('h3', { id: 'cb-social-h', text: 'Social post' }), field('Words for your social accounts (optional)', social)])])]);
      var side = h('div', { class: 'cb-side' }, [
        ro || !data.ai ? null : h('section', { 'aria-labelledby': 'cb-hand-h' }, [h('h3', { id: 'cb-hand-h', text: 'Need a hand?' }), h('p', { class: 'field-hint', text: 'Optional. Nothing is sent to AI unless you press one of these.' }),
          h('div', { class: 'cb-helpers' }, [helper('Suggest headlines', 'headlines'), helper('Suggest an outline', 'outline'), helper('Tighten what I wrote', 'tighten'), helper('Check my claims', 'check'), helper('Write a social post', 'social')]),
          h('p', { class: 'field-hint', text: 'Check my claims reviews the article and social post. AI sees source titles and links only. Open each source to verify it.' }),
          hand, field('Ask for changes', ask, 'For example: shorter, and start with the recipe'), changeIt]),
        ro ? null : warnings,
        h('section', { 'aria-labelledby': 'cb-photo-h' }, [h('h3', { id: 'cb-photo-h', text: 'Photo' }), picture, ro ? null : file, ro ? null : h('label', { class: 'btn-small cb-file', for: 'cb-file', text: 'Choose a photo' }), field('Describe the photo', alt, ro ? '' : 'For shoppers who can\u2019t see it. For example: Pasta with tomato sauce in a blue bowl')]),
        ro ? (post.status === 'live' && post.liveUrl ? h('p', {}, [h('a', { class: 'cb-link', href: post.liveUrl, target: '_blank', rel: 'noopener', text: 'See it on your store (opens in a new tab)' })]) : null)
          : h('section', { class: 'cb-finish' }, [checks.node, still, h('div', { class: 'cb-buttons' }, [approveButton, saveButton]), saveState, said,
            h('p', {}, [deleteButton])])]);
      if (products) products.inputs.forEach(function (i) { i.disabled = ro; });
      setByline(); setPicture(); setSources(post ? post.sources.map(function (s) { return s.url; }) : []);
      var grid = h('div', { class: 'cb-editor' }, [main, side]);
      show([h('p', { class: 'cb-back' }, [backButton]), title,
        ro ? null : h('p', { class: 'field-hint', text: 'Drafts save automatically once you enter a headline or article text. Your authorized Accessrank team can read drafts. Your approval is required to publish.' }),
        grid], title); refreshButtons();
      if (!ro) grid.addEventListener('input', function (e) {
        if (e.target === ask || e.target === file || e.target.closest('.cb-more')) return;
        if (checks.inputs.indexOf(e.target) >= 0) refreshButtons(); else touched();
      });
      if (!ro && headlines && headlines.length) headlineList(headlines);
      if (!ro && post && post.watch.length) watchList(post.watch);
    }

    return api('GET', base + q).then(function (d) {
      if (!d.enabled) return;
      data = d; home();
      var tab = document.querySelector('[data-client-blog-tab]'); if (tab) tab.hidden = false;
      if (A.portalTabs) A.portalTabs.refresh();
    }, function () { /* The rest of the portal still works without this tab. */ });
  }

  /* ================================================================== the team === */

  function initTeam(root) {
    var $ = function (s) { return root.querySelector(s); }; var base = '/api/portal/client-blog-team'; var status = $('[data-cbt-status]'); var form = $('[data-cbt-form]'); var panel = $('[data-cbt-post]'); var data = null;
    var fail = function (e) { say(status, e.message, 'error'); };
    var F = function (n) { return form.elements.namedItem(n); };
    function fill() { var c = data.on.filter(function (x) { return x.clientId === F('clientId').value; })[0]; F('brand').value = c ? c.brand : ''; F('siteUrl').value = c ? c.site : ''; F('byline').value = c ? c.byline : ''; F('about').value = c ? c.about : ''; F('monthlyLimit').value = c ? (c.monthlyLimit === null ? '' : c.monthlyLimit) : '2'; }
    function openPost(id) {
      say(status, '');
      api('GET', base + '/posts/' + id).then(function (d) {
        var p = d.post; clear(panel); panel.hidden = false; var title = h('h2', { tabindex: '-1', text: p.title }); var html = h('textarea', { rows: '8', readonly: true }); html.value = p.html; var url = h('input', { type: 'url', autocomplete: 'off' }); var said = h('p', { class: 'form-status', role: 'alert' });
        function copied(node, text) { return button('Copy', function (e) { var b = e.target; (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { b.textContent = 'Copied'; }, function () { node.focus(); if (node.select) node.select(); }); }); }
        function settle(path, body, words) { api('POST', base + '/posts/' + id + path, body).then(function (fresh) { data = fresh; panel.hidden = true; render(); say(status, words, 'success'); root.querySelector('h1').focus(); }, function (e) { say(said, e.message, 'error'); }); }
        [h('div', { class: 'portal-section-head' }, [title, button('Close', function () { panel.hidden = true; root.querySelector('h1').focus(); })]),
          h('p', { class: 'label-intro', text: 'Approved by ' + p.approvedBy + '. Author: ' + p.author + '.' + (p.error ? ' The store refused it: ' + p.error : '') }),
          h('p', { class: 'label-intro', text: 'Summary: ' + p.summary }), field('Article HTML', html), copied(html, p.html),
          h('div', { class: 'cb-team-photo' }, [h('img', { src: p.photo, alt: p.photoAlt }), h('p', { class: 'label-intro', text: 'Photo description: ' + p.photoAlt })]), p.social ? h('p', { class: 'label-intro', text: 'Social post: ' + p.social }) : null,
          p.status === 'approved' ? h('div', { class: 'cb-team-done' }, [field('Address of the post on the store', url), h('div', { class: 'cb-buttons' }, [button('Mark as live', function () { settle('/live', { url: url.value }, 'Marked as live. The client sees the link.'); }, true), button('Back to draft', function () { settle('/reopen', {}, 'Back with the client as a draft.'); })]), said]) : null
        ].forEach(function (n) { if (n) panel.appendChild(n); });
        title.focus();
      }, fail);
    }
    function render() {
      var list = clear($('[data-cbt-clients]')); $('[data-cbt-ai]').hidden = data.ai;
      if (!data.on.length) list.appendChild(h('p', { class: 'portal-empty', text: 'No client has a Blog tab yet.' }));
      data.on.forEach(function (c) {
        list.appendChild(h('div', { class: 'lc-client' }, [h('h3', { text: c.clientName }), h('p', { text: c.used + ' approved this month' + (c.monthlyLimit === null ? '' : ' of ' + c.monthlyLimit) + ', ' + plural(c.drafts, 'draft') + '. ' + (c.direct ? 'Approved posts go straight to their store.' : 'We post approved posts by hand.') }),
          c.waiting.length ? h('ul', { class: 'cb-rows' }, c.waiting.map(function (p) { var b = button('Open', function () { openPost(p.id); }); b.setAttribute('aria-label', 'Open \u201c' + p.title + '\u201d'); return h('li', {}, [h('span', {}, [h('strong', { text: p.title }), h('span', { class: 'cb-when', text: 'Approved ' + day(p.approvedAt) + ' by ' + p.approvedBy + '. Waiting to be posted.' })]), b]); })) : null,
          h('div', { class: 'cb-buttons' }, [h('a', { class: 'btn-small', href: '/portal?as=' + c.clientId + '#blog', text: 'See it as they do' }), button('Switch off', function () { if (!window.confirm('Switch off the Blog tab for ' + c.clientName + '? Their posts are kept.')) return; api('DELETE', base + '/clients/' + c.clientId).then(function (d) { data = d; render(); say(status, 'Switched off.', 'success'); }, fail); })])]));
      });
      var keep = F('clientId').value; clear(F('clientId')); data.clients.forEach(function (c) { F('clientId').appendChild(h('option', { value: c.id, text: c.name })); }); if (keep) F('clientId').value = keep; fill();
    }
    F('clientId').addEventListener('change', fill);
    form.addEventListener('submit', function (e) {
      e.preventDefault(); var v = {}; ['brand', 'siteUrl', 'byline', 'about', 'monthlyLimit'].forEach(function (n) { v[n] = F(n).value; F(n).removeAttribute('aria-invalid'); });
      api('PUT', base + '/clients/' + F('clientId').value, v).then(function (d) { data = d; render(); say(status, 'Saved. The client sees the Blog tab the next time they open the portal.', 'success'); }, function (err) { fail(err); if (err.field && F(err.field)) { F(err.field).setAttribute('aria-invalid', 'true'); F(err.field).focus(); } });
    });
    return api('GET', base).then(function (d) { data = d; render(); }, fail);
  }

  if (clientRoot) initClient(clientRoot); else initTeam(teamRoot);
})();
