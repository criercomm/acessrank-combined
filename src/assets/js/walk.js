/* Accessrank — the keyboard walk-through page (/portal/walk), team only.
 *
 * Bundled after portal.js and social.js on portal pages. No framework; everything the server or a
 * store sends back is written with textContent, never as markup.
 */
(function () {
  'use strict';

  var root = document.querySelector('[data-portal-walk]');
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
      else node.setAttribute(key, value === true ? '' : value);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function setStatus(message, kind) {
    status.textContent = message || '';
    status.classList.remove('is-error', 'is-success', 'is-working');
    if (message && kind) status.classList.add(kind === 'error' ? 'is-error' : kind === 'busy' ? 'is-working' : 'is-success');
  }
  var whenFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles', timeZoneName: 'short' });
  function when(iso) { return iso ? whenFmt.format(new Date(iso)) : ''; }
  function host(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; } }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }

  var form = root.querySelector('[data-walk-form]');
  var startBtn = root.querySelector('[data-walk-start]');
  var status = root.querySelector('[data-portal-status]');
  var result = root.querySelector('[data-walk-result]');
  var runsList = root.querySelector('[data-walk-runs]');
  var current = null; var poll = null; var shown = null;

  var SEVERITY = { high: 'High', medium: 'Medium', low: 'Low' };
  var ORDER = { high: 0, medium: 1, low: 2 };

  function renderResult(run) {
    shown = run;
    var r = run.result;
    result.hidden = false;
    root.querySelector('[data-walk-result-title]').textContent = 'Results for ' + host(run.url);
    root.querySelector('[data-walk-result-meta]').textContent = 'Started ' + when(run.startedAt) + ' by ' + run.startedBy
      + (run.product ? ' · product ' + run.product : '') + (r ? ' · took ' + Math.round(r.durationMs / 1000) + ' seconds' : '') + (r && r.browser ? ' · tested in ' + r.browser : '');
    var counts = root.querySelector('[data-walk-counts]');
    var findings = root.querySelector('[data-walk-findings]');
    var steps = root.querySelector('[data-walk-steps]');
    clear(findings); clear(steps);
    if (!r) { counts.textContent = run.error || ''; root.querySelector('[data-walk-none]').hidden = true; root.querySelector('[data-walk-notes]').textContent = ''; return; }
    counts.textContent = plural(r.findings.length, 'finding') + ': ' + (r.counts.high || 0) + ' high, ' + (r.counts.medium || 0) + ' medium, ' + (r.counts.low || 0) + ' low'
      + (r.owners && (r.owners.app || r.owners.platform) ? '. ' + r.owners.theme + ' in the theme' + (r.owners.app ? ', ' + r.owners.app + ' in apps' : '') + (r.owners.platform ? ', ' + r.owners.platform + ' in the platform’s own parts' : '') : '');
    root.querySelector('[data-walk-none]').hidden = r.findings.length > 0;
    r.findings.slice().sort(function (a, b) { return ORDER[a.severity] - ORDER[b.severity]; }).forEach(function (f) {
      var where = f.element && f.element.selector ? f.element.selector + (f.count > 1 ? ' and ' + (f.count - 1) + ' more like it' : '') : '';
      findings.appendChild(h('li', { class: 'walk-finding' }, [
        h('p', { class: 'walk-finding-title' }, [
          h('span', { class: 'walk-sev walk-sev--' + f.severity, text: SEVERITY[f.severity] || f.severity }),
          ' ' + f.title + (f.count > 1 ? ' (×' + f.count + ')' : ''),
        ]),
        h('p', { class: 'walk-finding-meta', text: [f.pattern, f.wcag ? 'WCAG ' + f.wcag : '', f.bestPractice ? 'best practice' : '', f.step].filter(Boolean).join(' · ') }),
        h('p', { class: 'walk-finding-detail', text: f.detail }),
        f.owner && f.owner.kind === 'app' ? h('p', { class: 'walk-finding-owner', text: 'Belongs to ' + f.owner.name + ', not the theme. Look for a setting in the app first; otherwise it goes to the app’s maker, and into the client’s list of known limits until they fix it.' }) : null,
        f.owner && f.owner.kind === 'platform' ? h('p', { class: 'walk-finding-owner', text: 'Belongs to ' + f.owner.name + ' itself. We can’t change it: record it in the client’s list of known limits.' }) : null,
        where ? h('p', { class: 'walk-finding-where' }, [h('code', { text: where })]) : null,
      ]));
    });
    r.steps.forEach(function (s) {
      steps.appendChild(h('li', { class: 'walk-step walk-step--' + s.status }, [
        h('span', { class: 'walk-step-status', text: s.status === 'done' ? 'Done' : s.status === 'note' ? 'Note' : 'Skipped' }),
        ' ' + s.label + (s.note ? ': ' + s.note : ''),
      ]));
    });
    root.querySelector('[data-walk-notes]').textContent = (r.notes || []).join(' ');
  }

  function renderRuns(runs) {
    clear(runsList);
    root.querySelector('[data-walk-empty]').hidden = runs.length > 0;
    root.querySelector('[data-walk-count]').textContent = runs.length ? '(' + runs.length + ')' : '';
    runs.forEach(function (run) {
      var label = run.status === 'running' ? 'Running…' : run.status === 'failed' ? 'Failed' : plural(run.findings, 'finding') + (run.counts ? ' (' + (run.counts.high || 0) + ' high)' : '');
      var open = h('button', { class: 'walk-run-open', type: 'button' }, [host(run.url) + (run.product ? ' · ' + run.product : '')]);
      open.addEventListener('click', function () { show(run.id, true); });
      runsList.appendChild(h('li', { class: 'walk-run' }, [
        open,
        h('span', { class: 'walk-run-meta', text: label + ' · ' + when(run.startedAt) + ' · ' + run.startedBy }),
      ]));
    });
  }

  function loadRuns() {
    return api('GET', '/api/portal/walk').then(function (d) { renderRuns(d.runs); }, function (e) { setStatus(e.message, 'error'); });
  }

  function show(id, focus) {
    return api('GET', '/api/portal/walk/' + encodeURIComponent(id)).then(function (d) {
      renderResult(d.run);
      if (focus) root.querySelector('[data-walk-result-title]').focus();
    }, function (e) { setStatus(e.message, 'error'); });
  }

  function watch(id, started) {
    clearInterval(poll);
    var misses = 0;
    poll = setInterval(function () {
      api('GET', '/api/portal/walk/' + encodeURIComponent(id)).then(function (d) {
        misses = 0;
        var run = d.run;
        if (run.status === 'running') {
          setStatus('Walking ' + host(run.url) + '… ' + Math.round((Date.now() - started) / 1000) + ' seconds so far. It usually takes about two minutes.', 'busy');
          return;
        }
        clearInterval(poll); poll = null; current = null;
        startBtn.disabled = false; startBtn.removeAttribute('aria-busy');
        if (run.status === 'failed') setStatus('The walk-through stopped: ' + (run.error || 'unknown error') + '.', 'error');
        else setStatus('Finished ' + host(run.url) + ': ' + plural(run.result.findings.length, 'finding') + '.', 'success');
        renderResult(run);
        root.querySelector('[data-walk-result-title]').focus();
        loadRuns();
      }, function (e) {
        // One check that gets no proper answer (the server is busy walking the store) is not the walk failing.
        // Keep asking for about two minutes before giving up.
        misses += 1;
        if (misses < 30) return;
        clearInterval(poll); poll = null; current = null;
        startBtn.disabled = false; startBtn.removeAttribute('aria-busy');
        setStatus(e.message + ' The walk-through may still be running: reload the page to see it under Recent runs.', 'error');
      });
    }, 4000);
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (current) return;
    var url = form.elements.url.value.trim();
    if (!url) { setStatus('Enter the store’s address.', 'error'); form.elements.url.focus(); return; }
    startBtn.disabled = true; startBtn.setAttribute('aria-busy', 'true');
    setStatus('Starting the walk-through…', 'busy');
    api('POST', '/api/portal/walk', { url: url, product: form.elements.product.value.trim() }).then(function (d) {
      current = d.run.id;
      setStatus('Walking ' + host(d.run.url) + '… It usually takes about two minutes. You can leave this page open and keep working.', 'busy');
      loadRuns();
      watch(d.run.id, Date.now());
    }, function (err) {
      startBtn.disabled = false; startBtn.removeAttribute('aria-busy');
      setStatus(err.message, 'error');
      if (err.field && form.elements[err.field]) form.elements[err.field].focus();
    });
  });

  root.querySelector('[data-walk-download]').addEventListener('click', function () {
    if (!shown || !shown.result) return;
    var blob = new Blob([JSON.stringify(shown, null, 2)], { type: 'application/json' });
    var a = h('a', { href: URL.createObjectURL(blob), download: 'Walk-through ' + host(shown.url) + ' ' + (shown.startedAt || '').slice(0, 10) + '.json' });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  });

  // Pick up a run that is still going (for example after a page reload).
  loadRuns().then(function () {
    api('GET', '/api/portal/walk').then(function (d) {
      var running = d.runs.find(function (r) { return r.status === 'running'; });
      if (running) { current = running.id; startBtn.disabled = true; startBtn.setAttribute('aria-busy', 'true'); watch(running.id, Date.parse(running.startedAt)); }
    }, function () {});
  });
}());
