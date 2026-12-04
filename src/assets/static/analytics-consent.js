/* Basic opt-in analytics. No Google script, cookies or pings before consent. */
(() => {
  'use strict';
  const script = document.currentScript;
  const id = script?.dataset.measurementId;
  const allowed = (script?.dataset.pages || '').split('|');
  const path = location.pathname.replace(/\/$/, '') || '/';
  if (!/^G-[A-Z0-9]+$/.test(id || '') || !allowed.includes(path) || window.self !== window.top) return;
  const key = 'accessrank.analytics-consent.v2';
  const disabled = 'ga-disable-' + id;
  const privacyUrl = script.dataset.privacy;
  let state = null, loaded = false;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved?.expires > Date.now()) state = saved.choice;
    if (!saved) {
      const previous = JSON.parse(localStorage.getItem('accessrank.analytics-consent.v1'));
      if (previous?.expires > Date.now() && previous.choice === 'rejected') state = 'rejected';
    }
  } catch {}
  window[disabled] = state !== 'accepted';
  function save(choice) {
    state = choice;
    try { localStorage.setItem(key, JSON.stringify({choice, expires: Date.now() + 180 * 86400000})); } catch {}
  }
  function clearCookies() {
    const names = document.cookie.split(';').map(x => x.trim().split('=')[0]).filter(x => /^_ga(?:_|$)/.test(x));
    const host = location.hostname;
    const domains = ['', host, '.' + host];
    for (const name of names) for (const domain of domains) document.cookie = name + '=; Max-Age=0; Path=/; SameSite=Lax' + (domain ? '; Domain=' + domain : '');
  }
  // Withdraw consent in place. Never reload the page for this: a reload throws away whatever the
  // visitor is looking at (scanner results, an open dialog, a half-filled form). ga-disable plus a
  // denied consent update stops all further sends from the tag that is already loaded.
  function revoke() {
    window[disabled] = true;
    try { if (window.gtag) window.gtag('consent', 'update', {analytics_storage:'denied'}); } catch {}
    clearCookies();
  }
  function start() {
    if (loaded || state !== 'accepted' || document.documentElement.classList.contains('gate-locked')) return;
    loaded = true;
    window[disabled] = false;
    window.dataLayer = window.dataLayer || [];
    const gtag = function () { window.dataLayer.push(arguments); };
    window.gtag = gtag;
    gtag('consent', 'default', {analytics_storage:'granted', ad_storage:'denied', ad_user_data:'denied', ad_personalization:'denied'});
    gtag('set', 'ads_data_redaction', true);
    gtag('set', 'url_passthrough', false);
    gtag('js', new Date());
    const page = {page_location:location.origin + path, page_referrer:'', page_title:document.title};
    try {
      const referrer = new URL(document.referrer);
      if (['http:', 'https:'].includes(referrer.protocol) && referrer.origin !== location.origin) {
        page.page_referrer = referrer.origin;
      }
    } catch { /* Direct visits have no referrer. */ }
    // Pass campaign labels separately. The full query string may contain private form data.
    const params = new URLSearchParams(location.search);
    const campaign = {};
    for (const [param, field] of Object.entries({utm_source:'campaign_source', utm_medium:'campaign_medium', utm_campaign:'campaign_name'})) {
      const label = params.get(param);
      if (label && /^[a-z0-9][a-z0-9_-]{0,99}$/i.test(label)) campaign[field] = label;
    }
    const options = {...page, ...campaign, send_page_view:false,
      allow_google_signals:false, allow_ad_personalization_signals:false, cookie_expires:15552000, cookie_update:false};
    gtag('config', id, options);
    gtag('event', 'page_view', {send_to:id, ...page});
    const tag = document.createElement('script');
    tag.async = true; tag.id = 'accessrank-google-tag';
    tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
    document.head.appendChild(tag);
  }
  function mount() {
    if (document.getElementById('analytics-choice')) return;
    const panel = document.createElement('section');
    panel.id = 'analytics-choice'; panel.className = 'analytics-choice';
    panel.setAttribute('aria-label', 'Analytics privacy choices');
    panel.innerHTML = '<p><strong>Your analytics choice</strong><br>With your permission, Google Analytics measures visits to our public pages, including the referring website and campaign labels. You can change your choice at any time.</p><div class="analytics-actions"><button type="button" data-choice="accepted">Accept analytics</button><button type="button" data-choice="rejected">Reject</button><a class="analytics-privacy">Privacy details</a></div>';
    panel.querySelector('a').href = privacyUrl;
    const settings = document.createElement('button');
    settings.type = 'button'; settings.className = 'analytics-settings'; settings.textContent = 'Analytics settings';
    settings.setAttribute('aria-controls',panel.id);
    settings.addEventListener('click', () => { panel.hidden = false; panel.querySelector('button').focus(); });
    panel.addEventListener('click', e => {
      const choice = e.target.closest('button[data-choice]')?.dataset.choice;
      if (!choice) return;
      if (choice === 'rejected') {
        save(choice); revoke(); panel.hidden = true;
      } else {
        save(choice); panel.hidden = true;
        // Re-accepting after a withdrawal in the same visit: the tag is already loaded, so just switch it back on.
        if (loaded) { window[disabled] = false; try { window.gtag('consent', 'update', {analytics_storage:'granted'}); } catch {} }
        start();
      }
      settings.focus({ preventScroll: true }); // the control is in the footer, far from the banner; do not scroll there
    });
    panel.hidden = state === 'accepted' || state === 'rejected';
    document.body.append(panel);
    // The "Analytics settings" control lives in the footer as a plain link, so it never floats over content and
    // stays available for as long as the privacy page promises ("change your choice at any time").
    const legal = document.querySelector('.footer-legal');
    if (legal) {
      const row = document.createElement('p');
      row.className = 'footer-copy footer-choices';
      row.append(settings);
      legal.append(row);
    } else {
      (document.getElementById('deck-text') || document.body).append(settings);
    }
    if (state === 'rejected') clearCookies();
    start();
  }
  function ready() {
    mount();
    if (document.documentElement.classList.contains('gate-locked')) {
      const observer = new MutationObserver(() => { if (!document.documentElement.classList.contains('gate-locked')) { observer.disconnect(); start(); } });
      observer.observe(document.documentElement,{attributes:true,attributeFilter:['class']});
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded',ready,{once:true}); else ready();
  window.addEventListener('storage', e => {
    if (e.key !== key) return;
    let choice; try { choice = JSON.parse(e.newValue)?.choice; } catch {}
    state = choice;
    if (choice !== 'accepted') revoke();
  });
})();
