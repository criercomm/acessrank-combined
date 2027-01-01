/* Store text stays in textContent. The only image sources allowed are inline WebP previews. */
(function () {
  'use strict';
  var form = document.querySelector('[data-ac-form]');
  if (!form) return;
  var status = document.querySelector('[data-ac-status]');
  var result = document.querySelector('[data-ac-result]');
  var summary = document.querySelector('[data-ac-summary]');
  var detail = document.querySelector('[data-ac-detail]');
  var list = document.querySelector('[data-ac-list]');
  var button = form.querySelector('button');
  var checkedUrl = '';
  var WORDS = {
    missing: 'No description. A screen reader may read the file name.',
    'empty-link': 'A clickable picture with no name. A screen reader may read the file name or the link address.',
    filename: 'The description is a file name or number.',
    generic: 'The description says nothing about the picture.'
  };
  function add(parent, tag, text, cls) {
    var el = document.createElement(tag);
    el.textContent = text;
    if (cls) el.className = cls;
    parent.appendChild(el);
    return el;
  }
  function show(data) {
    var c = data.counts;
    list.textContent = '';
    if (!c.total) {
      summary.textContent = 'We found no images to check.';
    } else if (!data.needsWork) {
      summary.textContent = 'No missing or file-name descriptions found.';
    } else {
      summary.textContent = data.needsWork + (data.needsWork === 1 ? ' image needs attention.' : ' images need attention.');
    }
    detail.textContent = 'Pages checked: ' + data.pagesChecked + '. Images found: ' + c.total + '. Marked as decorative: ' + c.decorative + '.'
      + (data.needsWork > data.problems.length ? ' Showing the first ' + data.problems.length + '.' : '');
    data.problems.forEach(function (p) {
      var li = add(list, 'li', '');
      var frame = add(li, 'div', 'Preview unavailable', 'ac-preview');
      if (p.preview && /^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(p.preview)) {
        var img = document.createElement('img');
        img.alt = ''; // The file and its finding are identified in the adjacent text.
        img.loading = 'lazy';
        img.onerror = function () { frame.textContent = 'Preview unavailable'; };
        img.src = p.preview;
        frame.replaceChildren(img);
      }
      var info = add(li, 'div', '', 'ac-info');
      add(info, 'strong', p.file || 'Image with no file name', 'ac-file');
      add(info, 'span', WORDS[p.kind] + (p.alt ? ' It says: “' + p.alt + '”' : ''));
      add(li, 'span', p.page, 'ac-page');
    });
    result.hidden = false;
    summary.focus();
  }
  // Only pass the last completed check, in this tab, without putting the address in analytics or history.
  document.querySelectorAll('a[href="/home#audit"]').forEach(function (link) {
    link.addEventListener('click', function (event) {
      if (!checkedUrl || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      try {
        var store = new URL(/^https?:\/\//i.test(checkedUrl) ? checkedUrl : 'https://' + checkedUrl);
        if (store.username || store.password) return;
        sessionStorage.setItem('ar:checked-store', JSON.stringify({ url: store.origin + store.pathname, time: Date.now() }));
      } catch (_) { /* Storage may be disabled. The audit link still works. */ }
    });
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    checkedUrl = '';
    result.hidden = true;
    var url = form.elements.url.value.trim();
    if (!url) { status.textContent = 'Enter your store’s web address.'; form.elements.url.focus(); return; }
    button.disabled = true;
    status.textContent = 'Checking your images. This can take up to a minute.';
    window.Accessrank.waitForToken(form, 45000).then(function (token) {
      var payload = { url: url };
      if (token) payload.turnstileToken = token;
      return window.Accessrank.post('/api/alt-check', payload);
    }).then(function (data) {
      status.textContent = '';
      checkedUrl = url;
      show(data);
    }).catch(function (err) {
      status.textContent = err && err.message ? err.message : 'The check could not be completed.';
    }).then(function () {
      button.disabled = false;
      if (window.turnstile) window.turnstile.reset();
    });
  });
}());
