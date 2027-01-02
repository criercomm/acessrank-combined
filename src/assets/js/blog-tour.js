/* Accessrank — the blog builder tour on /food ([data-blog-tour]).
 *
 * A camera moves over a 1600 by 900 board of screens: it types a topic, ticks the boxes and follows one post from an
 * idea to the store. Bundled after GSAP (vendor/gsap.min.js) into one file by build.mjs, only on pages marked `blogTour`.
 *
 * - It plays while it is in view, loops, and has a pause button (WCAG 2.2.2). The step buttons jump to a screen.
 * - With reduced motion set, nothing moves: the first screen shows and the step buttons switch between still screens.
 * - The stage is a picture to screen readers, with one description; its words are decoration and aria-hidden.
 */
(function () {
  'use strict';
  var root = document.querySelector('[data-blog-tour]');
  if (!root || !window.gsap) return;
  root.hidden = false;
  var gsap = window.gsap;
  var stage = root.querySelector('.bt-stage'); var cam = root.querySelector('.bt-cam');
  var wins = [].slice.call(root.querySelectorAll('.bt-win')); var steps = [].slice.call(root.querySelectorAll('.bt-steps button')); var pause = root.querySelector('[data-bt-pause]');
  var $ = function (name) { return root.querySelector('[data-bt="' + name + '"]'); };
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var TOPIC = 'A fast weeknight pasta with our roasted tomato sauce'; var ALT = 'Rigatoni in tomato sauce with basil, in a pale blue bowl';
  var W; var H; var small;

  // Measured against the board itself, so a zoomed page (large.css) needs no special case.
  function measure() {
    gsap.set(cam, { clearProps: 'transform' });
    var unit = cam.getBoundingClientRect().width / 1600; var box = stage.getBoundingClientRect();
    W = box.width / unit; H = box.height / unit; small = window.matchMedia('(max-width: 860px)').matches;
  }

  /* Where the camera looks at each step: [middle x, middle y, board width in view], then the same for a phone, where it goes closer. */
  var VIEW = [
    [[520, 310, 1180], [320, 335, 660]], [[690, 410, 1180], [540, 420, 750]], [[860, 480, 1230], [700, 410, 730]], [[370, 630, 860], [370, 630, 690]],
    [[1210, 255, 900], [1210, 255, 750]], [[830, 650, 900], [710, 745, 640]], [[1230, 600, 860], [1230, 600, 710]], [[790, 440, 1330], [790, 440, 980]]
  ];
  function camera(v) {
    var c = small ? v[1] : v[0]; var s = W / c[2];
    // A stage that is flatter than the board shows less height, so step back until the same height fits.
    if (!small) s = Math.min(s, H / (c[2] * 9 / 16));
    return { x: W / 2 - c[0] * s, y: H / 2 - c[1] * s, scale: s };
  }

  var tl;
  function build() {
    measure();
    var typed = { topic: 0, alt: 0 };
    // The letters are written on every tick, not only while typing, so a jump or a new loop never leaves old words behind.
    function write() { $('topic').textContent = TOPIC.slice(0, Math.round(typed.topic)); $('alt').textContent = ALT.slice(0, Math.round(typed.alt)); }
    function type(name, words, at, seconds) { var o = { duration: seconds, ease: 'none' }; o[name] = words.length; tl.to(typed, o, at); }
    // A switch is a zero-length tween, so jumping and looping back always leave the right state.
    function on(el, at, off) { tl.to(el, { duration: 0.001, attr: { 'class': off ? el.className.replace(/ ?\bon\b/, '') : el.className.replace(/ ?\bon\b/, '') + ' on' } }, at); }
    function press(el, at) { tl.to(el, { scale: 0.94, duration: 0.14, yoyo: true, repeat: 1, ease: 'power1.inOut' }, at); }

    tl = gsap.timeline({ repeat: -1, repeatDelay: 0.3, paused: true, onUpdate: function () { write(); mark(); } });
    gsap.set(wins, { opacity: 0, y: 70 }); gsap.set(cam, camera(VIEW[0]));
    function enter(i, hold) {
      var name = 's' + i; tl.addLabel(name, i ? '>' : 0);
      if (i) { tl.to(wins[i - 1], { opacity: 0.32, duration: 0.8 }, name); if (i > 1) tl.to(wins[i - 2], { opacity: 0.12, duration: 0.8 }, name); tl.to(cam, Object.assign({ duration: 1.25, ease: 'power3.inOut' }, camera(VIEW[i])), name); }
      tl.to(wins[i], { opacity: 1, y: 0, duration: 0.95, ease: 'power3.out' }, name + (i ? '+=0.25' : ''));
      tl.addLabel('e' + i, name + '+=' + hold);
      return name + '+=';
    }
    var a;
    a = enter(0, 3); press($('begin'), a + 2.3); tl.to({}, { duration: 0.01 }, a + 3);
    a = enter(1, 6.2); type('topic', TOPIC, a + 1.3, 2.3); on($('product'), a + 4.2); press($('draft'), a + 5.4); tl.to({}, { duration: 0.01 }, a + 6.2);
    a = enter(2, 5.6); on($('h0'), a + 4.1); tl.to({}, { duration: 0.01 }, a + 5.6);
    a = enter(3, 4.4); on($('p0'), a + 1.4); on($('p0'), a + 2.6, true); on($('p1'), a + 2.6); tl.to({}, { duration: 0.01 }, a + 4.4);
    a = enter(4, 5.8); [0, 1, 2].forEach(function (n) { tl.fromTo($('c' + n), { opacity: 0 }, { opacity: 1, duration: 0.45 }, a + (1.4 + n * 0.9)); }); tl.to({}, { duration: 0.01 }, a + 5.8);
    a = enter(5, 5); type('alt', ALT, a + 1.4, 2.2); tl.to({}, { duration: 0.01 }, a + 5);
    a = enter(6, 5); [0, 1, 2].forEach(function (n) { on($('t' + n), a + (1.4 + n * 0.65)); }); tl.to($('approve'), { opacity: 1, duration: 0.3 }, a + 3.2); press($('approve'), a + 4); tl.to({}, { duration: 0.01 }, a + 5);
    a = enter(7, 5.2); tl.fromTo($('live'), { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.5, ease: 'power2.out' }, a + 1.8); tl.to({}, { duration: 0.01 }, a + 5.2);
    tl.addLabel('end', '>').to(wins, { opacity: 0, duration: 0.5 }, 'end');
    tl.time(0.95); // the first screen is already there, so the stage is never empty
  }
  var current = -1;
  function mark() {
    var t = tl.time(); var now = 0; for (var i = 0; i < 8; i++) if (t >= tl.labels['s' + i] - 0.01) now = i;
    if (now === current) return; current = now;
    steps.forEach(function (b, n) { if (n === now) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
  }

  build();
  var stopped = reduce; var visible = false;
  function still(i) { tl.pause(); tl.time(tl.labels['e' + i] - 0.05); mark(); }
  function sync() { if (stopped || !visible) tl.pause(); else tl.play(); }
  function label() { pause.textContent = stopped ? 'Play animation' : 'Pause animation'; }
  if (reduce) { still(0); pause.hidden = true; }
  label();
  pause.addEventListener('click', function () { stopped = !stopped; label(); sync(); });
  steps.forEach(function (b, i) { b.addEventListener('click', function () { if (stopped) still(i); else { tl.time(tl.labels['s' + i]); mark(); sync(); } }); });
  if ('IntersectionObserver' in window) new IntersectionObserver(function (es) { visible = es[es.length - 1].isIntersecting; sync(); }, { threshold: 0.25 }).observe(stage); else { visible = true; sync(); }

  // Rebuilt for the new size when the window changes, and put back where it was.
  var timer; var width = window.innerWidth; var height = window.innerHeight;
  window.addEventListener('resize', function () {
    // A phone's address bar sliding away changes only the height; that is no reason to start over.
    if (window.innerWidth === width && (small || window.innerHeight === height)) return;
    clearTimeout(timer); timer = setTimeout(function () {
      width = window.innerWidth; height = window.innerHeight; var t = tl.time(); tl.time(0).kill(); gsap.set(wins.concat([cam]), { clearProps: 'transform,opacity' }); build(); tl.time(t); mark(); sync();
    }, 160);
  });
})();
