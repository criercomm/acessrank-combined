/* Accessrank — approval report builder (/portal/reports), team only.
 *
 * Bundled after the other portal scripts. No framework; everything typed here or sent by the server is
 * written with textContent or as a form value, never as markup. Pictures are shrunk in the browser and kept
 * inside the draft as data, because a report must be one self-contained page.
 */
(function () {
  'use strict';

  var root = document.querySelector('[data-portal-reports]');
  if (!root) return;

  var BASE = '/api/portal/report-builder';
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
  var status = root.querySelector('[data-portal-status]');
  function setStatus(message, kind) {
    status.textContent = message || '';
    status.classList.remove('is-error', 'is-success', 'is-working');
    if (message && kind) status.classList.add(kind === 'error' ? 'is-error' : kind === 'busy' ? 'is-working' : 'is-success');
    // The message sits at the top of the page; bring it into view so a refusal near the buttons isn't missed.
    if (message && kind && kind !== 'busy' && status.scrollIntoView) status.scrollIntoView({ block: 'center' });
  }
  function fail(error) { setStatus(error.message, 'error'); }
  var whenFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles', timeZoneName: 'short' });
  function when(iso) { return iso ? whenFmt.format(new Date(iso)) : ''; }
  function host(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; } }
  var uid = 0; function nextId(p) { uid += 1; return p + '-' + uid; }

  var home = root.querySelector('[data-rep-home]');
  var editor = root.querySelector('[data-rep-editor]');
  var list = root.querySelector('[data-rep-list]');
  var empty = root.querySelector('[data-rep-empty]');
  var count = root.querySelector('[data-rep-count]');
  var clientSel = root.querySelector('[data-rep-client]');
  var newTitle = root.querySelector('[data-rep-new-title]');
  var form = root.querySelector('[data-rep-form]');
  var titleBox = root.querySelector('[data-rep-title]');
  var dateBox = root.querySelector('[data-rep-date]');
  var introBox = root.querySelector('[data-rep-intro]');
  var noticeBox = root.querySelector('[data-rep-notice]');
  var nextBox = root.querySelector('[data-rep-next]');
  var decisionsBox = root.querySelector('[data-rep-decisions]');
  var problems = root.querySelector('[data-rep-problems]');
  var confirmBox = root.querySelector('[data-rep-confirm]');
  var nutStore = root.querySelector('[data-rep-nut-store]');
  var editTitle = root.querySelector('[data-rep-edit-title]');
  var editMeta = root.querySelector('[data-rep-edit-meta]');
  var kindSel = root.querySelector('[data-rep-kind]');
  var panelsBox = root.querySelector('[data-rep-panels]');
  var panelsEmpty = root.querySelector('[data-rep-panels-empty]');
  var current = null; // the draft being edited
  var maxImage = 900 * 1024;

  /* --- list ------------------------------------------------------------------------------------------- */
  function load() {
    return api('GET', BASE).then(function (data) {
      maxImage = data.maxImageBytes || maxImage;
      var keep = clientSel.value;
      while (clientSel.options.length > 1) clientSel.remove(1);
      data.clients.forEach(function (c) { clientSel.appendChild(h('option', { value: c.id, text: c.name })); });
      clientSel.value = keep;
      clear(list);
      data.drafts.forEach(function (d) {
        var open = d.status === 'draft'
          ? h('button', { class: 'nut-open', type: 'button', text: d.title })
          : h('a', { class: 'nut-open', href: '/portal/report/' + d.reportId, text: d.title });
        if (d.status === 'draft') open.addEventListener('click', function () { openDraft(d.id).catch(fail); });
        list.appendChild(h('li', { class: 'nut-row' }, [
          open,
          h('span', { class: 'nut-row-meta', text: [d.clientName, d.status === 'draft' ? 'Draft, last saved ' + when(d.updatedAt) + ' by ' + d.updatedBy : 'Published ' + when(d.publishedAt) + ' by ' + d.updatedBy].join(' · ') }),
        ]));
      });
      empty.hidden = data.drafts.length > 0;
      count.textContent = data.drafts.length ? String(data.drafts.length) : '';
    });
  }
  root.querySelector('[data-rep-new]').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!clientSel.value) { setStatus('Choose a client first.', 'error'); clientSel.focus(); return; }
    var kind = kindSel.value === 'nutrition' ? 'nutrition' : 'status';
    var title = newTitle.value.trim() || (clientSel.options[clientSel.selectedIndex].text + (kind === 'nutrition' ? ': Ingredients and Nutrition Facts Review' : ': Accessibility Status Update and Approvals'));
    api('POST', BASE + '/drafts', { clientId: clientSel.value, title: title, data: { kind: kind } }, true).then(function (data) {
      newTitle.value = ''; setStatus('Draft started.', 'success'); show(data.draft);
    }).catch(fail);
  });

  /* --- editor: rows ------------------------------------------------------------------------------------ */
  function rowsBox(kind) { return root.querySelector('[data-rep-rows="' + kind + '"]'); }
  function addRow(kind, row) {
    var a = nextId('rep-change'); var b = nextId('rep-meaning');
    var remove = h('button', { class: 'btn-small', type: 'button', text: 'Remove' });
    var line = h('div', { class: 'rep-row', 'data-row': true }, [
      h('div', { class: 'field' }, [h('label', { for: a, text: 'Change' }), h('input', { type: 'text', id: a, maxlength: '160', value: (row && row.change) || '', 'data-change': true })]),
      h('div', { class: 'field' }, [h('label', { for: b, text: 'What it means, in plain words' }), h('textarea', { id: b, rows: '2', 'data-meaning': true })]),
      remove,
    ]);
    line.querySelector('[data-meaning]').value = (row && row.meaning) || '';
    remove.addEventListener('click', function () { line.parentNode.removeChild(line); });
    rowsBox(kind).appendChild(line);
    return line;
  }
  function readRows(kind) {
    return Array.prototype.map.call(rowsBox(kind).querySelectorAll('[data-row]'), function (line) {
      return { change: line.querySelector('[data-change]').value.trim(), meaning: line.querySelector('[data-meaning]').value.trim() };
    }).filter(function (r) { return r.change || r.meaning; });
  }
  Array.prototype.forEach.call(root.querySelectorAll('[data-rep-add-row]'), function (button) {
    button.addEventListener('click', function () { addRow(button.getAttribute('data-rep-add-row')).querySelector('input').focus(); });
  });

  /* --- editor: pictures -------------------------------------------------------------------------------- */
  // Shrinks a chosen picture so a report with several decisions stays a reasonable size.
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { reject(new Error('Choose a PNG, JPEG, WebP or GIF picture.')); return; }
      // Read as data, not a blob address: the portal only allows pictures from itself or embedded data.
      var reader = new FileReader(); var img = new Image();
      reader.onerror = function () { reject(new Error('That picture could not be read.')); };
      reader.onload = function () { img.src = reader.result; };
      img.onload = function () {
        var widths = [1400, 1100, 900, 700]; var out = '';
        for (var i = 0; i < widths.length; i += 1) {
          var scale = Math.min(1, widths[i] / img.naturalWidth);
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(img.naturalWidth * scale); canvas.height = Math.round(img.naturalHeight * scale);
          var ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          out = canvas.toDataURL('image/jpeg', 0.82);
          if (out.length * 0.75 <= maxImage) break;
        }
        if (out.length * 0.75 > maxImage) reject(new Error('That picture is too large even after shrinking. Crop it to the part that changed.')); else resolve(out);
      };
      img.onerror = function () { reject(new Error('That picture could not be read.')); };
      reader.readAsDataURL(file);
    });
  }
  function picField(label, pic, note) {
    var fileId = nextId('rep-file'); var noteId = nextId('rep-note'); var altId = nextId('rep-alt');
    var box = h('div', { class: 'rep-pic', 'data-pic': true });
    var img = h('img', { alt: '', hidden: !(pic && pic.src) });
    if (pic && pic.src) img.src = pic.src;
    var file = h('input', { type: 'file', id: fileId, accept: 'image/png,image/jpeg,image/webp,image/gif' });
    var remove = h('button', { class: 'btn-small', type: 'button', text: 'Remove picture', hidden: !(pic && pic.src) });
    var alt = h('input', { type: 'text', id: altId, maxlength: '300', value: (pic && pic.alt) || '', 'data-alt': true });
    var cap = h('input', { type: 'text', id: noteId, maxlength: '300', value: note || '', 'data-note': true });
    file.addEventListener('change', function () {
      if (!file.files[0]) return;
      shrink(file.files[0]).then(function (src) { img.src = src; img.hidden = false; remove.hidden = false; setStatus(label + ' picture added. Save the draft to keep it.', 'success'); })
        .catch(fail).then(function () { file.value = ''; });
    });
    remove.addEventListener('click', function () { img.removeAttribute('src'); img.hidden = true; remove.hidden = true; });
    [h('label', { for: fileId, text: label + ' picture' }), file, img, h('div', { class: 'row-actions' }, [remove]),
      h('label', { for: altId, text: 'Describe the picture for someone who can’t see it' }), alt,
      h('label', { for: noteId, text: 'Caption: what to look at' }), cap].forEach(function (n) { box.appendChild(n); });
    box.read = function () { return { pic: img.getAttribute('src') ? { src: img.getAttribute('src'), alt: alt.value.trim() } : null, note: cap.value.trim() }; };
    return box;
  }

  /* --- editor: decisions ------------------------------------------------------------------------------- */
  function renumber() {
    Array.prototype.forEach.call(decisionsBox.querySelectorAll('[data-decision]'), function (box, i) { box.querySelector('h4').textContent = 'Decision ' + (i + 1); });
  }
  function addDecision(x) {
    x = x || {};
    var t = nextId('rep-dt'); var w = nextId('rep-dw'); var k = nextId('rep-dk'); var o = nextId('rep-do');
    var box = h('div', { class: 'rep-decision', 'data-decision': true, 'data-key': x.key || '', 'data-source': x.source || '' });
    var remove = h('button', { class: 'btn-small', type: 'button', text: 'Remove this decision' });
    var kind = h('select', { id: k }, [h('option', { value: 'approve', text: 'Approve or request changes' }), h('option', { value: 'choice', text: 'Client picks one of several options' })]);
    kind.value = x.kind === 'choice' ? 'choice' : 'approve';
    var options = h('textarea', { id: o, rows: '3' }); options.value = (x.options || []).join('\n');
    var optField = h('div', { class: 'field', hidden: kind.value !== 'choice' }, [h('label', { for: o, text: 'Options, one per line' }), options]);
    kind.addEventListener('change', function () { optField.hidden = kind.value !== 'choice'; });
    var why = h('textarea', { id: w, rows: '4' }); why.value = x.why || '';
    var before = picField('Before', x.before, x.beforeNote); var after = picField('After', x.after, x.afterNote);
    [h('div', { class: 'rep-decision-head' }, [h('h4', { text: 'Decision' }), remove]),
      h('div', { class: 'field' }, [h('label', { for: t, text: 'What we are asking, as a short title' }), h('input', { type: 'text', id: t, maxlength: '200', value: x.title || '', 'data-title': true })]),
      h('div', { class: 'field' }, [h('label', { for: w, text: 'Why, and what changes for shoppers' }), why]),
      h('div', { class: 'field' }, [h('label', { for: k, text: 'How the client answers' }), kind]),
      optField,
      h('div', { class: 'rep-pics' }, [before, after])].forEach(function (n) { box.appendChild(n); });
    remove.addEventListener('click', function () { box.parentNode.removeChild(box); renumber(); });
    box.read = function () {
      var b = before.read(); var a = after.read();
      return { key: box.getAttribute('data-key'), source: box.getAttribute('data-source'), title: box.querySelector('[data-title]').value.trim(), why: why.value.trim(), kind: kind.value,
        options: options.value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean), before: b.pic, beforeNote: b.note, after: a.pic, afterNote: a.note };
    };
    decisionsBox.appendChild(box); renumber();
    return box;
  }
  root.querySelector('[data-rep-add-decision]').addEventListener('click', function () { addDecision().querySelector('[data-title]').focus(); });

  /* --- editor: product text the client checks ------------------------------------------------------------ */
  // The values themselves are edited in the Nutrition tab; here an operator only adds a note or removes a product.
  function addPanel(p) {
    var n = nextId('rep-pn');
    var has = [p.rows && p.rows.length ? p.rows.length + ' nutrition lines' : 'no nutrition facts', p.ingredients ? 'ingredients' : 'no ingredients', p.contains ? 'allergen line' : 'no allergen line'].join(', ');
    var note = h('textarea', { id: n, rows: '2', maxlength: '800' }); note.value = p.note || '';
    var remove = h('button', { class: 'btn-small', type: 'button', text: 'Remove' });
    var lines = [['Servings per container', p.servings], ['Serving size', p.servingSize], ['Calories', p.calories]]
      .concat((p.rows || []).map(function (r) { return [r.label, [r.amount, r.dv].filter(Boolean).join(', ')]; }))
      .concat([['Ingredients', p.ingredients], ['Contains', p.contains]]);
    var values = h('details', { class: 'rep-values' }, [h('summary', { text: 'Show the values for ' + p.product }),
      h('dl', {}, lines.reduce(function (all, l) { return all.concat([h('dt', { text: l[0] }), h('dd', { text: l[1] || '(empty)' })]); }, []))]);
    var thumb = p.image ? h('img', { class: 'rep-thumb', alt: 'Label photo for ' + p.product }) : null;
    if (thumb) thumb.src = p.image.src;
    var li = h('li', { class: 'rep-panel', 'data-panel': true }, [
      h('div', {}, [h('strong', { text: p.product }), h('span', { class: 'nut-row-meta', text: ' ' + has + (p.image ? ', label photo attached' : ', no label photo yet') }), thumb, values]),
      h('div', { class: 'field' }, [h('label', { for: n, text: 'Ask the client to check something on ' + p.product + ' (optional)' }), note]),
      remove,
    ]);
    li.read = function () { var copy = JSON.parse(JSON.stringify(p)); copy.note = note.value.trim(); return copy; };
    remove.addEventListener('click', function () { li.parentNode.removeChild(li); panelsEmpty.hidden = panelsBox.children.length > 0; });
    panelsBox.appendChild(li);
  }

  /* --- editor: open, save, preview, publish ------------------------------------------------------------- */
  function linesOf(box) { return box.value.split('\n').map(function (l) { return l.trim(); }).filter(Boolean); }
  function collect() {
    return { title: titleBox.value.trim(), data: { kind: current && current.data && current.data.kind === 'nutrition' ? 'nutrition' : 'status', date: dateBox.value, intro: introBox.value.trim(), live: readRows('live'), draft: readRows('draft'),
      decisions: Array.prototype.map.call(decisionsBox.querySelectorAll('[data-decision]'), function (b) { return b.read(); }).filter(function (d) { return d.title; }),
      panels: Array.prototype.map.call(panelsBox.querySelectorAll('[data-panel]'), function (li) { return li.read(); }),
      packs: (current && current.data && current.data.packs) || [],
      notice: linesOf(noticeBox), next: linesOf(nextBox) } };
  }
  function show(draft) {
    // Saving redraws the editor; the confirmation tick is kept while the same draft stays open.
    var keepTick = !!current && current.id === draft.id && confirmBox.checked;
    current = draft; var d = draft.data || {};
    home.hidden = true; editor.hidden = false;
    editTitle.textContent = (d.kind === 'nutrition' ? 'Nutrition and ingredient review' : 'Report') + (draft.clientName ? ' for ' + draft.clientName : '');
    editMeta.textContent = 'Draft. Last saved ' + when(draft.updatedAt) + ' by ' + draft.updatedBy + '. The client can’t see it until you publish.';
    titleBox.value = draft.title; dateBox.value = d.date || ''; introBox.value = d.intro || '';
    noticeBox.value = (d.notice || []).join('\n'); nextBox.value = (d.next || []).join('\n');
    ['live', 'draft'].forEach(function (kind) { clear(rowsBox(kind)); (d[kind] || []).forEach(function (r) { addRow(kind, r); }); });
    clear(decisionsBox); (d.decisions || []).forEach(addDecision);
    clear(panelsBox); (d.panels || []).forEach(addPanel); panelsEmpty.hidden = (d.panels || []).length > 0;
    (d.packs || []).forEach(function (k) { panelsBox.appendChild(h('li', { class: 'rep-panel' }, [h('div', {}, [h('strong', { text: k.product }), h('span', { class: 'nut-row-meta', text: ' a pack' })]), h('p', { class: 'field-hint', text: 'The report tells the client this pack shows the text for ' + k.items.join(', ') + '. Nothing separate to check.' })])); });
    clear(problems); (draft.problems || []).forEach(function (p) { problems.appendChild(h('li', { text: p })); });
    Array.prototype.forEach.call(root.querySelectorAll('[data-rep-status-only]'), function (box) { box.hidden = d.kind === 'nutrition'; });
    confirmBox.checked = keepTick;
    if (!keepTick) editTitle.focus();
  }
  function openDraft(id) { return api('GET', BASE + '/drafts/' + id).then(function (data) { show(data.draft); }); }
  function save(quiet) {
    var body = collect();
    if (!quiet) setStatus('Saving…', 'busy');
    return api('PUT', BASE + '/drafts/' + current.id, body, true).then(function (data) {
      show(data.draft);
      if (!quiet) setStatus(data.draft.problems.length ? 'Draft saved. Before publishing: ' + data.draft.problems.join(' ') : 'Draft saved.', data.draft.problems.length ? 'error' : 'success');
      return data.draft;
    });
  }
  form.addEventListener('submit', function (event) { event.preventDefault(); save().catch(fail); });
  root.querySelector('[data-rep-preview]').addEventListener('click', function () {
    // Opened before saving so the browser treats it as the click's own window, then pointed at the saved draft.
    var tab = window.open('', '_blank');
    save(true).then(function (draft) { setStatus('Draft saved. The preview opened in a new tab.', 'success'); if (tab) tab.location = '/portal/report-preview/' + draft.id; })
      .catch(function (error) { if (tab) tab.close(); fail(error); });
  });
  root.querySelector('[data-rep-publish]').addEventListener('click', function () {
    var confirmed = confirmBox.checked;
    save(true).then(function (draft) {
      if (draft.problems.length) throw new Error('Not ready to publish. ' + draft.problems.join(' '));
      if (!confirmed) { confirmBox.focus(); throw new Error('Tick the box to confirm you have previewed the report and the client should see it.'); }
      setStatus('Publishing…', 'busy');
      return api('POST', BASE + '/drafts/' + draft.id + '/publish', { confirmed: true });
    }).then(function (data) {
      current = null; editor.hidden = true; home.hidden = false;
      setStatus('Published to ' + (data.draft.clientName || 'the client') + '’s portal. Their answers will appear on the Approvals tab.', 'success');
      return load();
    }).catch(fail);
  });
  root.querySelector('[data-rep-delete]').addEventListener('click', function () {
    if (!current) return;
    if (!window.confirm('Delete this draft? This can’t be undone.')) return;
    api('DELETE', BASE + '/drafts/' + current.id).then(function () { current = null; editor.hidden = true; home.hidden = false; setStatus('Draft deleted.', 'success'); return load(); }).catch(fail);
  });
  root.querySelector('[data-rep-back]').addEventListener('click', function () { current = null; editor.hidden = true; home.hidden = false; load().catch(fail); });

  /* --- nutrition panels --------------------------------------------------------------------------------- */
  function loadStores() {
    return api('GET', '/api/portal/nutrition').then(function (data) {
      while (nutStore.options.length > 1) nutStore.remove(1);
      (data.stores || []).filter(function (s) { return s.approved > 0; }).forEach(function (s) {
        nutStore.appendChild(h('option', { value: s.store, text: host(s.store) + ' (' + s.approved + ' approved)' }));
      });
    }).catch(function () {});
  }
  root.querySelector('[data-rep-nut-add]').addEventListener('click', function () {
    if (!nutStore.value) { setStatus('Choose a store first.', 'error'); nutStore.focus(); return; }
    var store = nutStore.value;
    save(true).then(function (draft) { return api('POST', BASE + '/drafts/' + draft.id + '/nutrition', { store: store }); })
      .then(function (data) { show(data.draft); setStatus('Added the approved text for ' + data.added + ' product' + (data.added === 1 ? '' : 's') + (data.left ? '. ' + data.left + ' more did not fit; start a second report for those.' : '.') + (data.missing && data.missing.length ? ' No label photo could be fetched for: ' + data.missing.join(', ') + '.' : ' Each has its label photo.') + ' Preview to see how it reads.', 'success'); })
      .catch(fail);
  });

  root.querySelector('[data-rep-photos]').addEventListener('click', function () {
    setStatus('Getting the label photos from the store…', 'busy');
    save(true).then(function (draft) { return api('POST', BASE + '/drafts/' + draft.id + '/photos', {}); })
      .then(function (data) { show(data.draft); setStatus(data.added + ' label photo' + (data.added === 1 ? '' : 's') + ' added.' + (data.missing.length ? ' Still without a photo: ' + data.missing.join(', ') + '.' : ' Every product has its photo.'), data.missing.length ? 'error' : 'success'); })
      .catch(fail);
  });

  load().then(loadStores).catch(fail);
})();
