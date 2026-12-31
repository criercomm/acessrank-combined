/* alt-check.js: the form on /alt-check. A no-op on every other page. Results are written with
 * textContent only: file names and descriptions come from a stranger's website. */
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
      summary.textContent = data.needsWork + ' of ' + c.total + (c.total === 1 ? ' image needs' : ' images need') + ' a description.';
    }
    detail.textContent = 'Pages checked: ' + data.pagesChecked + '. Marked as decoration, so skipped by screen readers: ' + c.decorative + '.'
      + (data.needsWork > data.problems.length ? ' Showing the first ' + data.problems.length + '.' : '');
    data.problems.forEach(function (p) {
      var li = add(list, 'li', '');
      add(li, 'strong', p.file || 'Image with no file name', 'ac-file');
      add(li, 'span', WORDS[p.kind] + (p.alt ? ' It says: “' + p.alt + '”' : ''));
      add(li, 'span', 'On ' + p.page, 'ac-page');
    });
    result.hidden = false;
    summary.focus();
  }
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var url = form.elements.url.value.trim();
    if (!url) { status.textContent = 'Enter your store’s web address.'; form.elements.url.focus(); return; }
    button.disabled = true;
    result.hidden = true;
    status.textContent = 'Checking your images. This can take up to a minute.';
    window.Accessrank.waitForToken(form, 45000).then(function (token) {
      var payload = { url: url };
      if (token) payload.turnstileToken = token;
      return window.Accessrank.post('/api/alt-check', payload);
    }).then(function (data) {
      status.textContent = '';
      show(data);
    }).catch(function (err) {
      status.textContent = err && err.message ? err.message : 'The check could not be completed.';
    }).then(function () {
      button.disabled = false;
      if (window.turnstile) window.turnstile.reset();
    });
  });
}());
