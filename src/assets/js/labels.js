/* Accessrank — the Labels tab in the client portal (/portal#labels) and the team's Label changes page
 * (/portal/label-changes).
 *
 * Bundled after portal.js on portal pages. No framework; everything the server or a person sends is written
 * with textContent or .value, never as markup. Both pages use the same label editor.
 */
(function () {
  'use strict';

  var A = window.Accessrank = window.Accessrank || {};
  var clientRoot = document.querySelector('[data-portal-labels]');
  var teamRoot = document.querySelector('[data-portal-label-changes]');
  if (!clientRoot && !teamRoot) return;

  /* ------------------------------------------------------------ helpers --- */

  function api(method, path, body, raw) {
    var options = { method: method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (body !== undefined) { options.headers['Content-Type'] = raw ? 'application/octet-stream' : 'application/json'; options.body = JSON.stringify(body); }
    return fetch(path, options).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (response.ok && data.ok) return data;
        var error = new Error(data.error || 'Something went wrong. Please try again.');
        error.code = data.code; error.field = data.field;
        throw error;
      });
    }, function () { throw new Error('We couldn\u2019t reach the server. Check your connection and try again.'); })
      .catch(function (error) { if (error.code === 'signed_out') window.location.assign('/client-login'); throw error; });
  }
  function h(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === null || value === undefined || value === false) return;
      if (key === 'text') node.textContent = value;
      else if (key === 'class') node.className = value;
      else node.setAttribute(key, value === true ? '' : value);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function setStatus(node, message, kind) {
    node.textContent = message || '';
    node.classList.remove('is-error', 'is-success', 'is-working');
    if (message && kind) node.classList.add(kind === 'error' ? 'is-error' : kind === 'busy' ? 'is-working' : 'is-success');
  }
  var dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
  function day(iso) { var d = new Date(iso); return isNaN(d.getTime()) ? '' : dayFmt.format(d); }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  var uid = 0;

  /** A photo from the visitor's device, made small enough to send but still easy to read. */
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader(); var img = new Image();
      var no = function () { reject(new Error('That photo could not be read. Save it as a JPEG or PNG and try again.')); };
      reader.onerror = no; img.onerror = no;
      reader.onload = function () { img.src = reader.result; };
      img.onload = function () {
        var out = ''; var sides = [2200, 1700, 1300, 1000];
        for (var i = 0; i < sides.length; i++) {
          var scale = Math.min(1, sides[i] / Math.max(img.naturalWidth, img.naturalHeight));
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          var ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          out = canvas.toDataURL('image/jpeg', 0.86);
          if (out.length * 0.75 < 2.5 * 1024 * 1024) break;
        }
        resolve(out);
      };
      reader.readAsDataURL(file);
    });
  }

  /* ------------------------------------------------------- the label editor --- */

  function amountText(r) { return !r || r.amount === null || r.amount === undefined ? '' : (r.lessThan ? '<' : '') + r.amount + r.unit; }
  function percentText(r) { return !r || r.dailyValue === null || r.dailyValue === undefined ? '' : r.dailyValue + '%'; }
  function same(a, b) { return String(a).replace(/\s+/g, ' ').trim() === String(b).replace(/\s+/g, ' ').trim(); }
  /** "150mg", "<1 g", "less than 5mg" or "150" (then the line's usual unit). */
  function parseAmount(text, unit) {
    var t = String(text).replace(/,/g, '').trim(); if (!t) return { amount: null, unit: unit, lessThan: false };
    var m = /^(<|less than)?\s*(\d+(?:\.\d+)?|\.\d+)\s*(g|mg|mcg|\u00b5g|ug)?$/i.exec(t);
    if (!m) return null;
    var u = (m[3] || unit).toLowerCase(); return { amount: Number(m[2]), unit: u === '\u00b5g' || u === 'ug' ? 'mcg' : u, lessThan: !!m[1] };
  }
  function parsePercent(text) {
    var t = String(text).replace(/%/g, '').trim(); if (!t) return { value: null };
    return /^\d+(\.\d+)?$/.test(t) ? { value: Number(t) } : null;
  }

  /**
   * The editable label: servings, the nutrition table, vitamins and minerals, ingredients and allergens.
   * `base` is the label as it stands, `start` what to fill the boxes with. Every box that differs from the
   * base is highlighted, and changes() lists them in words.
   */
  function editor(options) {
    var base = options.base; var start = options.start || base; var defs = options.nutrients;
    var fields = []; var rows = []; var id = 'label-' + (++uid);
    var of = function (c, key) { return c.nutrients.filter(function (r) { return r.key === key; })[0]; };

    function track(input, name, was) {
      var f = { input: input, name: name, was: was };
      input.disabled = !!options.disabled;
      input.addEventListener('input', function () { mark(f); input.removeAttribute('aria-invalid'); if (options.onChange) options.onChange(); });
      mark(f); fields.push(f); return input;
    }
    function mark(f) { f.input.classList.toggle('is-changed', !same(f.input.value, f.was)); }
    function box(name, value, was, label) { var i = h('input', { type: 'text', autocomplete: 'off', 'aria-label': label || null }); i.value = value === null || value === undefined ? '' : value; return track(i, name, was === null || was === undefined ? '' : String(was)); }
    function area(name, value, was, short) { var a = h('textarea', { rows: short ? '2' : '4', class: short ? 'label-short' : null }); a.value = value || ''; return track(a, name, was || ''); }
    function labelled(text, control, wide) { return h('label', { class: wide ? 'label-field' : null }, [text, control]); }

    function row(def) {
      var now = of(start, def.key); var was = of(base, def.key);
      var amount = box(def.label + ' amount', amountText(now), amountText(was), def.label + ' amount');
      var needsPercent = def.hasDailyValue || percentText(now) || percentText(was);
      var percent = needsPercent ? box(def.label + ' % Daily Value', percentText(now), percentText(was), def.label + ' percent daily value') : null;
      rows.push({ def: def, amount: amount, percent: percent });
      return h('tr', {}, [h('th', { scope: 'row', class: def.indent ? 'is-' + def.indent : def.micro ? 'is-0' : null, text: def.label }), h('td', {}, [amount]), h('td', {}, percent ? [percent] : [])]);
    }
    function table(caption, first, list) {
      var body = h('tbody', {}, list.map(row));
      return { body: body, node: h('table', { class: 'label-facts' }, [h('caption', { class: 'visually-hidden', text: caption }), h('thead', {}, [h('tr', {}, [h('th', { scope: 'col', text: first }), h('th', { scope: 'col', text: 'Amount' }), h('th', { scope: 'col', text: '% DV' })])]), body]) };
    }
    var here = defs.filter(function (d) { return of(start, d.key) || of(base, d.key); });

    var servings = box('Servings', start.servingsPerContainer, base.servingsPerContainer);
    var size = box('Serving size', start.servingSize, base.servingSize);
    var calories = box('Calories', start.calories, base.calories);
    var main = table('Nutrition facts for ' + options.product, 'Per serving', here.filter(function (d) { return !d.micro; }));
    var micro = table('Vitamins and minerals in ' + options.product, 'Vitamins, minerals', here.filter(function (d) { return d.micro; }));
    var ingredients = area('Ingredients', start.ingredients, base.ingredients);
    var contains = area('Contains', start.contains, base.contains, true);

    var adder = null;
    if (!options.disabled) {
      var fill = function (select) {
        clear(select); select.appendChild(h('option', { value: '', text: 'Add a line\u2026' }));
        defs.forEach(function (d) { if (!rows.some(function (r) { return r.def.key === d.key; })) select.appendChild(h('option', { value: d.key, text: d.label })); });
      };
      var pick = h('select', { 'aria-label': 'Add a nutrient the new label lists' }); fill(pick);
      pick.addEventListener('change', function () {
        var def = defs.filter(function (d) { return d.key === pick.value; })[0]; if (!def) return;
        (def.micro ? micro : main).body.appendChild(row(def)); fill(pick);
        rows[rows.length - 1].amount.focus();
        if (options.onChange) options.onChange();
      });
      adder = h('div', { class: 'label-field' }, [pick]);
    }

    return {
      cols: [
        h('div', { class: 'label-col' }, [h('div', { class: 'label-top' }, [labelled('Servings', servings), labelled('Serving size', size), labelled('Calories', calories)]), main.node]),
        h('div', { class: 'label-col' }, [micro.node, adder, labelled('Ingredients', ingredients, true), labelled('Contains (allergens)', contains, true)])
      ],
      changes: function () {
        return fields.filter(function (f) { return !same(f.input.value, f.was); }).map(function (f) {
          var long = f.input.tagName === 'TEXTAREA';
          return long ? f.name : f.name + ', ' + (f.was ? f.was : 'empty') + ' to ' + (f.input.value.trim() || 'empty');
        });
      },
      /** The label as typed. Throws an error with the box to fix when something isn't a number. A line with both boxes empty is taken off the label. */
      read: function () {
        var bad = function (input, message) { input.setAttribute('aria-invalid', 'true'); var e = new Error(message); e.input = input; return e; };
        var cal = calories.value.trim();
        if (cal && !/^\d+$/.test(cal)) throw bad(calories, 'Calories should be a whole number.');
        var nutrients = [];
        rows.forEach(function (r) {
          var a = parseAmount(r.amount.value, (of(base, r.def.key) || r.def).unit); var p = r.percent ? parsePercent(r.percent.value) : { value: null };
          if (!a) throw bad(r.amount, r.def.label + ': write the amount as a number and a unit, like 150mg.');
          if (!p) throw bad(r.percent, r.def.label + ': write the % Daily Value as a number, like 7%.');
          if (a.amount === null && p.value === null) return;
          nutrients.push({ key: r.def.key, amount: a.amount, unit: a.unit, lessThan: a.lessThan, dailyValue: p.value });
        });
        return { servingsPerContainer: servings.value, servingSize: size.value, calories: cal ? Number(cal) : null, nutrients: nutrients, ingredients: ingredients.value, contains: contains.value };
      }
    };
  }

  /* ------------------------------------------------------------ the client --- */

  function initClient(root) {
    var as = /^[0-9a-f-]{36}$/i.test(new URLSearchParams(location.search).get('as') || '') ? new URLSearchParams(location.search).get('as') : null;
    var q = function (extra) { var p = new URLSearchParams(extra || {}); if (as) p.set('as', as); var s = p.toString(); return s ? '?' + s : ''; };
    var list = root.querySelector('[data-label-list]'); var status = root.querySelector('[data-label-status]');
    var data = null; var open = null; var work = {}; // work: what the client has typed or added, kept while a label is closed
    var STATE = { live: 'Live', approved: 'Approved', review: 'In review', check: 'Please check' };

    function photoBlock(label, item, readOnly) {
      var img = h('img', { alt: (item && item.photo ? 'New label for ' : 'Label on file for ') + label.product });
      var words = h('p', { text: item && item.photo ? 'New label photo' : 'Label on file' });
      img.addEventListener('error', function () { img.hidden = true; words.textContent = 'We don\u2019t have a photo of this label.'; });
      img.src = label.change ? '/api/portal/labels/changes/' + label.change.id + '/photo' + q() : item && item.photo ? item.photo : '/api/portal/labels/photo' + q({ key: label.key });
      if (label.change) { img.alt = 'New label for ' + label.product; words.textContent = 'New label photo'; }
      var block = h('div', { class: 'label-photo' }, [img, words]);
      if (readOnly) return block;
      var id = 'label-photo-' + (++uid);
      var input = h('input', { type: 'file', accept: 'image/*', id: id, class: 'visually-hidden' });
      var button = h('label', { class: 'btn-small', for: id, text: item.photo ? 'Choose a different photo' : 'Add new label photo' });
      input.addEventListener('change', function () {
        if (!input.files[0]) return;
        shrink(input.files[0]).then(function (src) {
          item.photo = src; img.hidden = false; img.src = src; img.alt = 'New label for ' + label.product; words.textContent = 'New label photo'; button.textContent = 'Choose a different photo'; item.refresh();
        }, function (e) { item.say(e.message); }).then(function () { input.value = ''; });
      });
      block.appendChild(input); block.appendChild(button);
      return block;
    }

    function waitingBody(label) {
      var form = editor({ product: label.product, base: label.content, start: label.change.content, nutrients: data.nutrients, disabled: true });
      var back = h('button', { class: 'btn-small', type: 'button', text: 'Take it back' });
      back.addEventListener('click', function () {
        back.disabled = true;
        api('POST', '/api/portal/labels/changes/' + label.change.id + '/withdraw', {}).then(function (d) { apply(d); setStatus(status, 'Taken back. ' + label.product + ' is as it was.', 'success'); focusOn(label.key); },
          function (e) { back.disabled = false; setStatus(status, e.message, 'error'); });
      });
      return h('div', { class: 'label-body' }, [
        h('div', { class: 'label-edit' }, [photoBlock(label, null, true)].concat(form.cols)),
        h('div', { class: 'label-actions' }, [h('p', { class: 'label-summary', text: 'Sent ' + day(label.change.sentAt) + ' by ' + label.change.sentBy + ', ' + plural(label.change.changes.length, 'change') + '. We\u2019re checking it against your new label. Your store hasn\u2019t changed yet.' }), data.readOnly ? null : h('div', { class: 'label-buttons' }, [back])])
      ]);
    }

    function editBody(label) {
      var item = work[label.key];
      if (!item) {
        item = work[label.key] = { photo: null };
        item.form = editor({ product: label.product, base: label.content, start: label.sentBack, nutrients: data.nutrients, disabled: data.readOnly, onChange: function () { item.refresh(); } });
      }
      var summary = h('p', { class: 'label-summary', role: 'status' });
      var undo = h('button', { class: 'btn-small', type: 'button', text: 'Undo changes' });
      var send = h('button', { class: 'btn-small btn-small--brand', type: 'button', text: 'Send for review' });
      item.say = function (message) { summary.textContent = message; summary.classList.add('is-error'); };
      item.refresh = function () {
        var changes = item.form.changes(); summary.classList.remove('is-error');
        item.dirty = changes.length > 0 || !!item.photo;
        summary.textContent = !changes.length ? (item.photo ? 'Photo added. Now change the numbers to match it.' : 'No changes yet.')
          : plural(changes.length, 'change') + ': ' + changes.join('; ') + '.' + (item.photo ? '' : ' Add a photo of the new label to send ' + (changes.length === 1 ? 'it.' : 'them.'));
        undo.hidden = !item.dirty; send.disabled = !changes.length || !item.photo;
      };
      undo.addEventListener('click', function () { delete work[label.key]; if (label.sentBack) label.sentBack = null; render(); focusOn(label.key); });
      send.addEventListener('click', function () {
        var content; try { content = item.form.read(); } catch (e) { item.say(e.message); if (e.input) e.input.focus(); return; }
        send.disabled = true; undo.disabled = true; summary.classList.remove('is-error'); summary.textContent = 'Sending\u2026';
        api('POST', '/api/portal/labels/changes', { key: label.key, content: content, photo: item.photo }, true).then(function (d) {
          delete work[label.key]; apply(d);
          setStatus(status, 'Sent. We\u2019ll check ' + label.product + ' against your new label. Its status here changes to Live once it\u2019s on your store.', 'success');
          focusOn(label.key);
        }, function (e) { send.disabled = false; undo.disabled = false; item.say(e.message); });
      });
      item.refresh();
      return h('div', { class: 'label-body' }, [
        label.question ? h('p', { class: 'label-ask' }, [h('strong', { text: 'Please check: ' }), label.question]) : null,
        h('div', { class: 'label-edit' }, [photoBlock(label, item, data.readOnly)].concat(item.form.cols)),
        data.readOnly ? null : h('div', { class: 'label-actions' }, [summary, h('div', { class: 'label-buttons' }, [undo, send])])
      ]);
    }

    function packBody(label) {
      return h('div', { class: 'label-body' }, [h('p', { class: 'label-ask', text: 'This pack shows the labels below. Change one and the pack changes too.' }), h('ul', { class: 'label-pack' }, label.pack.map(function (p) {
        if (!p.here) return h('li', { class: 'label-ask', text: p.product + ' (not ready yet)' });
        var b = h('button', { type: 'button', text: p.product });
        b.addEventListener('click', function () { open = p.key; render(); focusOn(p.key); });
        return h('li', {}, [b]);
      }))]);
    }

    function focusOn(key) { var i = data.labels.map(function (l) { return l.key; }).indexOf(key); var b = list.querySelectorAll('.label-toggle')[i]; if (b) b.focus(); }

    function render() {
      clear(list);
      data.labels.forEach(function (label) {
        var isOpen = open === label.key; var id = 'label-body-' + (++uid);
        var toggle = h('button', { class: 'label-toggle', type: 'button', 'aria-expanded': isOpen ? 'true' : 'false', 'aria-controls': isOpen ? id : null }, [
          h('span', { class: 'label-name', text: label.product }), h('span', { class: 'label-state label-state--' + label.status, text: STATE[label.status] }),
          h('span', { class: 'label-when', text: label.updatedAt ? (label.status === 'review' ? 'Sent ' : 'Updated ') + day(label.updatedAt) : '' })]);
        toggle.addEventListener('click', function () { open = isOpen ? null : label.key; render(); focusOn(label.key); });
        var li = h('li', { class: 'label-item' }, [h('h3', {}, [toggle])]);
        if (isOpen) { var body = label.pack ? packBody(label) : label.change ? waitingBody(label) : editBody(label); body.id = id; li.appendChild(body); }
        list.appendChild(li);
      });
      root.querySelector('[data-label-empty]').hidden = data.labels.length > 0;
      var a = data.allowance;
      root.querySelector('[data-label-allowance]').textContent = a.limit === null ? '' : a.used + ' of ' + a.limit + ' label changes used in ' + a.month;
      if (A.portalTabs) A.portalTabs.count('labels', data.labels.filter(function (l) { return l.status === 'check'; }).length, 'to check');
    }
    function apply(d) { data.labels = d.labels; if (d.allowance) data.allowance = d.allowance; render(); }

    window.addEventListener('beforeunload', function (e) { if (Object.keys(work).some(function (k) { return work[k].dirty; })) { e.preventDefault(); e.returnValue = ''; } });

    return api('GET', '/api/portal/labels' + q()).then(function (d) {
      if (!d.enabled) return;
      data = d; render();
      var tab = document.querySelector('[data-labels-tab]'); if (tab) tab.hidden = false;
      if (d.readOnly) root.querySelector('[data-label-intro]').textContent = 'The client edits these labels here. You\u2019re viewing them as the team, so they\u2019re read-only.';
      if (A.portalTabs) A.portalTabs.refresh();
    }, function () { /* The rest of the portal still works without this tab. */ });
  }

  /* -------------------------------------------------------------- the team --- */

  function initTeam(root) {
    var $ = function (s) { return root.querySelector(s); };
    var status = $('[data-lc-status]'); var data = null;
    var lists = $('[data-lc-lists]'); var review = $('[data-lc-review]'); var setup = $('[data-lc-setup]');
    var DONE = { approved: 'Approved', returned: 'Sent back', withdrawn: 'Taken back by the client' };
    var host = function (url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; } };
    var fail = function (e) { setStatus(status, e.message, 'error'); };

    function changeTable(changes) {
      return h('table', { class: 'lc-changes' }, [h('caption', { class: 'visually-hidden', text: 'What the client changed' }), h('thead', {}, [h('tr', {}, [h('th', { scope: 'col', text: 'Changed' }), h('th', { scope: 'col', text: 'Was' }), h('th', { scope: 'col', text: 'Now' })])]),
        h('tbody', {}, changes.map(function (c) { return h('tr', {}, [h('th', { scope: 'row', text: c.label }), h('td', { text: c.from || 'Not on the label' }), h('td', { text: c.to || 'Removed' })]); }))]);
    }
    function showLists() { review.hidden = true; lists.hidden = false; }

    function openChange(id) {
      setStatus(status, '');
      api('GET', '/api/portal/label-review/changes/' + id).then(function (d) {
        var c = d.change; var body = $('[data-lc-body]'); clear(body);
        $('[data-lc-title]').textContent = c.product + ', ' + c.clientName;
        var img = h('img', { alt: 'The new label the client sent for ' + c.product, src: '/api/portal/label-review/changes/' + c.id + '/photo' });
        var form = editor({ product: c.product, base: c.before, start: c.content, nutrients: d.nutrients });
        var tick = h('input', { type: 'checkbox', id: 'lc-tick' });
        var note = h('textarea', { id: 'lc-note', rows: '2', maxlength: '500', 'aria-describedby': 'lc-note-hint' });
        var reply = h('textarea', { id: 'lc-reply', rows: '2', maxlength: '500', 'aria-describedby': 'lc-reply-hint' });
        var approve = h('button', { class: 'btn-small btn-small--brand', type: 'button', text: 'Approve' });
        var back = h('button', { class: 'btn-small', type: 'button', text: 'Send back' });
        var said = h('p', { class: 'form-status', role: 'alert' });
        function settle(path, payload, words) {
          approve.disabled = back.disabled = true; setStatus(said, '');
          api('POST', '/api/portal/label-review/changes/' + c.id + path, payload).then(function (fresh) { data = fresh; render(); showLists(); setStatus(status, words, 'success'); root.querySelector('h1').focus(); },
            function (e) { approve.disabled = back.disabled = false; setStatus(said, e.message, 'error'); var at = { confirmed: tick, note: note, reply: reply }[e.field]; if (at) at.focus(); });
        }
        approve.addEventListener('click', function () {
          var content; try { content = form.read(); } catch (e) { setStatus(said, e.message, 'error'); if (e.input) e.input.focus(); return; }
          settle('/approve', { confirmed: tick.checked, content: content, note: note.value }, c.product + ' approved. Send it to the store from the Nutrition tab, under \u201cSend approved labels to the store\u201d.');
        });
        back.addEventListener('click', function () { settle('/return', { reply: reply.value }, 'Sent back to ' + c.clientName + '. They\u2019ll see your message on the label.'); });
        var warnings = (c.movedOn ? ['Our team changed this label after the client opened it. Approving replaces that with what you see here.'] : [])
          .concat(c.doubts.map(function (x) { return x.label + ': ' + x.note; })).concat(c.flags);
        body.appendChild(h('p', { class: 'label-intro', text: 'Sent ' + day(c.sentAt) + ' by ' + c.sentBy + ' (' + c.sentEmail + ').' }));
        body.appendChild(h('div', { class: 'lc-pair' }, [img, h('div', {}, [
          changeTable(c.changes),
          warnings.length ? h('ul', { class: 'lc-warn', 'aria-label': 'Check these first' }, warnings.map(function (w) { return h('li', { text: w }); })) : null,
          h('div', { class: 'label-edit' }, form.cols),
          h('div', { class: 'lc-decide' }, [
            h('label', { class: 'nut-confirm', for: 'lc-tick' }, [tick, h('span', { text: 'I compared every number, the ingredients and the allergens with the photo.' })]),
            h('div', { class: 'field' }, [h('label', { for: 'lc-note', text: 'Note (only if a number still doesn\u2019t add up)' }), note, h('p', { class: 'field-hint', id: 'lc-note-hint', text: 'Name the line and say why the label really reads that way.' })]),
            h('div', { class: 'row-actions' }, [approve])
          ]),
          h('div', { class: 'lc-decide' }, [
            h('div', { class: 'field' }, [h('label', { for: 'lc-reply', text: 'Or send it back with what to fix' }), reply, h('p', { class: 'field-hint', id: 'lc-reply-hint', text: 'The client sees this on the label, with their numbers still filled in.' })]),
            h('div', { class: 'row-actions' }, [back]), said
          ])
        ])]));
        lists.hidden = true; review.hidden = false; $('[data-lc-title]').focus();
      }, fail);
    }

    function clientBlock(c) {
      var a = c.allowance;
      var pick = h('select', { id: 'lc-q-label-' + c.clientId }, c.labels.map(function (l) { return h('option', { value: l.key, text: l.product + (l.question ? ' (asked)' : l.status === 'review' ? ' (change waiting)' : '') }); }));
      var text = h('input', { type: 'text', id: 'lc-q-text-' + c.clientId, maxlength: '500' });
      var ask = h('button', { class: 'btn-small', type: 'submit', text: 'Save question' });
      var fill = function () { var l = c.labels.filter(function (x) { return x.key === pick.value; })[0]; text.value = l ? l.question : ''; };
      pick.addEventListener('change', fill); fill();
      var form = h('form', { class: 'lc-ask' }, [h('div', { class: 'field' }, [h('label', { for: pick.id, text: 'Label' }), pick]), h('div', { class: 'field' }, [h('label', { for: text.id, text: 'Your question (empty to clear it)' }), text]), ask]);
      form.addEventListener('submit', function (e) { e.preventDefault(); api('POST', '/api/portal/label-review/questions', { clientId: c.clientId, key: pick.value, question: text.value }).then(function (d) { data = d; render(); setStatus(status, text.value.trim() ? 'Question saved. ' + c.clientName + ' sees \u201cPlease check\u201d on that label.' : 'Question cleared.', 'success'); }, fail); });
      var edit = h('button', { class: 'btn-small', type: 'button', text: 'Change store or limit', 'aria-label': 'Change store or limit for ' + c.clientName });
      edit.addEventListener('click', function () { setup.elements.clientId.value = c.clientId; fillSetup(); setup.elements.store.focus(); });
      var off = h('button', { class: 'btn-small btn-small--danger', type: 'button', text: 'Switch off', 'aria-label': 'Switch off the Labels tab for ' + c.clientName });
      off.addEventListener('click', function () {
        if (off.dataset.sure !== '1') { off.dataset.sure = '1'; off.textContent = 'Yes, switch it off'; off.classList.add('btn-small--confirm'); return; }
        api('DELETE', '/api/portal/label-review/clients/' + c.clientId).then(function (d) { data = d; render(); setStatus(status, 'The Labels tab is off for ' + c.clientName + '.', 'success'); }, fail);
      });
      return h('div', { class: 'lc-client' }, [
        h('h3', { text: c.clientName }),
        h('p', { text: host(c.store) + ' \u00b7 ' + plural(c.labels.length, 'label') + ' \u00b7 ' + (a.limit === null ? plural(a.used, 'label change') + ' in ' + a.month + ', no limit' : a.used + ' of ' + a.limit + ' label changes used in ' + a.month) + (a.used ? ' (' + plural(a.edits, 'edit') + ', ' + plural(a.added, 'new product') + ')' : '') }),
        h('div', { class: 'row-actions' }, [h('a', { class: 'btn-small', href: '/portal?as=' + encodeURIComponent(c.clientId) + '#labels', text: 'See it as the client' }), edit, off]),
        c.labels.length ? h('details', {}, [h('summary', { text: 'Ask about a label' }), form]) : null,
        c.recent.length ? h('details', {}, [h('summary', { text: 'Recent changes' }), h('ul', { class: 'lc-recent' }, c.recent.map(function (r) { return h('li', { text: r.product + ': ' + DONE[r.status] + ' ' + day(r.decidedAt) + (r.status === 'withdrawn' ? '' : ' by ' + r.decidedBy) + ' (' + r.changes.map(function (x) { return x.label; }).join(', ') + ')' }); }))]) : null
      ]);
    }

    function fillSetup() { var on = data.on.filter(function (c) { return c.clientId === setup.elements.clientId.value; })[0]; if (on) setup.elements.store.value = on.store; setup.elements.monthlyLimit.value = on && on.monthlyLimit !== null ? on.monthlyLimit : ''; }

    function render() {
      var waiting = $('[data-lc-waiting]'); clear(waiting);
      data.waiting.forEach(function (c) {
        var b = h('button', { class: 'nut-open', type: 'button', text: c.product }); b.addEventListener('click', function () { openChange(c.id); });
        waiting.appendChild(h('li', { class: 'nut-row' }, [b, h('span', { class: 'nut-row-meta', text: c.clientName + ' \u00b7 sent ' + day(c.sentAt) + ' \u00b7 ' + c.changes.map(function (x) { return x.label; }).slice(0, 4).join(', ') + (c.changes.length > 4 ? ' and ' + (c.changes.length - 4) + ' more' : '') })]));
      });
      $('[data-lc-none]').hidden = data.waiting.length > 0; $('[data-lc-count]').textContent = data.waiting.length ? String(data.waiting.length) : '';
      var box = $('[data-lc-clients]'); clear(box);
      data.on.forEach(function (c) { box.appendChild(clientBlock(c)); });
      if (!data.on.length) box.appendChild(h('p', { class: 'portal-empty', text: 'No client has it yet. Switch it on below.' }));
      var keep = setup.elements.clientId.value;
      clear(setup.elements.clientId); data.clients.forEach(function (c) { setup.elements.clientId.appendChild(h('option', { value: c.id, text: c.name })); });
      clear(setup.elements.store); data.stores.forEach(function (s) { setup.elements.store.appendChild(h('option', { value: s.store, text: host(s.store) + ' (' + s.approved + ' approved)' })); });
      if (keep) setup.elements.clientId.value = keep; fillSetup();
    }
    setup.elements.clientId.addEventListener('change', fillSetup);
    setup.addEventListener('submit', function (e) {
      e.preventDefault();
      api('PUT', '/api/portal/label-review/clients/' + setup.elements.clientId.value, { store: setup.elements.store.value, monthlyLimit: setup.elements.monthlyLimit.value }).then(function (d) { data = d; render(); setStatus(status, 'Saved. The client sees the Labels tab the next time they open their portal.', 'success'); },
        function (err) { fail(err); if (err.field && setup.elements[err.field]) setup.elements[err.field].focus(); });
    });
    $('[data-lc-close]').addEventListener('click', function () { showLists(); root.querySelector('h1').focus(); });
    return api('GET', '/api/portal/label-review').then(function (d) { data = d; render(); }, fail);
  }

  A.labels = { ready: clientRoot ? initClient(clientRoot) : initTeam(teamRoot) };
}());
