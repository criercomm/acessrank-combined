/*
 * food.js: behaviour for /food only. Plays the silent animations while they are on screen and gives
 * each a pause button (WCAG 2.2.2). data-food-loop="once" plays a clip under five seconds one time, so it needs no button. Visitors who ask for less motion get a still picture and a play button.
 * Every selector is page-specific, so it is a no-op on every other page.
 */
(function () {
  'use strict';
  var loops = document.querySelectorAll('[data-food-loop]');
  if (!loops.length) return;
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  Array.prototype.forEach.call(loops, function (box) {
    var video = box.querySelector('video');
    var once = box.getAttribute('data-food-loop') === 'once';
    var button = (box.closest('section') || box).querySelector('.fd-pause');
    var stopped = reduce; // true once the visitor (or their motion setting) says no
    var visible = false;

    // A clip with a square phone version needs a square loading picture too, or the wide one is cropped in half.
    // Same breakpoint as the clip's <source media>.
    // The browser picks the clip once, so when the window crosses the breakpoint, load the right one.
    if (video.dataset.posterSmall && window.matchMedia) {
      var small = window.matchMedia('(max-width: 860px)');
      var wide = { poster: video.poster, still: video.dataset.still };
      var fit = function () {
        video.dataset.still = small.matches ? video.dataset.stillSmall : wide.still;
        video.poster = stopped ? video.dataset.still : (small.matches ? video.dataset.posterSmall : wide.poster);
      };
      fit();
      if (small.addEventListener) small.addEventListener('change', function () { fit(); video.load(); sync(); });
    }

    function label() { if (button) button.textContent = stopped ? 'Play animation' : 'Pause animation'; }
    function sync() {
      if (visible && !stopped && !(once && video.ended)) {
        var p = video.play();
        // A browser that refuses autoplay (low power mode) leaves the button offering Play.
        if (p && p.catch) p.catch(function (err) { if (err && err.name === 'NotAllowedError') { stopped = true; still(); label(); } });
      } else { video.pause(); }
    }
    function still() { if (video.dataset.still) video.poster = video.dataset.still; }
    if (reduce) still();
    if (once) button = null;
    if (button) {
      button.hidden = false;
      label();
      button.addEventListener('click', function () { stopped = !stopped; label(); sync(); });
    }
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        visible = entries[entries.length - 1].isIntersecting;
        sync();
      }, { threshold: 0.25 }).observe(box);
    } else { visible = true; sync(); }
  });
})();

/* Pop-ups with more detail. The browser's own <dialog> keeps the keyboard inside, closes on Escape and
 * returns the visitor to the button they pressed. A click outside the box closes it too. */
(function () {
  'use strict';
  Array.prototype.forEach.call(document.querySelectorAll('[data-food-dialog]'), function (button) {
    var dialog = document.getElementById(button.getAttribute('data-food-dialog'));
    if (!dialog || !dialog.showModal) return;
    button.hidden = false;
    button.addEventListener('click', function () { dialog.showModal(); dialog.scrollTop = 0; });
    dialog.addEventListener('click', function (e) {
      if (e.target !== dialog) return;
      var r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    });
  });
})();

/* The short store check in the hero. It fills in the full checker further down the page and runs that,
 * so there is one scan, one dialog and one set of rules. */
(function () {
  'use strict';
  var form = document.querySelector('[data-fd-check]');
  if (!form) return;
  var url = document.getElementById('hero-url');
  var email = document.getElementById('hero-email');
  var error = document.getElementById('hero-err');

  function fail(field, message) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', 'hero-err');
    error.textContent = message;
    field.focus();
  }
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    [url, email].forEach(function (f) { f.removeAttribute('aria-invalid'); f.removeAttribute('aria-describedby'); });
    error.textContent = '';
    if (!url.value.trim()) return fail(url, 'Enter the address of the store you want to check.');
    // Same loose test as audit.js: the server has the final say.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.value.trim())) return fail(email, 'Enter your email to run the check.');
    var fullUrl = document.getElementById('audit-url');
    var fullEmail = document.getElementById('audit-email');
    var run = document.getElementById('audit-submit');
    if (!fullUrl || !fullEmail || !run) { window.location.href = '/home#audit'; return; }
    fullUrl.value = url.value.trim();
    fullEmail.value = email.value.trim();
    run.dataset.notice = 'short'; // the words they saw were the ones under this form
    run.click();
  });
})();
