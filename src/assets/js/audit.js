/*
 * Accessrank — the free store check. The visitor gives a store address and a work email (the
 * lead), the full results open in a dialog, and a short form at the end books a free call.
 *
 */
(function () {
  'use strict';

  var card = document.getElementById('audit-card');
  if (!card) return;

  var form = document.getElementById('audit-form');
  var input = document.getElementById('audit-url');
  var emailInput = document.getElementById('audit-email');
  var button = document.getElementById('audit-submit');
  var status = document.getElementById('audit-status');
  var meta = document.getElementById('audit-meta');
  var results = document.getElementById('audit-results');
  var reportCta = document.getElementById('audit-report-cta');
  var errorBox = document.getElementById('audit-error');

  var modal = document.getElementById('scan-modal');
  // The partial sits inside .hero-audit, which has a transform — and a transformed
  // ancestor turns position:fixed into "fixed to that box" and caps z-index at its
  // stacking context, so the dialog neither covered the viewport nor sat above the
  // page (the risk strip took its clicks). As a direct child of <body> it does both.
  if (modal && modal.parentNode !== document.body) document.body.appendChild(modal);
  var panel = modal ? modal.querySelector('.scan-panel') : null;
  var views = {
    scanning: { node: document.getElementById('scan-progress'), title: 'scan-progress-title' },
    result: { node: document.getElementById('scan-result'), title: 'scan-result-title' },
    failed: { node: document.getElementById('scan-failed'), title: 'scan-failed-title' }
  };
  var stepsList = document.getElementById('scan-steps');
  var barFill = document.getElementById('scan-bar-fill');
  var live = document.getElementById('scan-live');

  var state = { scanning: false, scanId: null, result: null, host: '', url: '', email: '' };

  /**
   * Reset ONE Turnstile widget, by its container.
   *
   * Tokens are single-use: the server spends them at siteverify, but the widget
   * has no way to know and keeps offering the spent token until its ~5-minute
   * self-refresh. There are two widgets on this page (scan card + report modal),
   * and a bare `turnstile.reset()` resets whichever rendered FIRST — so the
   * modal's error path was resetting the card's widget while its own kept the
   * dead token. Every reset here names its widget.
   */
  function resetTurnstileIn(container) {
    if (!window.turnstile || !container) return;
    var widget = container.querySelector('.cf-turnstile');
    if (widget) try { window.turnstile.reset(widget); } catch (e) { /* not rendered yet */ }
  }

  // Token wait + on-demand loading of Turnstile live in site.js (Accessrank.waitForToken / loadTurnstile).
  function waitForToken(container, ms) { return window.Accessrank.waitForToken(container, ms); }

  /* ------------------------------------------------------------ util --- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function setStatus(message, tone) {
    if (!status) return;
    status.textContent = message || '';
    status.className = 'scan-status' + (tone ? ' is-' + tone : '') + (message ? ' active' : '');
  }

  function showError(message) {
    if (!errorBox) return;
    errorBox.textContent = message;
    errorBox.hidden = !message;
  }

  function hostOf(url) {
    return String(url || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  }

  var IMPACT_LABEL = {
    critical: 'Critical', serious: 'Serious', moderate: 'Moderate', minor: 'Minor'
  };

  /* ---------------------------------------------------------- views --- */

  /** Show one of the dialog's three views and label the dialog by its heading. */
  function setView(name) {
    if (!panel) return;
    panel.setAttribute('data-state', name);
    Object.keys(views).forEach(function (key) {
      if (views[key].node) views[key].node.hidden = key !== name;
    });
    modal.setAttribute('aria-labelledby', views[name].title);
  }

  function focusViewTitle(name) {
    var title = document.getElementById(views[name].title);
    if (title && modal && !modal.hidden) title.focus();
  }

  /* Honest progress: these are the phases the server actually works through. */
  var PHASES = [
    'Loading the page in a real browser',
    'Running axe-core against WCAG 2.2 A/AA',
    'Checking colour contrast and accessible names',
    'Reading SEO and AI agent signals',
    'Getting your Lighthouse score from Google',
    'Scoring'
  ];

  function renderSteps(current, done) {
    if (!stepsList) return;
    stepsList.innerHTML = '';
    PHASES.forEach(function (label, i) {
      var li = el('li', 'scan-step', label);
      li.setAttribute('data-step', done || i < current ? 'done' : i === current ? 'now' : 'todo');
      if (i === current && !done) li.setAttribute('aria-current', 'step');
      stepsList.appendChild(li);
    });
    // Never reaches 100% until the server answers: the bar is a pace, not a promise.
    if (barFill) barFill.style.setProperty('--pct', (done ? 100 : Math.min(90, 12 + current * 19)) + '%');
    if (live && !done) live.textContent = PHASES[current] + '…';
  }

  /* --------------------------------------------------------- render --- */

  /*
   * Result view: a summary, three scores (accessibility, SEO, AI assistants, never blended),
   * section links, then every finding: nutrition facts, accessibility, search and AI assistants.
   */

  /* Same thresholds as band() in server/lib/scoring.js. */
  function toneOf(score) {
    if (score == null) return 'neutral';
    if (score >= 90) return 'good';
    if (score >= 75) return 'ok';
    if (score >= 50) return 'warn';
    return 'bad';
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  /* ------------------------------------------------------------ results --- */

  // Why each common problem matters to shoppers (and in lawsuits), and what fixing it takes.
  // No step-by-step instructions: the fix is the work we sell. Other problems use FIX_DEFAULT.
  /* What each suggested plan costs, in the same words as the pricing cards. */
  var PLAN = {
    starter: '$79/mo for Access + Rank, plus a one-time first repair, priced on request.',
    growth: '$249/mo for more Access + Rank, plus a one-time first repair, priced on request.',
    enterprise: 'priced on request.',
  };

  var WHY = {
    'image-alt': ['A screen reader says "image" and nothing else, so a blind shopper can\u2019t tell what the product looks like. One of the issues lawsuits cite most.', 'A description for each image, product photos included, kept up as you add products.'],
    'button-name': ['A blind shopper hears "button" and doesn\u2019t know whether it adds to cart or closes a pop-up. Frequently cited in lawsuits.', 'Usually a quick change in your theme, once every unnamed button is found, including ones apps add.'],
    'color-contrast': ['Shoppers with low vision can\u2019t read faint text, and prices and shipping terms are often the faintest.', 'Colour changes in your theme, checked on every page so the brand still looks right.'],
    'link-name': ['A screen reader announces "link" without saying where it goes.', 'Usually a quick change in your theme, once every unnamed link is found.'],
    'label': ['A screen reader can\u2019t say what a field is for, so shoppers can\u2019t complete sign-up, search or checkout.', 'Changes to each form in your theme and the apps that add forms.'],
    'select-name': ['A screen reader can\u2019t say what a drop-down is for, such as size or quantity.', 'Changes to each form in your theme and the apps that add forms.'],
    'html-has-lang': ['Screen readers read the page in the wrong accent or language.', 'A quick change in your theme.'],
    'document-title': ['Shoppers using screen readers can\u2019t tell which page or tab they are on.', 'A quick change in your theme.'],
    'heading-order': ['Screen reader users move around a page by its headings. Out-of-order headings make it hard to follow.', 'Changes to your page templates.'],
    'region': ['Screen reader users can\u2019t jump to the main content and have to listen through the whole page.', 'Changes to your page templates.'],
    'meta-viewport': ['Shoppers with low vision can\u2019t zoom in on their phone.', 'A quick change in your theme.'],
    'frame-title': ['A screen reader can\u2019t say what an embedded video or map is.', 'A quick change wherever the frame is added.'],
  };
  // The most serious problem, in the summary's own words.
  var SHORT = {
    'image-alt': 'images a screen reader can\u2019t describe',
    'button-name': 'buttons a screen reader can\u2019t name',
    'link-name': 'links a screen reader can\u2019t name',
    'color-contrast': 'text too faint to read',
    'label': 'form fields without labels',
    'select-name': 'drop-downs without labels',
    'html-has-lang': 'no page language set',
    'meta-viewport': 'zooming turned off on phones',
  };
  var FIX_DEFAULT = ['Stops some shoppers who use screen readers or keyboards, and it is the kind of issue lawsuits cite.', 'Changes in your theme or apps, checked by a person afterwards.'];

  function badge(text, kind) {
    var b = el('span', 'ar-badge', text);
    b.setAttribute('data-kind', kind);
    return b;
  }
  function rsSection(id, title, sub) {
    var s = el('section', 'rs-sec');
    s.id = id;
    var h = el('h3', 'rs-h');
    h.id = id + '-title';
    if (title.nodeType) h.appendChild(title); else h.textContent = title;
    s.setAttribute('aria-labelledby', h.id);
    s.appendChild(h);
    if (sub) s.appendChild(el('p', 'rs-sub', sub));
    return s;
  }
  function checkRows(rows) {
    var ul = el('ul', 'rs-rows');
    rows.forEach(function (r) {
      var li = el('li');
      var t = el('span');
      t.appendChild(el('span', 'rs-row-label', r.label));
      if (r.detail) t.appendChild(el('span', 'rs-row-meta', r.detail));
      li.appendChild(t);
      li.appendChild(badge('Needs work', 'work'));
      ul.appendChild(li);
    });
    return ul;
  }

  function renderResult(data) {
    if (results) results.innerHTML = '';

    var scores = data.scores || {};
    var a11y = data.accessibility || {};
    var seo = data.seo || {};
    var agent = data.agent && data.agent.total ? data.agent : null;
    var nf = data.nutrition && data.nutrition.words ? data.nutrition : null;
    var host = hostOf(data.origin);
    var list = a11y.issues || [];
    var issues = a11y.totalIssues != null ? a11y.totalIssues : list.length;
    var seoChecks = seo.checks || [];
    var seoWork = seoChecks.filter(function (c) { return c.status !== 'pass'; });
    var agentWork = agent ? agent.checks.filter(function (c) { return !c.pass; }) : [];
    var rankWork = seoWork.length + agentWork.length;
    var overlays = data.profile && data.profile.overlays ? data.profile.overlays : [];

    /* Title and summary. */
    var headline = document.getElementById('scan-result-title');
    if (headline) headline.textContent = host;
    var summary = document.getElementById('scan-summary');
    if (summary) {
      var parts = ['We checked ' + plural(data.pagesScanned || 1, 'page', 'pages') + '.'];
      if (issues) {
        var lead = list[0] && SHORT[list[0].id] ? ', including ' + SHORT[list[0].id] : '';
        parts.push('We found ' + plural(issues, 'accessibility issue', 'accessibility issues') + lead + '.');
      } else {
        parts.push('Automated testing found no accessibility failures.');
      }
      if (overlays.length) parts.push('Your ' + overlays.join(' and ') + ' overlay does not fix these.');
      if (nf && nf.state !== 'text') parts.push('Your nutrition facts ' + (nf.state === 'photo' ? 'appear to be only in a photo.' : 'aren\u2019t readable as text.'));
      parts.push(rankWork ? 'Search and AI assistants have ' + plural(rankWork, 'thing', 'things') + ' to fix.' : 'Every search and AI assistant check passed.');
      summary.textContent = parts.join(' ');
    }

    /* Scores: three numbers in open columns. */
    var row = el('div', 'rs-scores');
    [['Accessibility', scores.accessibility != null ? scores.accessibility : scores.overall, plural(issues, 'issue', 'issues') + ' found'],
     ['SEO', seo.score != null ? seo.score : scores.seo, seoWork.length ? plural(seoWork.length, 'check needs', 'checks need') + ' work' : 'Every check passed'],
     agent ? ['AI assistants', agent.score, agent.passed + ' of ' + agent.total + ' checks passed'] : null]
      .filter(Boolean).forEach(function (s) {
        var c = el('div', 'rs-score');
        c.appendChild(el('p', 'rs-score-label', s[0]));
        var n = el('p', 'rs-score-num');
        n.setAttribute('data-tone', toneOf(s[1]));
        n.appendChild(document.createTextNode(String(s[1])));
        n.appendChild(el('small', null, ' / 100'));
        c.appendChild(n);
        var bar = el('div', 'rs-bar');
        bar.setAttribute('aria-hidden', 'true');
        var fill = el('span');
        fill.style.width = Math.max(0, Math.min(100, s[1])) + '%';
        fill.setAttribute('data-tone', toneOf(s[1]));
        bar.appendChild(fill);
        c.appendChild(bar);
        c.appendChild(el('p', 'rs-score-note', s[2]));
        row.appendChild(c);
      });
    results.appendChild(row);

    /* Suggested plan: the tier the store's theme and app count point to (scanner placeTier). */
    var place = data.placement && PLAN[data.placement.tier] ? data.placement : null;
    if (place) {
      var plan = el('section', 'rs-sec rs-plan');
      plan.id = 'rs-plan';
      plan.setAttribute('aria-labelledby', 'rs-plan-title');
      var ph = el('h3', 'rs-h', 'Suggested plan: ' + place.label);
      ph.id = 'rs-plan-title';
      plan.appendChild(ph);
      plan.appendChild(el('p', null, 'What we saw: ' + (place.reason || '') + ' Stores like yours usually fit ' + place.label + ': ' + PLAN[place.tier] +
        (place.confidence === 'low' ? ' We couldn\u2019t see everything from outside, so treat this as a first guess.' : '') + ' We confirm the plan with you before you pay anything.'));
      var pl = el('a', 'rs-plan-link', 'See the ' + place.label + ' plan');
      pl.href = '/home#pricing';
      pl.addEventListener('click', function (e) {
        var target = document.getElementById('pricing');
        if (!target) return;
        e.preventDefault();
        closeModal();
        setTimeout(function () {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          var h = target.querySelector('h2');
          if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
        }, 30);
      });
      plan.appendChild(pl);
      results.appendChild(plan);
    }

    /* Section links: stay at the top of the window while scrolling. */
    var nav = el('nav', 'rs-nav');
    nav.setAttribute('aria-label', 'Results sections');
    [place ? ['Your plan', 'rs-plan'] : null, nf ? ['Nutrition facts', 'rs-nutrition'] : null, ['Accessibility', 'rs-access'], ['Search', 'rs-seo'],
     agent ? ['AI assistants', 'rs-ai'] : null, ['Talk to us', 'rs-talk']].filter(Boolean).forEach(function (x) {
      var a = el('a', null, x[0]);
      a.href = '#' + x[1];
      a.addEventListener('click', function (e) {
        var target = document.getElementById(x[1]);
        if (!target) return;
        e.preventDefault();
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        var h = target.querySelector('h3');
        if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
      });
      nav.appendChild(a);
    });
    results.appendChild(nav);

    /* Overlay notice: a plaintiff's firm will name the widget, so we do too. */
    if (overlays.length) {
      var ov = rsSection('rs-overlay', (function () {
        var f = document.createDocumentFragment();
        f.appendChild(badge('Overlay detected', 'critical'));
        f.appendChild(document.createTextNode(' ' + overlays.join(' and ') + ' accessibility overlay'));
        return f;
      }()));
      ov.appendChild(el('p', null, 'An overlay is a widget that loads on top of your store. It doesn\u2019t change the code underneath, and that code is what automated scanners read, including the free scans plaintiff firms use to pick targets. ' +
        (issues ? 'Every issue below is still there for them to find.' : 'It doesn\u2019t protect you from what those scans or a human tester find.')));
      results.appendChild(ov);
    }

    /* Nutrition facts: only when a food product page was opened. Never part of a score. */
    if (nf) {
      var nfTitle = document.createDocumentFragment();
      nfTitle.appendChild(badge(nf.words.badge, nf.words.tone === 'good' ? 'pass' : nf.words.tone === 'bad' ? 'critical' : 'work'));
      nfTitle.appendChild(document.createTextNode(' Nutrition facts'));
      var ns = rsSection('rs-nutrition', nfTitle);
      ns.appendChild(el('p', 'rs-lead', nf.words.title + '.'));
      ns.appendChild(el('p', null, nf.words.body));
      var STATE = { text: ['Readable text', 'pass'], photo: ['Photo only', 'critical'], none: ['Not found as text', 'work'] };
      var nl = el('ul', 'rs-rows');
      nf.products.forEach(function (p) {
        var li = el('li');
        li.appendChild(el('span', 'rs-row-label', p.title));
        li.appendChild(badge(STATE[p.state][0], STATE[p.state][1]));
        nl.appendChild(li);
      });
      ns.appendChild(nl);
      if (nf.state !== 'text') {
        var take = el('p');
        take.appendChild(el('strong', null, 'What fixing it takes: '));
        take.appendChild(document.createTextNode('Nutrition facts rebuilt as text on every food product page, matching the label exactly, and kept in step when a recipe changes. We checked ' +
          plural(nf.checked, 'product page', 'product pages') + '; the rest of your catalog likely follows the same pattern.'));
        ns.appendChild(take);
      }
      results.appendChild(ns);
    }

    /* Accessibility: every issue, most serious first. */
    var as = rsSection('rs-access', 'Accessibility: ' + plural(issues, 'issue', 'issues'),
      a11y.criteriaFailed + ' of ' + a11y.criteriaEvaluated + ' WCAG 2.2 checks not met. These are the problems ADA lawsuits cite.');
    if (!list.length) as.appendChild(el('p', null, 'Automated testing found nothing to fix.'));
    list.forEach(function (i) {
      var it = el('div', 'rs-issue');
      var t = el('p', 'rs-issue-t');
      t.appendChild(badge(IMPACT_LABEL[i.impact] || 'Issue', i.impact));
      t.appendChild(document.createTextNode(' ' + i.help.replace(/\.$/, '')));
      it.appendChild(t);
      it.appendChild(el('p', 'rs-sub', plural(i.nodes, 'element', 'elements') +
        (i.criteria && i.criteria.length ? ' \u00b7 WCAG ' + i.criteria.join(', ') + (i.level ? ' (Level ' + i.level + ')' : '') : '')));
      var why = WHY[i.id] || FIX_DEFAULT;
      var p1 = el('p'); p1.appendChild(el('strong', null, 'Why it matters: ')); p1.appendChild(document.createTextNode(why[0])); it.appendChild(p1);
      var p2 = el('p'); p2.appendChild(el('strong', null, 'What fixing it takes: ')); p2.appendChild(document.createTextNode(why[1])); it.appendChild(p2);
      if (i.where && i.where.length) {
        it.appendChild(el('p', 'rs-sub', 'Where we found it:'));
        i.where.forEach(function (snippet) { it.appendChild(el('code', 'rs-code', snippet)); });
      }
      as.appendChild(it);
    });
    results.appendChild(as);

    /* Search. */
    var ss = rsSection('rs-seo', seoWork.length ? 'Search: ' + plural(seoWork.length, 'check needs', 'checks need') + ' work' : 'Search: every check passed',
      'What Google looks for on a product page.');
    if (seoWork.length) ss.appendChild(checkRows(seoWork));
    if (seoChecks.length - seoWork.length) ss.appendChild(el('p', 'rs-sub', plural(seoChecks.length - seoWork.length, 'other check', 'other checks') + ' passed.'));
    results.appendChild(ss);

    /* AI assistants. */
    if (agent) {
      var gs = rsSection('rs-ai', agentWork.length ? 'AI assistants: ' + plural(agentWork.length, 'check needs', 'checks need') + ' work' : 'AI assistants: every check passed',
        'Whether ChatGPT, Claude and Google\u2019s AI can read your store and help shoppers buy.');
      if (agentWork.length) gs.appendChild(checkRows(agentWork.map(function (c) { return { label: c.label, detail: c.detail }; })));
      if (agent.passed) gs.appendChild(el('p', 'rs-sub', plural(agent.passed, agentWork.length ? 'other check' : 'check', agentWork.length ? 'other checks' : 'checks') + ' passed.'));
      /* Suggestions: never part of a score, and the page says so. */
      var tips = data.aiTips || [];
      if (tips.length) {
        gs.appendChild(el('p', 'rs-issue-t', 'Worth doing next (doesn\u2019t change your score)'));
        tips.forEach(function (t) {
          var tp = el('p');
          tp.appendChild(el('strong', null, t.title + '. '));
          tp.appendChild(document.createTextNode(t.detail));
          gs.appendChild(tp);
        });
      }
      results.appendChild(gs);
    }
  }

  /* ----------------------------------------------------------- scan --- */

  function runScan(url, email) {
    if (state.scanning) return;
    state.url = url;
    state.email = email;
    state.scanning = true;
    state.scanId = null;
    state.result = null;
    state.host = hostOf(url);

    button.disabled = true;
    button.dataset.label = button.dataset.label || button.textContent;
    button.textContent = 'Scanning…';
    showError('');
    if (reportCta) reportCta.hidden = true;
    setStatus('', null);
    if (meta) meta.textContent = state.host;

    ['scan-progress-title', 'scan-failed-title'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.textContent = state.host;
    });
    resetCallForm();
    setView('scanning');
    var phase = 0;
    renderSteps(phase, false);
    openModal();
    focusViewTitle('scanning');

    var ticker = setInterval(function () {
      phase = Math.min(phase + 1, PHASES.length - 1);
      renderSteps(phase, false);
    }, 2600);

    // The email is the lead: the server records it with the store address before the scan runs.
    var payload = { url: url, email: email, from: 'checker' };
    var pressed = document.getElementById('audit-submit');
    if (pressed && pressed.dataset.notice) { payload.notice = pressed.dataset.notice; delete pressed.dataset.notice; }

    // 45s, not 10: on a slow connection Cloudflare's own check can take that long, and if it wants a
    // click the box appears in this view and the visitor needs time to answer it.
    waitForToken(views.scanning.node, 45000).then(function (token) {
      if (token) payload.turnstileToken = token;
      return window.Accessrank.post('/api/scan', payload);
    }).then(function (data) {
      state.scanId = data.scanId;
      state.result = data;
      renderSteps(PHASES.length - 1, true);
      renderResult(data);
      setView('result');
      if (modal && !modal.hidden) {
        if (live) live.textContent = '';
        focusViewTitle('result');
      } else {
        // The visitor closed the dialog mid-scan: never pop it back open on them.
        setStatus('Your results for ' + state.host + ' are ready.', 'done');
        if (reportCta) reportCta.hidden = false;
      }
    }).catch(function (err) {
      var msg = document.getElementById('scan-failed-msg');
      if (msg) msg.textContent = err.message;
      setView('failed');
      setStatus('', null);
      showError(err.message);
      var bad = err.field === 'email' && emailInput ? emailInput : input;
      if (bad) bad.setAttribute('aria-invalid', 'true');
      if (modal && !modal.hidden) focusViewTitle('failed');
      else if (bad) bad.focus();
    }).finally(function () {
      clearInterval(ticker);
      state.scanning = false;
      button.disabled = false;
      button.textContent = button.dataset.label || 'Scan';
      // Success or failure, the server has now spent this token (or rejected
      // it). Without this, the SECOND scan re-sends the used token and dies
      // with "That verification check expired" every time.
      resetTurnstileIn(views.scanning.node);
    });
  }

  if (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var url = (input.value || '').trim();
      var email = emailInput ? (emailInput.value || '').trim() : '';
      input.setAttribute('aria-invalid', 'false');
      if (emailInput) emailInput.setAttribute('aria-invalid', 'false');
      if (!url) {
        showError('Enter the address of the store you want to check.');
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        return;
      }
      // Deliberately permissive: the server is the authority.
      if (emailInput && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        showError('Enter your work email to run the check.');
        emailInput.setAttribute('aria-invalid', 'true');
        emailInput.focus();
        return;
      }
      runScan(url, email);
    });
  }

  /* -------------------------------------------------- report modal ----- */

  var modalForm = document.getElementById('call-form');
  var modalStatus = document.getElementById('call-status');
  var modalSuccess = document.getElementById('call-success');
  var modalClose = modal ? modal.querySelectorAll('[data-close-modal]') : [];
  var lastFocused = null;

  // `iframe` is here because the Turnstile widget renders one inside the
  // modal, and an iframe is a tab stop. Without it the focus trap did not
  // know the iframe existed, so a keyboard user tabbing through the report
  // dialog escaped into the page behind it — found the first time the tests
  // ran against a build with the captcha actually present.
  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select, textarea, iframe, [tabindex]:not([tabindex="-1"])';

  function modalFocusables() {
    return Array.prototype.filter.call(
      modal.querySelectorAll(FOCUSABLE),
      function (node) {
        return node.offsetParent !== null && node.className.indexOf('focus-sentinel') === -1;
      }
    );
  }

  function trapFocus(e) {
    if (e.key !== 'Tab' || !modal || modal.hidden) return;
    var items = modalFocusables();
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  /**
   * Sentinels close the gap enumeration cannot: Turnstile renders its widget
   * inside a CLOSED shadow root, so no querySelectorAll can see the iframe the
   * visitor tabs into — and one more Tab used to walk straight out of the
   * dialog into the page behind it. Two zero-size tabbable spans at the very
   * edges of the panel catch focus the moment it crosses either boundary and
   * hand it to the far end, whatever unknowable content sits in between.
   */
  function ensureSentinels() {
    var panel = modal.querySelector('.modal-panel') || modal;
    if (panel.querySelector('.focus-sentinel')) return;
    ['start', 'end'].forEach(function (edge) {
      var s = document.createElement('span');
      s.tabIndex = 0;
      s.className = 'focus-sentinel';
      s.addEventListener('focus', function () {
        var items = modalFocusables();
        if (!items.length) return;
        (edge === 'start' ? items[items.length - 1] : items[0]).focus();
      });
      if (edge === 'start') panel.insertBefore(s, panel.firstChild);
      else panel.appendChild(s);
    });

    /**
     * Recovery net for focus DROPPING, not crossing. A broken Turnstile widget
     * (e.g. its key rejects the current hostname) can swallow a Tab entirely:
     * focus falls to <body> mid-panel without ever reaching a sentinel, and no
     * focus event fires for body — so the only reliable hook is noticing,
     * just after a focusout, that the document lost track. When the widget is
     * healthy this never triggers: focus inside its closed shadow root reports
     * the host element, which is inside the modal.
     */
    modal.addEventListener('focusout', function () {
      setTimeout(function () {
        if (!modal || modal.hidden) return;
        var active = document.activeElement;
        if (active && active !== document.body && modal.contains(active)) return;
        var items = modalFocusables();
        if (items.length) items[0].focus();
      }, 0);
    });
  }

  function openModal() {
    if (!modal) return;
    if (modal.hidden) lastFocused = document.activeElement;
    modal.hidden = false;
    ensureSentinels();
    document.body.classList.add('modal-open');

    var loadedAt = modalForm ? modalForm.querySelector('[name="formLoadedAt"]') : null;
    if (loadedAt && !loadedAt.value) loadedAt.value = String(Date.now());

    // The form's Turnstile rendered while the dialog was hidden, and a hidden
    // widget never solves. Kick it now that it is visible: it solves invisibly
    // while the scan runs and the visitor reads, so the FIRST submit — the lead
    // capture — carries a token instead of failing with "complete the check".
    // Same for the scan's widget in the progress view.
    if (window.turnstile) {
      Array.prototype.forEach.call(modal.querySelectorAll('.cf-turnstile'), function (widget) {
        try {
          if (!window.turnstile.getResponse(widget)) window.turnstile.reset(widget);
        } catch (e) { /* not rendered yet — implicit render will pick it up */ }
      });
    }

    document.addEventListener('keydown', onModalKeydown);
  }

  function closeModal() {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    document.removeEventListener('keydown', onModalKeydown);
    if (state.scanning) {
      setStatus('Still checking ' + state.host + '… your results will be ready here.', 'busy');
    } else if (state.scanId) {
      setStatus('', null);
      if (reportCta) reportCta.hidden = false;
    }
    var back = lastFocused && document.contains(lastFocused) && !lastFocused.disabled ? lastFocused : input;
    if (back && back.focus) back.focus();
  }

  /** A new scan starts with a clean form (a sent request must not carry over). */
  function resetCallForm() {
    if (!modalForm) return;
    modalForm.hidden = false;
    if (modalSuccess) modalSuccess.hidden = true;
    clearFieldErrors(modalForm);
    if (modalStatus) { modalStatus.textContent = ''; modalStatus.className = 'form-status'; }
    var loadedAt = modalForm.querySelector('[name="formLoadedAt"]');
    if (loadedAt) loadedAt.value = String(Date.now());
  }

  function onModalKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
    trapFocus(e);
  }

  if (reportCta) {
    reportCta.addEventListener('click', function () {
      if (!state.scanId) return;
      setView('result');
      openModal();
      focusViewTitle('result');
    });
  }

  var retry = document.getElementById('scan-retry');
  if (retry) {
    retry.addEventListener('click', function () {
      lastFocused = input;
      closeModal();
      if (input) input.select();
    });
  }

  Array.prototype.forEach.call(modalClose, function (node) {
    node.addEventListener('click', closeModal);
  });

  // Clicking the backdrop closes, but only the backdrop itself.
  if (modal) {
    modal.addEventListener('mousedown', function (e) {
      if (e.target === modal) closeModal();
    });
  }

  /* Clear any per-field error message and its aria wiring. */
  function clearFieldErrors(form) {
    form.querySelectorAll('.field-error').forEach(function (node) { node.remove(); });
    form.querySelectorAll('[aria-invalid]').forEach(function (node) {
      node.setAttribute('aria-invalid', 'false');
      var describedBy = (node.getAttribute('aria-describedby') || '')
        .split(' ').filter(function (id) { return id && !/-error$/.test(id); }).join(' ');
      if (describedBy) node.setAttribute('aria-describedby', describedBy);
      else node.removeAttribute('aria-describedby');
    });
  }

  /**
   * Attach an error message directly beneath its field and wire it to the input
   * with aria-describedby, so a screen reader announces the reason along with
   * the field rather than leaving it in a status line elsewhere in the dialog.
   */
  function setFieldError(form, name, message) {
    var field = form.querySelector('[name="' + name + '"]');
    if (!field) return null;

    var id = (field.id || name) + '-error';
    var error = document.createElement('p');
    error.className = 'field-error';
    error.id = id;
    error.textContent = message;

    field.setAttribute('aria-invalid', 'true');
    var describedBy = (field.getAttribute('aria-describedby') || '').split(' ').filter(Boolean);
    if (describedBy.indexOf(id) === -1) describedBy.push(id);
    field.setAttribute('aria-describedby', describedBy.join(' '));

    var container = field.closest('.field') || field.parentNode;
    container.appendChild(error);
    return field;
  }

  function validateCallForm(form) {
    var name = form.querySelector('[name="name"]');
    return !name.value.trim() || name.value.trim().length < 2 ? [{ field: 'name', message: 'Enter your name.' }] : [];
  }

  /* The closing form: name and an optional note. The email and store came with the check. */
  if (modalForm) {
    modalForm.addEventListener('submit', function (e) {
      e.preventDefault();
      if (modalForm.dataset.busy === '1') return;
      var submit = modalForm.querySelector('[type="submit"]');
      modalStatus.textContent = '';
      modalStatus.className = 'form-status';
      clearFieldErrors(modalForm);

      var problems = validateCallForm(modalForm);
      if (problems.length) {
        var field = setFieldError(modalForm, problems[0].field, problems[0].message);
        modalStatus.textContent = 'Please correct the highlighted field.';
        modalStatus.className = 'form-status is-error';
        if (field) field.focus();
        return;
      }

      modalForm.dataset.busy = '1';
      submit.disabled = true;
      submit.dataset.label = submit.dataset.label || submit.textContent;
      submit.textContent = 'Sending\u2026';

      var payload = {
        source: 'checker',
        intent: 'call',
        firstName: modalForm.querySelector('[name="name"]').value.trim(),
        email: state.email,
        website: state.url,
        message: modalForm.querySelector('[name="message"]').value.trim() || undefined,
        consent: true,
        company_website: modalForm.querySelector('[name="company_website"]').value,
        formLoadedAt: modalForm.querySelector('[name="formLoadedAt"]').value,
      };
      waitForToken(modalForm, 10000).then(function (token) {
        if (token) payload.turnstileToken = token;
        return window.Accessrank.post('/api/lead', payload);
      }).then(function () {
        modalForm.hidden = true;
        modalSuccess.hidden = false;
        var target = document.getElementById('call-success-email');
        if (target) target.textContent = state.email || 'your email';
        modalSuccess.focus();
      }).catch(function (err) {
        if (err.field && modalForm.querySelector('[name="' + err.field + '"]')) {
          var f = setFieldError(modalForm, err.field, err.message);
          modalStatus.textContent = 'Please correct the highlighted field.';
          modalStatus.className = 'form-status is-error';
          if (f) f.focus();
        } else {
          modalStatus.textContent = err.message;
          modalStatus.className = 'form-status is-error';
          modalStatus.setAttribute('tabindex', '-1');
          modalStatus.focus();
        }
        resetTurnstileIn(modal);
      }).finally(function () {
        modalForm.dataset.busy = '0';
        submit.disabled = false;
        submit.textContent = submit.dataset.label || 'Book my free call';
      });
    });
  }

  /* Deep link: /#audit focuses the field so the nav CTA lands somewhere useful. */
  if (location.hash === '#audit' && input) {
    try {
      var stored = sessionStorage.getItem('ar:checked-store');
      if (stored) {
        sessionStorage.removeItem('ar:checked-store');
        var checked = JSON.parse(stored);
        var store = new URL(checked.url);
        var age = Date.now() - checked.time;
        if (!input.value && age >= 0 && age < 60000 && /^https?:$/.test(store.protocol) && !store.username && !store.password) {
          input.value = store.origin + store.pathname;
        }
      }
    } catch (_) { /* Keep the normal empty audit form if storage is unavailable. */ }
    input.focus({ preventScroll: true });
  }
  /* Same-page links to the check (like the one above the plan cards) also land in the field. */
  if (input) {
    document.querySelectorAll('a[href="#audit"]').forEach(function (a) {
      a.addEventListener('click', function () { setTimeout(function () { input.focus({ preventScroll: true }); }, 50); });
    });
  }
}());
