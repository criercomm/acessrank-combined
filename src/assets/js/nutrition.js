/* Accessrank — nutrition panels (/portal/nutrition), team only.
 *
 * Bundled after portal.js, social.js and walk.js on portal pages. No framework; everything the server or a
 * store sends back is written with textContent or as a form value, never as markup.
 */
(function () {
  'use strict';

  var root = document.querySelector('[data-portal-nutrition]');
  if (!root) return;

  function api(method, path, body) {
    var options = { method: method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (body !== undefined) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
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
  }
  var whenFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles', timeZoneName: 'short' });
  function when(iso) { return iso ? whenFmt.format(new Date(iso)) : ''; }
  function host(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; } }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }

  var BASE = '/api/portal/nutrition';
  var STATUS = { pending: 'To review', approved: 'Approved', rejected: 'Rejected', set_aside: 'Set aside' };
  var CHECK = { ok: 'Checks out', doubt: 'Check this', unverified: 'Confirm by eye' };

  var form = root.querySelector('[data-nut-form]');
  var startBtn = root.querySelector('[data-nut-start]');
  var list = root.querySelector('[data-nut-list]');
  var empty = root.querySelector('[data-nut-empty]');
  var count = root.querySelector('[data-nut-count]');
  var storeFilter = root.querySelector('[data-nut-filter-store]');
  var statusFilter = root.querySelector('[data-nut-filter-status]');
  var review = root.querySelector('[data-nut-review]');
  var reviewTitle = root.querySelector('[data-nut-review-title]');
  var reviewMeta = root.querySelector('[data-nut-review-meta]');
  var photoBox = root.querySelector('[data-nut-photo]');
  var fields = root.querySelector('[data-nut-fields]');
  var productsBox = root.querySelector('[data-nut-products]');
  var productsList = root.querySelector('[data-nut-products-list]');
  var productsCount = root.querySelector('[data-nut-products-count]');
  var productsHint = root.querySelector('[data-nut-products-hint]');
  var PIECE = { approved: 'Approved', pending: 'To review', conflict: 'Two approved sources disagree', missing: 'Missing' };
  var openedRead = false; // "Read a store's photos" was opened by the page, not by a person
  var nutrients = []; var open = null; var dirty = false; var poll = null; var lastOpener = null;

  /* ------------------------------------------------------------ the list --- */
  function load() {
    var q = [];
    if (storeFilter.value) q.push('store=' + encodeURIComponent(storeFilter.value));
    if (statusFilter.value) q.push('status=' + encodeURIComponent(statusFilter.value));
    return api('GET', BASE + (q.length ? '?' + q.join('&') : '')).then(function (data) {
      nutrients = data.nutrients;
      var chosen = storeFilter.value;
      clear(storeFilter);
      storeFilter.appendChild(h('option', { value: '', text: 'Choose a store' }));
      data.stores.forEach(function (s) {
        storeFilter.appendChild(h('option', { value: s.store, text: host(s.store) + ' (' + s.pending + ' to review, ' + s.approved + ' approved)' }));
      });
      storeFilter.value = chosen;
      // With no store chosen the page has nothing to check, so the way to start one is open in front of you.
      var readPart = root.querySelector('[data-nut-more="read"]');
      if (!chosen) { readPart.open = true; openedRead = true; } else if (openedRead && pick.hidden) { readPart.open = false; openedRead = false; }
      fillBatchStores(data.stores);
      clear(list);
      data.panels.forEach(function (p) {
        var what = [p.hasNutrition ? p.counts.ok + ' checked, ' + p.counts.doubt + ' doubtful, ' + p.counts.unverified + ' by eye' : 'no nutrition facts', p.hasIngredients ? 'ingredients' : 'no ingredients'].join(' · ');
        var who = p.status === 'pending' ? (p.editedBy ? 'edited by ' + p.editedBy : '') : STATUS[p.status].toLowerCase() + ' by ' + p.reviewedBy + ', ' + when(p.reviewedAt);
        var button = h('button', { type: 'button', class: 'nut-open', text: p.product + (p.source !== 'photo' ? ', ' + p.label : p.position > 1 ? ', photo ' + p.position : '') });
        button.addEventListener('click', function () { lastOpener = button; show(p.id); });
        list.appendChild(h('li', { class: 'nut-row' }, [
          h('span', { class: 'nut-status nut-status--' + p.status, text: STATUS[p.status] }),
          button,
          h('span', { class: 'nut-row-meta', text: [host(p.store), what, who, p.sentAt ? (p.sentHow === 'file' ? 'in a batch file ' : 'sent to the store ') + when(p.sentAt) : ''].filter(Boolean).join(' · ') }),
        ]));
      });
      empty.hidden = data.panels.length > 0;
      empty.textContent = data.stores.length ? 'No panels match these filters.' : 'No panels yet. Read a store’s photos to find some.';
      if (!data.stores.length) openMore('read');
      count.textContent = data.panels.length ? '(' + data.panels.length + ')' : '';
      var running = data.scans.filter(function (s) { return s.status === 'running'; })[0];
      if (running && !poll) watch(running);
      return loadProducts().then(function () { return data; });
    });
  }
  /* --- by product: each product's pieces and where they come from ------------------------------------- */
  function pieceLine(name, piece, none) {
    var line = h('li', { class: 'nut-piece nut-piece--' + piece.state }, [h('span', { class: 'nut-piece-name', text: name + ': ' }), h('strong', { text: piece.state === 'missing' && none ? none : PIECE[piece.state] })]);
    piece.from.forEach(function (f, i) {
      var b = h('button', { type: 'button', class: 'nut-open nut-source', text: f.label, 'aria-label': name + ', ' + f.label + ': open to review' });
      b.addEventListener('click', function () { lastOpener = b; show(f.id); });
      line.appendChild(document.createTextNode(i ? ', ' : ' · from '));
      line.appendChild(b);
    });
    return line;
  }
  function productRow(p, n, all) {
    var selId = 'nut-add-source-' + n;
    var source = h('select', { id: selId }, [h('option', { value: 'page', text: 'copied from the product page' }), h('option', { value: 'typed', text: 'typed in from the packaging or the client' })]);
    var add = h('button', { type: 'button', class: 'btn-small', text: 'Add text' , 'aria-label': 'Add text for ' + p.product });
    add.addEventListener('click', function () {
      api('POST', BASE + '/panels', { like: p.likeId, source: source.value }).then(function (data) {
        lastOpener = add; setStatus('Empty text added for ' + p.product + '. Fill it in, save, then approve it.', 'success');
        return load().then(function () { render(data.panel, true); });
      }).catch(fail);
    });
    var name = h('div', { class: 'nut-product-name' }, [p.productUrl ? h('a', { href: p.productUrl, target: '_blank', rel: 'noopener', text: p.product }) : h('strong', { text: p.product }), p.productUrl ? h('span', { class: 'visually-hidden', text: ' (opens the product page in a new tab)' }) : null]);
    if (p.pack) {
      // A pack shows its items' panels; its own photos are set aside.
      var undo = h('button', { type: 'button', class: 'btn-small', text: 'Stop treating as a pack', 'aria-label': 'Stop treating ' + p.product + ' as a pack' });
      undo.addEventListener('click', function () { (p.likeId ? api('DELETE', BASE + '/packs/' + p.likeId) : api('POST', BASE + '/packs/remove', { store: p.store, key: p.key })).then(function () { setStatus(p.product + ' is no longer a pack. Its own photos count again.', 'success'); return load(); }).catch(fail); });
      if (p.pack.same) undo.textContent = 'Give it its own label';
      if (p.pack.same) undo.setAttribute('aria-label', 'Give ' + p.product + ' its own label');
      return h('li', { class: 'nut-product' }, [name,
        h('p', { class: 'nut-pack-line', text: p.pack.same
          ? 'Uses the same label as ' + p.pack.items[0].product + '. Nothing to check here: approve that label once and this page shows it too.'
          : 'A pack of ' + p.pack.items.length + ' labels. Its page shows each one’s panel.' + (p.pack.setAside ? ' Its own ' + plural(p.pack.setAside, 'photo') + (p.pack.setAside === 1 ? ' is' : ' are') + ' set aside.' : '') }),
        h('ul', { class: 'nut-pieces' }, p.pack.items.map(function (it) { return h('li', { class: 'nut-piece nut-piece--' + it.state }, [h('span', { class: 'nut-piece-name', text: it.product + ': ' }), h('strong', { text: 'nutrition facts ' + PIECE[it.state].toLowerCase() })]); })),
        h('div', { class: 'nut-add-text' }, [undo])]);
    }
    // Several photos for one product: review them together as one product.
    var reviewBtn = null;
    if (p.review || p.canAssemble) {
      reviewBtn = h('button', { type: 'button', class: 'btn-small btn-small--brand', text: p.review ? 'Open the product review' : 'Review all its photos together', 'aria-label': (p.review ? 'Open the product review for ' : 'Review all the photos together for ') + p.product });
      reviewBtn.addEventListener('click', function () {
        api('POST', BASE + '/products/assemble', { like: p.likeId }).then(function (data) { lastOpener = reviewBtn; queueMode = false; skipBtn.hidden = true; render(data.panel, true); }).catch(fail);
      });
    }
    var packBox = null;
    if (p.suggest) {
      // Several nutrition panels on one product usually means a pack: offer to point it at the products inside.
      var boxes = [];
      var others = (all || []).filter(function (o) { return o.key !== p.key && !o.pack; });
      var matched = {}; p.suggest.forEach(function (sg) { if (sg.match) matched[sg.match.key] = true; });
      var choices = h('fieldset', { class: 'nut-pack-choices' }, [h('legend', { text: 'Products in this pack' })].concat(others.map(function (o, i) {
        var id = 'nut-pack-' + n + '-' + i; var box = h('input', { type: 'checkbox', id: id, value: o.likeId }); box.checked = !!matched[o.key]; boxes.push(box);
        return h('div', { class: 'nut-pack-choice' }, [box, h('label', { for: id, text: o.product })]);
      })));
      var savePack = h('button', { type: 'button', class: 'btn-small btn-small--brand', text: 'Save as a pack', 'aria-label': 'Save ' + p.product + ' as a pack of the ticked products' });
      savePack.addEventListener('click', function () {
        var items = boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.value; });
        api('PUT', BASE + '/packs', { like: p.likeId, items: items }).then(function () { setStatus(p.product + ' is now a pack of ' + items.length + ' products. Its own photos are set aside.', 'success'); return load(); }).catch(fail);
      });
      packBox = h('details', { class: 'nut-pack' }, [
        h('summary', { text: 'This product has ' + p.suggest.length + ' nutrition panels. Is it a pack?' }),
        h('p', { class: 'field-hint', text: 'If it holds products the store also sells singly, tick them. The pack’s page will then show each product’s panel, each panel is reviewed once, and these photos are set aside. Nothing is linked until you save.' }),
        h('ul', { class: 'nut-pieces' }, p.suggest.map(function (sg) {
          return h('li', { text: sg.label + ': ' + (sg.match ? 'the same values as ' + sg.match.product : sg.near ? 'close to ' + sg.near.product + ', but ' + sg.near.differs.join(', ') + (sg.near.differs.length === 1 ? ' differs' : ' differ') + '. Compare the two before linking.' : 'no other product has these values.') });
        })),
        others.length ? choices : h('p', { class: 'field-hint', text: 'This store has no other products with panels yet.' }),
        others.length ? savePack : null,
      ]);
    }
    return h('li', { class: 'nut-product' }, [
      h('div', { class: 'nut-product-name' }, [p.productUrl ? h('a', { href: p.productUrl, target: '_blank', rel: 'noopener', text: p.product }) : h('strong', { text: p.product }), p.productUrl ? h('span', { class: 'visually-hidden', text: ' (opens the product page in a new tab)' }) : null]),
      h('ul', { class: 'nut-pieces' }, [pieceLine('Nutrition facts', p.nutrition), pieceLine('Ingredients', p.ingredients), pieceLine('Allergen line', p.contains, 'None held')]),
      p.usedOn && p.usedOn.length ? h('p', { class: 'nut-pack-line', text: 'Also shown on: ' + p.usedOn.join('; ') + '.' }) : null,
      packBox,
      reviewBtn ? h('div', { class: 'nut-add-text' }, [reviewBtn]) : null,
      h('div', { class: 'nut-add-text' }, [h('label', { for: selId, text: 'Add text for this product,' }), source, add]),
    ]);
  }
  var sortBtn = root.querySelector('[data-nut-sort]');
  if (sortBtn) sortBtn.addEventListener('click', function () {
    if (!storeFilter.value) return;
    setStatus('Sorting the photos by the label each one carries…', 'busy');
    api('POST', BASE + '/products/sort', { store: storeFilter.value }).then(function (data) {
      var s = data.sorted; var did = [];
      if (s.moved) did.push(plural(s.moved, 'photo') + ' moved to the product whose label ' + (s.moved === 1 ? 'it carries' : 'they carry'));
      if (s.parts) did.push(plural(s.parts, 'photo') + ' kept as a pack’s own ' + (s.parts === 1 ? 'label' : 'labels'));
      if (s.same) did.push(plural(s.same, 'listing') + ' now ' + (s.same === 1 ? 'uses' : 'use') + ' another listing’s label, so that label is checked once');
      if (s.packs.length) did.push('set up as packs: ' + s.packs.join('; '));
      if (s.reviews) did.push(plural(s.reviews, 'product review') + ' prepared');
      setStatus(did.length ? 'Sorted: ' + did.join('; ') + '.' : 'Nothing to move. Either every photo is already with its label, or the names on the labels haven’t been read yet (read the photos again to get them).', did.length ? 'success' : 'busy');
      return load();
    }).catch(fail);
  });
  function loadProducts() {
    if (!storeFilter.value) { productsBox.hidden = true; productsHint.hidden = false; labels = []; updateQueue(); return Promise.resolve(); }
    return api('GET', BASE + '/products?store=' + encodeURIComponent(storeFilter.value)).then(function (data) {
      clear(productsList);
      data.products.forEach(function (p, n) { productsList.appendChild(productRow(p, n, data.products)); });
      var gaps = data.products.filter(function (p) { return p.pack ? !p.pack.complete : p.nutrition.state !== 'approved' || p.ingredients.state !== 'approved'; }).length;
      var own = data.products.filter(function (p) { return !p.pack; });
      productsCount.textContent = data.products.length ? plural(own.length, 'label') + ' to check, shown on ' + plural(data.products.length, 'product page') + '. Pages that use another page’s label come last.' : '';
      productsBox.hidden = !data.products.length; productsHint.hidden = data.products.length > 0;
      // The queue: labels with a prepared review first, a pack's own labels last.
      labels = data.products.filter(function (p) { return !p.pack; }).map(function (p, i) { return { p: p, i: i }; })
        .sort(function (a, b) { return rank(a.p) - rank(b.p) || a.i - b.i; }).map(function (x) { return x.p; });
      updateQueue();
    });
  }

  /* --- the queue: one label at a time ------------------------------------------------------------------- */
  var queueBox = root.querySelector('[data-nut-queue]');
  var queueProgress = root.querySelector('[data-nut-queue-progress]');
  var queueNext = root.querySelector('[data-nut-queue-next]');
  var skipBtn = root.querySelector('[data-nut-skip]');
  var labels = []; var skipped = {}; var queueMode = false; var currentKey = null;
  function rank(p) { return p.isPart ? 2 : (p.review || p.canAssemble) ? 0 : 1; }
  function states(p) { return [p.nutrition.state, p.ingredients.state, p.contains.state]; }
  // Checked: something is approved and nothing is still waiting. Nothing held at all (every reading rejected) needs no check.
  function isChecked(p) { var st = states(p); return st.indexOf('approved') >= 0 && st.indexOf('pending') < 0 && st.indexOf('conflict') < 0; }
  function isWaiting(p) { var st = states(p); return st.indexOf('pending') >= 0 || st.indexOf('conflict') >= 0; }
  function waiting() { return labels.filter(isWaiting); }
  function updateQueue() {
    queueBox.hidden = !storeFilter.value;
    if (!storeFilter.value) return;
    var left = waiting(); var done = labels.filter(isChecked).length;
    if (!labels.length) { queueProgress.textContent = 'Nothing has been read for this store yet. Open “Read a store’s photos” below.'; queueNext.hidden = true; return; }
    queueNext.hidden = !left.length || (queueMode && !!open); // while a label is open, its own buttons move you on
    queueProgress.textContent = left.length
      ? done + ' of ' + labels.length + ' labels checked. ' + left.length + ' to go.'
      : 'Every label for this store is checked (' + done + ' of ' + labels.length + '). Next: open “Send approved labels to the store” below.';
    queueNext.textContent = done || open ? 'Check the next label' : 'Start checking';
  }
  function openNext() {
    if (dirty && open && !window.confirm('You have changes that aren’t saved. Leave them?')) return;
    var left = waiting();
    var pool = left.filter(function (p) { return !skipped[p.key] && p.key !== currentKey; });
    if (!pool.length && left.length) { skipped = {}; pool = left.filter(function (p) { return p.key !== currentKey; }); if (!pool.length) pool = left; }
    if (!pool.length) { queueMode = false; review.hidden = true; open = null; dirty = false; skipBtn.hidden = true; updateQueue(); root.querySelector('#nut-queue-heading').focus(); return; }
    var p = pool[0];
    var wait = [p.nutrition, p.ingredients, p.contains].filter(function (x) { return x.state === 'pending' || x.state === 'conflict'; })[0];
    var load1 = (p.review || p.canAssemble) ? api('POST', BASE + '/products/assemble', { like: p.likeId }) : api('GET', BASE + '/panels/' + wait.from[0].id);
    load1.then(function (data) {
      queueMode = true; currentKey = p.key; lastOpener = queueNext;
      render(data.panel, true);
      var n = labels.filter(isChecked).length + 1;
      reviewMeta.textContent = 'Label ' + Math.min(n, labels.length) + ' of ' + labels.length + ' · ' + reviewMeta.textContent;
      skipBtn.hidden = false; updateQueue();
    }).catch(function (error) { skipped[p.key] = true; fail(error); });
  }
  queueNext.addEventListener('click', openNext);
  skipBtn.addEventListener('click', function () { if (currentKey) skipped[currentKey] = true; openNext(); });

  /* --- the folded-away parts of the page ---------------------------------------------------------------- */
  function openMore(name) { var d = root.querySelector('[data-nut-more="' + name + '"]'); if (d) d.open = true; return d; }
  // A link to a heading inside a folded part opens that part first.
  root.addEventListener('click', function (event) {
    var a = event.target.closest ? event.target.closest('a[href^="#"]') : null; if (!a) return;
    var target = document.getElementById(a.getAttribute('href').slice(1)); if (!target) return;
    for (var el = target; el && el !== root; el = el.parentNode) if (el.tagName === 'DETAILS') el.open = true;
    if (target.focus) window.setTimeout(function () { target.focus(); }, 0);
  });
  function remember(store) { try { window.localStorage.setItem('nut-store', store); } catch (e) { /* the page works without it */ } }
  function remembered() { try { return window.localStorage.getItem('nut-store') || ''; } catch (e) { return ''; } }

  /* --- batches: send every approved panel for one store ------------------------------------------------ */
  var batchStore = root.querySelector('[data-nut-batch-store]');
  var batchBody = root.querySelector('[data-nut-batch-body]');
  var batchList = root.querySelector('[data-nut-batch-list]');
  var batchSummary = root.querySelector('[data-nut-batch-summary]');
  var batchHint = root.querySelector('[data-nut-batch-hint]');
  var batchSend = root.querySelector('[data-nut-batch-send]');
  var batchFile = root.querySelector('[data-nut-batch-file]');
  var batchOnly = root.querySelector('[data-nut-batch-only]');
  function fillBatchStores(stores) {
    var keep = batchStore.value;
    while (batchStore.options.length > 1) batchStore.remove(1);
    stores.filter(function (s) { return s.approved > 0; }).forEach(function (s) {
      batchStore.appendChild(h('option', { value: s.store, text: host(s.store) + ' (' + s.approved + ' approved)' }));
    });
    batchStore.value = keep;
    if (batchStore.value !== keep) { batchStore.value = ''; batchBody.hidden = true; }
  }
  function batchLine(p, result) {
    var parts = p.pack ? 'pack of ' + p.items.map(function (it) { return it.product; }).join(', ') : [p.hasNutrition ? 'nutrition facts' : null, p.hasIngredients ? 'ingredients' : null].filter(Boolean).join(' and ');
    var state = result ? (result.ok ? 'Sent just now' : 'Not sent: ' + result.error)
      : p.problems.length ? 'Held back: ' + p.problems.join(' ')
        : p.sentAt ? (p.sentHow === 'file' ? 'In a batch file ' : 'Sent to the store ') + when(p.sentAt) : 'Not sent yet';
    return h('li', { class: 'nut-batch-item' }, [
      h('span', { class: 'nut-batch-name', text: p.product }),
      h('span', { class: 'portal-meta', text: (parts ? parts + ' · ' : '') + state }),
    ]);
  }
  function checkBatch() {
    if (!batchStore.value) { setStatus('Choose a store first.', 'error'); batchStore.focus(); return Promise.resolve(); }
    return api('GET', BASE + '/batch?store=' + encodeURIComponent(batchStore.value)).then(function (data) {
      clear(batchList);
      data.products.forEach(function (p) { batchList.appendChild(batchLine(p)); });
      var held = data.products.length - data.ready;
      batchSummary.textContent = plural(data.ready, 'product') + ' ready to send' + (held ? ', ' + held + ' held back' : '') + '.';
      batchSend.disabled = !data.canSend || !data.ready;
      batchFile.disabled = !data.ready;
      batchHint.textContent = data.canSend ? 'Sending changes the store’s products straight away.' : 'We don’t have access to write to this store, so “Send to the store” is off. Download the batch file instead.';
      batchBody.hidden = false;
    });
  }
  function runBatch(how) {
    setStatus(how === 'store' ? 'Sending to the store…' : 'Preparing the batch file…', 'busy');
    batchSend.disabled = true; batchFile.disabled = true;
    api('POST', BASE + '/batch', { store: batchStore.value, how: how, only: batchOnly.checked ? 'new' : 'all' }).then(function (data) {
      if (data.file) {
        var blob = new Blob([JSON.stringify(data.file, null, 2)], { type: 'application/json' });
        var link = h('a', { href: URL.createObjectURL(blob), download: 'Nutrition Batch ' + host(batchStore.value) + '.json' });
        document.body.appendChild(link); link.click(); document.body.removeChild(link);
        setTimeout(function () { URL.revokeObjectURL(link.href); }, 2000);
      }
      var failed = data.results.filter(function (r) { return !r.ok; });
      setStatus((how === 'store' ? plural(data.sent, 'product') + ' sent to the store' : 'Batch file downloaded with ' + plural(data.sent, 'product'))
        + (failed.length ? '; ' + failed.length + ' failed: ' + failed.map(function (r) { return r.product + ' (' + r.error + ')'; }).join('; ') : '')
        + '. The panels are still approved here.', failed.length ? 'error' : 'success');
      return load().then(checkBatch);
    }).catch(function (error) { fail(error); return checkBatch(); });
  }
  root.querySelector('[data-nut-batch-check]').addEventListener('click', function () { checkBatch().catch(fail); });
  batchStore.addEventListener('change', function () { batchBody.hidden = true; });
  batchSend.addEventListener('click', function () { runBatch('store'); });
  batchFile.addEventListener('click', function () { runBatch('file'); });

  storeFilter.addEventListener('change', function () { remember(storeFilter.value); skipped = {}; currentKey = null; if (batchStore && storeFilter.value) { batchStore.value = storeFilter.value; batchBody.hidden = true; } load().catch(fail); });
  statusFilter.addEventListener('change', function () { load().catch(fail); });
  function fail(error) { setStatus(error.message, 'error'); }
  /** After a read, move to the store that was read, so its labels are on screen and not behind the store list. */
  function showStore(url) {
    return load().then(function (data) {
      var s = data.stores.filter(function (x) { return host(x.store) === host(url); })[0];
      if (!s || storeFilter.value === s.store) return;
      storeFilter.value = s.store; remember(s.store); skipped = {}; currentKey = null;
      return load();
    }).catch(fail);
  }

  /* ------------------------------------------------------------- scanning --- */
  function watch(scan) {
    startBtn.disabled = true;
    var misses = 0;
    var tick = function () {
      api('GET', BASE + '/scans/' + scan.id + '?began=' + encodeURIComponent(scan.startedAt)).then(function (data) {
        var s = data.scan;
        misses = 0;
        if (s.status === 'running' && s.chosen) {
          setStatus('Reading the chosen photos: ' + s.done + ' of ' + s.total + ' done' + (s.productName ? ' (now ' + s.productName + ')' : '') + '.' + (s.aiError ? ' ' + s.aiError + ' The free reader is carrying on alone.' : ''), s.aiError ? 'error' : 'busy');
          poll = setTimeout(tick, 3000);
          return;
        }
        if (s.status === 'running') {
          setStatus('Reading ' + host(s.url) + ': ' + (s.products ? 'product ' + Math.min(s.productsDone + 1, s.products) + ' of ' + s.products + (s.productName ? ' (' + s.productName + ')' : '') + ', ' + plural(s.done, 'photo') + ' looked at, ' : 'getting the product list, ') + plural(s.found, 'panel') + ' found so far.', 'busy');
          poll = setTimeout(tick, 3000);
          return;
        }
        poll = null; startBtn.disabled = false;
        if (s.status === 'failed') { setStatus('The scan of ' + host(s.url) + ' stopped: ' + (s.error || 'unknown error') + '.', 'error'); return; }
        if (s.chosen) {
          setStatus('Finished: ' + plural(s.total, 'photo') + ' read, ' + s.saved + ' saved to review' + (s.kept ? ', ' + s.kept + ' left alone because ' + (s.kept === 1 ? 'it was' : 'they were') + ' already edited or reviewed' : '') + '.'
            + (s.unread.length ? ' Nothing could be read from: ' + s.unread.join('; ') + '.' : '') + (s.aiError ? ' ' + s.aiError + ' Those photos were read by the free reader only.' : '') + (s.aiEmpty ? ' Claude returned nothing for ' + plural(s.aiEmpty, 'photo') + '; those are from the free reader only.' : '')
            + (s.reviews ? ' ' + plural(s.reviews, 'product') + ' with more than one label photo ' + (s.reviews === 1 ? 'has' : 'have') + ' been put together as one review each: open them under “By product”.' : '')
            + (s.moved ? ' ' + plural(s.moved, 'photo') + ' on pack pages ' + (s.moved === 1 ? 'was' : 'were') + ' moved to the product whose label ' + (s.moved === 1 ? 'it carries' : 'they carry') + '.' : '')
            + (s.parts ? ' ' + plural(s.parts, 'photo') + ' ' + (s.parts === 1 ? 'is' : 'are') + ' a pack’s own ' + (s.parts === 1 ? 'label' : 'labels') + ' (a different size from the product sold on its own) and ' + (s.parts === 1 ? 'is' : 'are') + ' listed under the pack’s name.' : '')
            + (s.same ? ' ' + plural(s.same, 'listing') + ' ' + (s.same === 1 ? 'uses' : 'use') + ' another listing’s label, so that label is checked once.' : '')
            + (s.packs && s.packs.length ? ' Set up as packs: ' + s.packs.join('; ') + '.' : ''), s.unread.length || s.aiError || s.aiEmpty ? 'error' : 'success');
          showStore(s.url);
          return;
        }
        var none = s.productsWithout.length ? ' No panel was found for ' + plural(s.productsWithout.length, 'product') + ': ' + s.productsWithout.slice(0, 12).join(', ') + (s.productsWithout.length > 12 ? ' and more' : '') + '.' : '';
        var early = s.stopped ? ' It stopped early because ' + s.stopped + ', after ' + s.productsDone + ' of ' + plural(s.products, 'product') + '. Run it again to carry on: panels already found are kept.' : '';
        setStatus('Finished ' + host(s.url) + ': ' + plural(s.found, 'panel') + ' found across ' + plural(s.productsDone, 'product') + ' (' + plural(s.total, 'photo') + ' looked at of ' + s.photos + '). ' + s.saved + ' saved to review' + (s.kept ? ', ' + s.kept + ' already edited or reviewed and left as they were' : '') + '.' + (s.noProductsFound ? ' We couldn’t find a product list or a sitemap on this site, so only the home page was read. Enter its product pages one at a time.' : s.pageOnly ? ' Only that one page was read. Enter the site’s home page to go through every product.' : s.platform === 'woocommerce' ? ' (A WooCommerce store: read from its product list.)' : s.platform === 'sitemap' ? ' (Product pages found through the site’s sitemap.)' : '') + none + early, 'success');
        showStore(s.url);
      }).catch(function (error) {
        // The site runs on more than one server and only the one doing the scan knows about it, so a
        // "not here" answer usually means the question reached the other one. Keep asking for two minutes.
        misses += 1;
        if (error.code === 'restarted') { poll = null; startBtn.disabled = false; fail(error); openMore('read'); load().catch(function () {}); return; }
        if (misses < 40) { poll = setTimeout(tick, 3000); return; }
        poll = null; startBtn.disabled = false; fail(error);
      });
    };
    tick();
  }
  /* ------------------------------------------------- choosing the photos --- */
  var findBtn = root.querySelector('[data-nut-find]');
  var pick = root.querySelector('[data-nut-pick]');
  var pickList = root.querySelector('[data-nut-pick-list]');
  var pickSummary = root.querySelector('[data-nut-pick-summary]');
  var pickCount = root.querySelector('[data-nut-pick-count]');
  var pickRead = root.querySelector('[data-nut-pick-read]');
  var found = null; var findPoll = null;
  function countTicked() {
    var n = pickList.querySelectorAll('input[type=checkbox]:checked').length;
    pickCount.textContent = n ? plural(n, 'photo') + ' ticked' : 'Nothing ticked yet';
    pickRead.disabled = !n;
  }
  function photoItem(ph, productTitle) {
    var what = ph.facts && ph.ingredients ? 'nutrition facts and ingredients' : ph.facts ? 'nutrition facts' : ph.ingredients ? 'ingredients' : '';
    var box = h('input', { type: 'checkbox', value: String(ph.n), checked: ph.picked, 'aria-label': productTitle + (ph.fromPage ? ', image on the page, not in the photo gallery' : ', photo ' + ph.position) + (what ? ' (looks like ' + what + ')' : '') });
    box.addEventListener('change', countTicked);
    var img = h('img', { src: BASE + '/finds/' + found.id + '/photos/' + ph.n, alt: '', loading: 'lazy', width: '150', height: '150' });
    return h('li', { class: 'nut-pick-photo' + (ph.picked ? ' nut-pick-photo--marked' : '') }, [h('label', {}, [img, h('span', { class: 'nut-pick-cap' }, [box, h('span', { text: (ph.fromPage ? 'On the page' : 'Photo ' + ph.position) + (what ? ': ' + what : '') })])])]);
  }
  function showFound(find) {
    found = find;
    clear(pickList);
    var byN = {}; find.photos.forEach(function (ph) { byN[ph.n] = ph; });
    var marked = find.photos.filter(function (ph) { return ph.picked; }).length;
    var withNone = [];
    find.products.forEach(function (p) {
      var photos = p.photos.map(function (n) { return byN[n]; });
      var mine = photos.filter(function (ph) { return ph.picked; });
      var rest = photos.filter(function (ph) { return !ph.picked; });
      if (!mine.length) withNone.push(p.title);
      var block = h('div', { class: 'nut-pick-product' }, [h('h3', { class: 'nut-sub', text: p.title })]);
      if (mine.length) block.appendChild(h('ul', { class: 'nut-list nut-pick-row' }, mine.map(function (ph) { return photoItem(ph, p.title); })));
      else block.appendChild(h('p', { class: 'field-hint', text: 'No label photo was spotted for this product.' }));
      if (rest.length) {
        // The other photos load only when asked for, so a big store doesn't fetch hundreds of pictures at once.
        var more = h('details', { class: 'nut-pick-more' }, [h('summary', { text: 'Show the other ' + plural(rest.length, 'photo') })]);
        more.addEventListener('toggle', function () {
          if (!more.open || more.querySelector('ul')) return;
          more.appendChild(h('ul', { class: 'nut-list nut-pick-row' }, rest.map(function (ph) { return photoItem(ph, p.title); })));
        });
        block.appendChild(more);
      }
      pickList.appendChild(block);
    });
    var how = find.ai ? 'Claude looked at ' + plural(find.photos.length, 'photo') + ' across ' + plural(find.products.length, 'product') + ' on ' + host(find.store) + ' and marked ' + (marked === 1 ? '1 as a label.' : marked + ' as labels.')
      : plural(find.photos.length, 'photo') + ' listed across ' + plural(find.products.length, 'product') + ' on ' + host(find.store) + '. ' + (marked ? marked + ' marked from ' + (marked === 1 ? 'its' : 'their') + ' file name.' : 'None could be marked from the file names.') + ' Claude is not set up on this server, so open each product and tick its label photos.';
    if (find.aiError) how += ' ' + find.aiError + ' The photos it did not get to are marked from their file names only.';
    if (find.capped) how += ' The store has more photos than one list holds; give one product at a time for the rest.';
    if (find.fromPages) how += ' ' + find.fromPages + ' of them' + (find.fromPages === 1 ? ' is' : ' are') + ' not in a photo gallery: ' + (find.fromPages === 1 ? 'it was' : 'they were') + ' found in the product pages, where a tab or pop-up shows the label.';
    if (find.pagesRefused) how += ' The store stopped answering while its product pages were being read, so labels kept outside the photo galleries may be missing. Try again later.';
    if (withNone.length && find.ai) how += ' No label was spotted for ' + plural(withNone.length, 'product') + '.';
    pickSummary.textContent = how + ' Untick anything that is not a label, tick any that were missed, then read them. A product can have two: one for the nutrition facts and one for the ingredients.';
    pick.hidden = false;
    countTicked();
    root.querySelector('#nut-pick-heading').focus();
  }
  function watchFind(find) {
    findBtn.disabled = true;
    var misses = 0;
    var tick = function () {
      api('GET', BASE + '/finds/' + find.id + '?began=' + encodeURIComponent(find.startedAt)).then(function (data) {
        misses = 0;
        var f = data.find;
        if (f.status === 'running') {
          setStatus(f.stage === 'pages' ? 'Reading the product pages for labels kept outside the photo gallery: ' + f.done + ' of ' + f.total + '…' : f.stage === 'looking' ? 'Looking for labels: ' + f.done + ' of ' + plural(f.total, 'photo') + ' looked at…' : 'Listing the photos on ' + host(f.url) + (f.total ? ': ' + f.total + ' so far' : '') + '…', 'busy');
          findPoll = setTimeout(tick, 2000);
          return;
        }
        findPoll = null; findBtn.disabled = false;
        if (f.status === 'failed') { setStatus('The photos on ' + host(f.url) + ' could not be listed: ' + (f.error || 'unknown error') + '.', 'error'); return; }
        if (!f.photos.length) { setStatus('No product photos were found on ' + host(f.url) + '. Check the address, or give the address of one product page.', 'error'); return; }
        setStatus('The photos are listed below. Choose the labels, then read them.', 'success');
        showFound(f);
      }).catch(function (error) {
        misses += 1;
        if (error.code === 'restarted') { findPoll = null; findBtn.disabled = false; fail(error); return; }
        if (misses < 40) { findPoll = setTimeout(tick, 3000); return; }
        findPoll = null; findBtn.disabled = false; fail(error);
      });
    };
    tick();
  }
  findBtn.addEventListener('click', function () {
    if (!form.elements.url.value.trim()) { setStatus("Enter the store's address.", 'error'); form.elements.url.focus(); return; }
    setStatus('Starting…', 'busy');
    pick.hidden = true;
    api('POST', BASE + '/finds', { url: form.elements.url.value, product: form.elements.product.value }).then(function (data) {
      watchFind(data.find);
    }).catch(function (error) {
      fail(error);
      var field = error.field && form.elements[error.field];
      if (field) field.focus();
    });
  });
  root.querySelector('[data-nut-ai-check]').addEventListener('click', function () {
    setStatus('Asking Claude…', 'busy');
    api('POST', BASE + '/ai-check', {}).then(function (data) {
      var c = data.check;
      if (!c.models.length) { setStatus('Claude is not set up on this server (no API key).', 'error'); return; }
      var bad = c.models.filter(function (m) { return !m.ok; });
      setStatus(c.models.map(function (m) {
        return 'For ' + m.use + ' (' + m.model + '): ' + (m.ok ? 'answered in ' + (m.ms / 1000).toFixed(1) + ' seconds' : 'failed' + (m.status ? ' with ' + m.status : '') + ', ' + m.error) + '.';
      }).join(' ') + (c.off ? ' Claude is switched off by a setting.' : '')
        + (bad.length && c.key ? ' The key stored on the server: kind ' + c.key.kind + ', ' + c.key.length + ' characters' + (c.key.tidied ? ', with stray spaces or quotes around it (ignored)' : '') + (c.key.spaces ? ', with a space or line break inside it' : '') + '; sent as ' + c.sentAs + '.' : ''), bad.length || c.off ? 'error' : 'success');
    }).catch(fail);
  });
  root.querySelector('[data-nut-pick-close]').addEventListener('click', function () { pick.hidden = true; findBtn.focus(); });
  pickRead.addEventListener('click', function () {
    var ticked = Array.prototype.map.call(pickList.querySelectorAll('input[type=checkbox]:checked'), function (b) { return Number(b.value); });
    if (!ticked.length || !found) return;
    setStatus('Starting…', 'busy');
    api('POST', BASE + '/scans', { find: found.id, photos: ticked }).then(function (data) {
      pick.hidden = true;
      watch(data.scan);
      status.scrollIntoView({ block: 'center' });
    }).catch(fail);
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    setStatus('Starting…', 'busy');
    api('POST', BASE + '/scans', { url: form.elements.url.value, product: form.elements.product.value }).then(function (data) {
      watch(data.scan);
    }).catch(function (error) {
      fail(error);
      var field = error.field && form.elements[error.field];
      if (field) field.focus();
    });
  });

  /* --------------------------------------------------------------- review --- */
  function show(id) {
    if (dirty && open && !window.confirm('You have changes that aren’t saved. Leave them?')) return;
    api('GET', BASE + '/panels/' + id).then(function (data) { queueMode = false; skipBtn.hidden = true; render(data.panel, true); }).catch(fail);
  }
  function close() {
    review.hidden = true; open = null; dirty = false; queueMode = false; skipBtn.hidden = true; currentKey = null; updateQueue();
    if (lastOpener && document.contains(lastOpener)) lastOpener.focus();
  }
  root.querySelector('[data-nut-close]').addEventListener('click', close);

  function collect() {
    var c = { servingSize: fields.querySelector('[data-f="servingSize"]').value, servingsPerContainer: fields.querySelector('[data-f="servingsPerContainer"]').value, calories: fields.querySelector('[data-f="calories"]').value, nutrients: [], ingredients: fields.querySelector('[data-f="ingredients"]').value, contains: fields.querySelector('[data-f="contains"]').value };
    Array.prototype.forEach.call(fields.querySelectorAll('[data-nutrient]'), function (tr) {
      c.nutrients.push({ key: tr.getAttribute('data-nutrient'), amount: tr.querySelector('[data-n="amount"]').value, unit: tr.querySelector('[data-n="unit"]').value, lessThan: tr.querySelector('[data-n="lessThan"]').checked, dailyValue: tr.querySelector('[data-n="dailyValue"]').value });
    });
    return c;
  }
  function save() {
    return api('PUT', BASE + '/panels/' + open.id, { content: collect(), note: fields.querySelector('[data-f="note"]').value }).then(function (data) {
      dirty = false; render(data.panel, false); return data.panel;
    });
  }
  function act(action, body, done) {
    return api('POST', BASE + '/panels/' + open.id + '/' + action, body || {}).then(function (data) {
      dirty = false; render(data.panel, false);
      var advance = queueMode && (action === 'approve' || action === 'reject');
      setStatus(advance ? done.replace(/\..*$/, '.') + ' Here is the next label.' : done, 'success');
      return load().then(function () { if (advance) { currentKey = null; openNext(); } }, fail);
    });
  }

  function nutrientRow(row, locked) {
    var def = nutrients.filter(function (n) { return n.key === row.key; })[0] || { label: row.key, indent: 0 };
    var unit = h('select', { 'data-n': 'unit', 'aria-label': def.label + ', unit', disabled: locked }, ['g', 'mg', 'mcg'].map(function (u) { return h('option', { value: u, text: u }); }));
    unit.value = row.unit;
    var less = h('input', { type: 'checkbox', 'data-n': 'lessThan', disabled: locked });
    less.checked = !!row.lessThan;
    var remove = locked ? null : h('button', { type: 'button', class: 'btn-small', text: 'Remove', 'aria-label': 'Remove ' + def.label });
    var tr = h('tr', { 'data-nutrient': row.key }, [
      h('th', { scope: 'row', class: 'nut-i' + (def.indent || 0), text: def.label }),
      h('td', {}, [h('div', { class: 'nut-amount' }, [
        h('input', { type: 'text', inputmode: 'decimal', 'data-n': 'amount', 'aria-label': def.label + ', amount', value: row.amount === null || row.amount === undefined ? '' : String(row.amount), disabled: locked }),
        h('label', { class: 'nut-less' }, [less, h('span', { text: 'less than', 'aria-hidden': 'true' }), h('span', { class: 'visually-hidden', text: def.label + ' is less than this amount' })]),
      ])]),
      h('td', {}, [unit]),
      h('td', {}, [h('input', { type: 'text', inputmode: 'numeric', 'data-n': 'dailyValue', 'aria-label': def.label + ', percent daily value', value: row.dailyValue === null || row.dailyValue === undefined ? '' : String(row.dailyValue), disabled: locked })]),
      h('td', { class: 'nut-check nut-check--' + (row.check || 'unverified') }, [h('strong', { text: CHECK[row.check || 'unverified'] }), row.note ? ' · ' + row.note : '']),
      h('td', {}, [remove]),
    ]);
    if (remove) remove.addEventListener('click', function () { tr.parentNode.removeChild(tr); touched(); refreshAdd(); });
    return tr;
  }
  var addSelect = null;
  function refreshAdd() {
    if (!addSelect) return;
    var have = Array.prototype.map.call(fields.querySelectorAll('[data-nutrient]'), function (tr) { return tr.getAttribute('data-nutrient'); });
    clear(addSelect);
    nutrients.filter(function (n) { return have.indexOf(n.key) < 0; }).forEach(function (n) { addSelect.appendChild(h('option', { value: n.key, text: n.label })); });
    addSelect.parentNode.parentNode.hidden = !addSelect.options.length;
  }
  function touched() {
    dirty = true;
    var note = fields.querySelector('[data-nut-unsaved]');
    if (note) note.hidden = false;
  }

  function render(panel, moveFocus) {
    open = panel; dirty = false;
    var locked = panel.status !== 'pending';
    var c = panel.content; var k = panel.checks;
    var fromPhoto = panel.source === 'photo'; var whole = panel.source === 'assembled';
    reviewTitle.textContent = panel.product + (!fromPhoto ? ', ' + panel.label : panel.position > 1 ? ', photo ' + panel.position : '');
    reviewMeta.textContent = [STATUS[panel.status] + (locked ? ' by ' + panel.reviewedBy + ', ' + when(panel.reviewedAt) : ''), host(panel.store), fromPhoto ? (panel.readers === 2 ? 'read by Claude and the free reader' : 'read by the free reader only, confidence ' + panel.ocrConfidence + '%') + (panel.labelName ? ', label says “' + panel.labelName + '”' : '') : whole ? 'all of this product’s photos, reviewed as one' + (panel.agree && (panel.agree.nutrition || panel.agree.ingredients) ? ' (' + [panel.agree.nutrition ? plural(panel.agree.nutrition, 'other photo') + ' gave the same nutrition values' : null, panel.agree.ingredients ? plural(panel.agree.ingredients, 'other photo') + ' gave the same ingredients' : null].filter(Boolean).join(', ') + '; still compare with one photo)' : '') : 'entered by hand, not read from a photo', panel.editedBy ? 'last edited by ' + panel.editedBy : 'not edited yet'].join(' · ');

    clear(photoBox);
    photoBox.classList.toggle('nut-photo--many', whole);
    if (fromPhoto) {
      var src = BASE + '/panels/' + panel.id + '/photo';
      photoBox.appendChild(h('a', { href: src, target: '_blank', rel: 'noopener' }, [h('img', { src: src, alt: 'The product photo this panel was read from. Opens full size in a new tab.' })]));
      photoBox.appendChild(h('p', { text: 'Select the photo to open it full size in a new tab.' }));
    } else if (whole) {
      // Where each piece is taken from, then every photo for the product.
      var names = { nutrition: 'Nutrition facts', ingredients: 'Ingredients', contains: 'Allergen line' };
      var locked = panel.status !== 'pending';
      photoBox.appendChild(h('div', { class: 'nut-take' }, ['nutrition', 'ingredients', 'contains'].map(function (piece) {
        var options = (panel.pieces && panel.pieces[piece]) || [];
        if (!options.length) return h('p', { class: 'field-hint', text: names[piece] + ': none of this product’s photos or text carries it. Type it in below, or leave it empty.' });
        var id = 'nut-take-' + piece;
        var current = panel.from && panel.from[piece];
        var sel = h('select', { id: id }, options.map(function (o) { var op = h('option', { value: o.id, text: o.label }); if (o.id === current) op.selected = true; return op; }));
        if (!options.some(function (o) { return o.id === current; })) { var blank = h('option', { value: '', text: 'Choose a source' }); blank.selected = true; sel.insertBefore(blank, sel.firstChild); }
        sel.disabled = locked;
        sel.addEventListener('change', function () {
          if (!sel.value) return;
          api('POST', BASE + '/panels/' + panel.id + '/take', { piece: piece, from: sel.value }).then(function (data) {
            render(data.panel); setStatus(names[piece] + ' now taken from ' + sel.options[sel.selectedIndex].text + '. Check the boxes against that photo, then save.', 'success');
          }).catch(fail);
        });
        return h('div', { class: 'field' }, [h('label', { for: id, text: names[piece] + ' taken from' }), sel]);
      }).concat([h('p', { class: 'field-hint', text: 'Changing a source replaces what is in the boxes for that piece, so do it before correcting values. Approving sets the photos aside; they are kept, and come back if this review is rejected or deleted.' })])));
      photoBox.appendChild(h('div', { class: 'nut-photos' }, (panel.photos || []).map(function (ph) {
        var src = BASE + '/panels/' + ph.id + '/photo';
        return h('figure', {}, [h('a', { href: src, target: '_blank', rel: 'noopener' }, [h('img', { src: src, alt: 'Product ' + ph.label + '. Opens full size in a new tab.' })]), h('figcaption', { text: ph.label })]);
      })));
      if (!(panel.photos || []).length) photoBox.appendChild(h('p', { text: 'This product has no photos, only text.' }));
    } else {
      photoBox.appendChild(h('p', { text: panel.source === 'page'
        ? 'There is no photo for this text. Copy it from the product page exactly as it is written there, and compare it with the page before approving.'
        : 'There is no photo for this text. Type it exactly as it is on the packaging or as the client sent it, and say in the note where it came from.' }));
    }
    if (panel.productUrl) photoBox.appendChild(h('p', {}, [h('a', { href: panel.productUrl, target: '_blank', rel: 'noopener', text: 'Open the product page (new tab)' })]));

    clear(fields);
    var flags = (panel.reviewFlags || []).concat(k.flags).concat(panel.readFlags.filter(function (f) { return /too small|odd characters|mixed up|readings disagreed|Tidied from the readings|asterisks|also says "May contain|two readings|only one of the two|hard to read|free reader alone|has no row for/.test(f); }));
    if (flags.length) {
      fields.appendChild(h('h3', { text: 'Check first' }));
      fields.appendChild(h('ul', { class: 'nut-flags' }, flags.map(function (f) { return h('li', { text: f }); })));
    }
    fields.appendChild(h('h3', { text: 'Nutrition facts' }));
    var basic = function (id, label, value, hint) {
      return h('div', { class: 'field' }, [h('label', { for: 'nut-' + id, text: label }), h('input', { type: 'text', id: 'nut-' + id, 'data-f': id, value: value === null || value === undefined ? '' : String(value), disabled: locked }), hint ? h('p', { class: 'field-hint', text: hint }) : null]);
    };
    fields.appendChild(h('div', { class: 'nut-basics' }, [
      basic('servingsPerContainer', 'Servings per container', c.servingsPerContainer),
      basic('servingSize', 'Serving size', c.servingSize),
      basic('calories', 'Calories', c.calories, k.caloriesFromMacros !== null ? 'Fat, carbohydrate and protein add up to about ' + k.caloriesFromMacros + '.' : ''),
    ]));
    var body = h('tbody', {}, k.rows.map(function (r) { return nutrientRow(r, locked); }));
    fields.appendChild(h('table', { class: 'nut-table' }, [
      h('caption', { class: 'visually-hidden', text: 'Nutrients as read, for checking against the photo' }),
      h('thead', {}, [h('tr', {}, [h('th', { scope: 'col', text: 'Nutrient' }), h('th', { scope: 'col', text: 'Amount' }), h('th', { scope: 'col', text: 'Unit' }), h('th', { scope: 'col', text: '% Daily Value' }), h('th', { scope: 'col', text: 'Check' }), h('th', { scope: 'col' }, [h('span', { class: 'visually-hidden', text: 'Remove' })])])]),
      body,
    ]));
    addSelect = null;
    if (!locked) {
      addSelect = h('select', { id: 'nut-add-select' });
      var addBtn = h('button', { type: 'button', class: 'btn-small', text: 'Add nutrient' });
      addBtn.addEventListener('click', function () {
        if (!addSelect.value) return;
        var def = nutrients.filter(function (n) { return n.key === addSelect.value; })[0];
        var tr = nutrientRow({ key: def.key, amount: '', unit: def.unit, lessThan: false, dailyValue: null, check: 'unverified', note: 'Not saved yet.' }, false);
        // Keep label order.
        var order = nutrients.map(function (n) { return n.key; });
        var after = Array.prototype.filter.call(body.children, function (x) { return order.indexOf(x.getAttribute('data-nutrient')) > order.indexOf(def.key); })[0];
        body.insertBefore(tr, after || null);
        touched(); refreshAdd(); tr.querySelector('[data-n="amount"]').focus();
      });
      fields.appendChild(h('div', { class: 'nut-add' }, [h('div', { class: 'field' }, [h('label', { for: 'nut-add-select', text: 'A nutrient on the label that wasn’t read' }), addSelect]), addBtn]));
      refreshAdd();
    }
    fields.appendChild(h('h3', { text: 'Ingredients' }));
    if (panel.block && panel.block.box && panel.source === 'photo') {
      // The evidence: the ingredients block cut out of the photo, so checking the text takes a glance.
      var shot = h('canvas', { class: 'nut-block', role: 'img', 'aria-label': 'The ingredients block cut out of the photo, enlarged. Compare it with the text below.' });
      var pic = new Image();
      pic.onload = function () {
        var b = panel.block.box; var sw = b.w * pic.naturalWidth; var sh = b.h * pic.naturalHeight;
        var scale = Math.min(3, 1100 / sw);
        shot.width = Math.round(sw * scale); shot.height = Math.round(sh * scale);
        shot.getContext('2d').drawImage(pic, b.x * pic.naturalWidth, b.y * pic.naturalHeight, sw, sh, 0, 0, shot.width, shot.height);
      };
      pic.src = BASE + '/panels/' + panel.id + '/photo';
      fields.appendChild(h('div', { class: 'nut-evidence' }, [shot, h('p', { class: 'field-hint', text: 'This block was cut out of the photo and read ' + panel.block.passes + ' times. Words the readings disagreed on are listed under "Check first".' })]));
    }
    fields.appendChild(h('div', { class: 'field' }, [h('label', { for: 'nut-ingredients', text: 'Ingredient list, exactly as on the label' }), h('textarea', { id: 'nut-ingredients', 'data-f': 'ingredients', rows: '4', value: c.ingredients, disabled: locked })]));
    if ((panel.others || []).length) {
      // The same label photographed elsewhere: its reading is a second opinion, never applied without a click.
      fields.appendChild(h('div', { class: 'nut-others' }, [h('p', { class: 'field-hint', text: (c.ingredients ? 'Other photos in this store carry the same or nearly the same nutrition values.' : 'This photo has no ingredient list, but other photos in this store carry the same or nearly the same nutrition values.') + ' Check the product name and what differs before you use one, then compare it with the label:' })]
        .concat(panel.others.map(function (o) {
          var use = h('button', { type: 'button', class: 'btn-small', text: 'Use this reading', 'aria-label': 'Use the ingredients read on ' + o.label });
          use.disabled = locked;
          use.addEventListener('click', function () {
            fields.querySelector('#nut-ingredients').value = o.ingredients;
            if (o.contains && !fields.querySelector('#nut-contains').value) fields.querySelector('#nut-contains').value = o.contains;
            setStatus('Ingredients replaced with the reading from ' + o.label + '. Compare with the photo, then save.', 'success');
          });
          return h('div', { class: 'nut-other' }, [h('p', {}, [h('strong', { text: o.label + ': ' }), document.createTextNode(o.ingredients + (o.same ? ' (the same as above)' : ''))]), h('p', { class: 'field-hint', text: (o.differs || []).length ? 'Nutrition values differ on ' + (o.differs.length > 4 ? o.differs.length + ' lines' : o.differs.join(', ')) + ', so this may be a different recipe or an older label.' : 'Nutrition values match.' }), o.same ? null : use]);
        }))));
    }
    fields.appendChild(h('div', { class: 'field' }, [h('label', { for: 'nut-contains', text: '“Contains:” allergen line' }), h('input', { type: 'text', id: 'nut-contains', 'data-f': 'contains', value: c.contains, disabled: locked, 'aria-describedby': 'nut-contains-hint' }), h('p', { class: 'field-hint', id: 'nut-contains-hint', text: 'Only what the label says. Leave empty if the label has no such line.' + (k.allergensSeen.length ? ' The ingredients mention: ' + k.allergensSeen.join(', ') + '.' : '') })]));
    fields.appendChild(h('div', { class: 'field' }, [h('label', { for: 'nut-note', text: 'Note for the team (optional)' }), h('textarea', { id: 'nut-note', 'data-f': 'note', rows: '2', value: panel.note, disabled: locked })]));

    var actions = h('div', { class: 'nut-actions' });
    var del = h('button', { type: 'button', class: 'btn-small btn-small--danger', text: 'Delete' });
    del.addEventListener('click', function () {
      if (del.getAttribute('data-armed') !== '1') { del.setAttribute('data-armed', '1'); del.textContent = 'Delete for good?'; return; }
      api('DELETE', BASE + '/panels/' + panel.id).then(function () { setStatus('Deleted.', 'success'); review.hidden = true; open = null; dirty = false; return load(); }).catch(fail);
    });
    if (!locked) {
      var confirmBox = h('input', { type: 'checkbox', id: 'nut-confirm' });
      actions.appendChild(h('p', { class: 'field-hint', 'data-nut-unsaved': true, hidden: true, text: 'You have changes that aren’t saved yet. The checks update when you save.' }));
      actions.appendChild(h('label', { class: 'nut-confirm', for: 'nut-confirm' }, [confirmBox, fromPhoto ? 'I compared every number, the ingredients and the allergen line with the photo, and they match.' : whole ? 'I compared every number, the ingredients and the allergen line with these photos, and they match.' : 'I compared this text with where it came from, and it matches.']));
      var saveBtn = h('button', { type: 'button', class: 'btn-small', text: 'Save changes' });
      saveBtn.addEventListener('click', function () { save().then(function () { setStatus('Saved. The checks are up to date.', 'success'); load().catch(fail); }).catch(fail); });
      var approve = h('button', { type: 'button', class: 'btn-small btn-small--brand', text: 'Approve' });
      approve.addEventListener('click', function () {
        var confirmed = confirmBox.checked; // saving redraws the form, so read the box first
        (dirty ? save() : Promise.resolve()).then(function () { return act('approve', { confirmed: confirmed }, 'Approved. It can now be turned into page markup.'); }).catch(function (error) {
          fail(error);
          if (error.code === 'confirm_required') { var box = fields.querySelector('#nut-confirm'); if (box) box.focus(); }
        });
      });
      var reject = h('button', { type: 'button', class: 'btn-small', text: 'Reject' });
      reject.addEventListener('click', function () { (dirty ? save() : Promise.resolve()).then(function () { return act('reject', {}, 'Rejected. Reopen it if a better photo turns up.'); }).catch(fail); });
      actions.appendChild(saveBtn); actions.appendChild(approve); actions.appendChild(reject); actions.appendChild(del);
    } else {
      var reopen = h('button', { type: 'button', class: 'btn-small', text: 'Reopen to edit' });
      reopen.addEventListener('click', function () { act('reopen', {}, 'Reopened. It needs approving again after any change.').catch(fail); });
      if (panel.status === 'approved') {
        var markupBtn = h('button', { type: 'button', class: 'btn-small btn-small--brand', text: 'Show page markup' });
        markupBtn.addEventListener('click', function () {
          api('GET', BASE + '/panels/' + panel.id + '/html').then(function (data) {
            var old = fields.querySelector('[data-nut-markup]'); if (old) old.parentNode.removeChild(old);
            var area = h('textarea', { class: 'nut-markup', id: 'nut-markup', readonly: true, rows: '14', value: data.html });
            var copy = h('button', { type: 'button', class: 'btn-small', text: 'Copy markup' });
            copy.addEventListener('click', function () {
              area.select();
              (navigator.clipboard ? navigator.clipboard.writeText(area.value) : Promise.reject()).then(function () { setStatus('Markup copied.', 'success'); }, function () { setStatus('Select the text and copy it (Cmd+C).', 'success'); });
            });
            fields.appendChild(h('div', { 'data-nut-markup': true }, [h('h3', { text: 'Page markup' }), h('div', { class: 'field' }, [h('label', { for: 'nut-markup', text: 'A real table and ingredient list for the product page. It has no styling of its own.' }), area]), h('div', { class: 'row-actions' }, [copy])]));
            area.focus();
          }).catch(fail);
        });
        actions.appendChild(markupBtn);
      }
      actions.appendChild(reopen); actions.appendChild(del);
    }
    fields.appendChild(actions);
    if (panel.readings.length) {
      fields.appendChild(h('details', { class: 'nut-raw' }, [h('summary', { text: 'Raw text as read from the photo' }), h('pre', { text: panel.readings.join('\n\n----------\n\n') })]));
    }
    Array.prototype.forEach.call(fields.querySelectorAll('input:not([type="checkbox"]), select:not(#nut-add-select), textarea:not(.nut-markup)'), function (el) { el.addEventListener('input', touched); el.addEventListener('change', touched); });
    Array.prototype.forEach.call(fields.querySelectorAll('[data-n="lessThan"]'), function (el) { el.addEventListener('change', touched); });
    review.hidden = false;
    if (moveFocus) { reviewTitle.focus(); review.scrollIntoView({ block: 'start' }); }
  }

  window.addEventListener('beforeunload', function (event) { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
  load().then(function (data) {
    // Open on the store you were last checking, or the only one with labels waiting.
    var has = function (v) { return data.stores.some(function (s) { return s.store === v; }); };
    var waitingStores = data.stores.filter(function (s) { return s.pending > 0; });
    var pick = has(remembered()) ? remembered() : waitingStores.length === 1 ? waitingStores[0].store : '';
    if (pick && !storeFilter.value) { storeFilter.value = pick; if (batchStore) batchStore.value = pick; return load(); }
  }).catch(fail);
}());
