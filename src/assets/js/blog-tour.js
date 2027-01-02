/* Accessrank: the blog builder tour on /food ([data-blog-tour]).
 *
 * Real screens from the Blog tab of the client portal (made-up brand), with a cursor that works through one post: pick a
 * start, type a topic, read the draft, take a headline, check the claims, add a photo, approve, see it live. Bundled
 * after GSAP (vendor/gsap.min.js) into one file by build.mjs, only on pages marked `blogTour`.
 *
 * - The screens are pictures. What changes on a screen (typed words, ticks, a new headline) is a piece of the "after"
 *   picture laid over the "before" one, so everything shown is the real interface. To retake them, see docs/client-blog.md.
 * - It plays while it is in view, loops, and has a pause button (WCAG 2.2.2). The step buttons jump to a screen.
 * - With reduced motion set, nothing moves: the step buttons switch between still screens.
 * - The stage is a picture to screen readers, with one description.
 */
(function () {
  'use strict';
  var root = document.querySelector('[data-blog-tour]');
  if (!root || !window.gsap) return;
  root.hidden = false;
  var gsap = window.gsap;
  var stage = root.querySelector('.bt-stage'); var arrow = root.querySelector('.bt-arrow'); var ring = root.querySelector('.bt-ring');
  var steps = [].slice.call(root.querySelectorAll('.bt-steps button')); var pause = root.querySelector('[data-bt-pause]');
  var screen = {}; [].forEach.call(root.querySelectorAll('.bt-scr'), function (el) { screen[el.getAttribute('data-s')] = el; });
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var W; var H; var small; var tl; var at; var view; var now;

  /* A piece of another picture, in the same place. `from` is the picture, `top` how far down the page it starts. */
  function piece(on, from, top, x, y, w, h, name) {
    var box = document.createElement('div'); var img = screen[from].querySelector('img').cloneNode();
    box.className = 'bt-piece' + (name ? ' ' + name : ''); box.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px';
    img.style.cssText = 'left:' + -x + 'px;top:' + (top - y) + 'px'; box.appendChild(img); screen[on].appendChild(box); return box;
  }
  var P = {
    topic: piece('setup', 'filled', 0, 38, 344, 412, 32, 'bt-typing'), product: piece('setup', 'filled', 0, 24, 980, 28, 28), more: piece('setup', 'filled', 0, 478, 1282, 28, 28),
    title: piece('draft', 'claims', 0, 24, 331, 790, 62), photo: piece('claims', 'approve', 1240, 858, 1298, 326, 222), alt: piece('claims', 'approve', 1240, 866, 1630, 282, 32, 'bt-typing'),
    t0: piece('claims', 'approve', 1240, 856, 1829, 28, 28), t1: piece('claims', 'approve', 1240, 856, 1873, 28, 28), t2: piece('claims', 'approve', 1240, 856, 1918, 28, 28),
    go: piece('claims', 'approve', 1240, 850, 1962, 350, 250)
  };

  /* A view is [left, top, width] of the page, as if scrolled there and zoomed. Each step gives one for a wide stage and one for a phone. */
  function place(v) { var s = W / v[2]; return { x: -v[0] * s, y: -v[1] * s, scale: s }; }
  function spot(x, y) { var s = W / view[2]; return { x: (x - view[0]) * s, y: (y - view[1]) * s }; }
  function show(name, wide, phone, seconds) { // change screens
    var old = now; now = name; view = small ? phone : wide;
    tl.set(screen[name], place(view), at);
    tl.to(screen[name], { autoAlpha: 1, duration: seconds || 0.35 }, at);
    if (old) tl.set(screen[old], { autoAlpha: 0 }, at + (seconds || 0.35));
    at += seconds || 0.35;
  }
  function look(wide, phone, seconds) { view = small ? phone : wide; tl.to(screen[now], Object.assign({ duration: seconds || 1, ease: 'power2.inOut' }, place(view)), at); at += seconds || 1; }
  function click(x, y, seconds) {
    var p = spot(x, y); var d = seconds || 0.8;
    tl.to(arrow, { x: p.x, y: p.y, duration: d, ease: 'power2.inOut' }, at); at += d + 0.1;
    tl.set(ring, { x: p.x, y: p.y }, at); tl.fromTo(ring, { scale: 0.3, opacity: 0.9 }, { scale: 1.5, opacity: 0, duration: 0.5, ease: 'power2.out' }, at);
    tl.to(arrow, { scale: 0.82, duration: 0.1, yoyo: true, repeat: 1 }, at); at += 0.22;
  }
  function reveal(el, seconds) { tl.to(el, { opacity: 1, duration: seconds || 0.05 }, at); at += seconds || 0.05; }
  function type(el, letters, seconds) { var w = parseFloat(el.style.width); tl.set(el, { opacity: 1 }, at); tl.fromTo(el, { width: 2 }, { width: w, duration: seconds, ease: 'steps(' + letters + ')' }, at); at += seconds; }
  function wait(seconds) { at += seconds; }
  function step(i) { if (i) tl.addLabel('e' + (i - 1), at - 0.1); tl.addLabel('s' + i, at); }

  function build() {
    W = stage.clientWidth; H = stage.clientHeight; small = window.matchMedia('(max-width: 860px)').matches; at = 0; now = null;
    tl = gsap.timeline({ repeat: -1, repeatDelay: 0.2, paused: true, onUpdate: mark });
    gsap.set(Object.keys(screen).map(function (k) { return screen[k]; }), { autoAlpha: 0, x: 0, y: 0, scale: 1 });
    gsap.set(Object.keys(P).map(function (k) { return P[k]; }), { opacity: 0 });
    gsap.set(arrow, { x: W * 0.7, y: H * 0.85, scale: 1 }); gsap.set(ring, { opacity: 0 });

    step(0); show('begin', [-60, 8, 1036], [0, 60, 500], 0.5); wait(1.5); look([-60, 186, 1036], [440, 200, 476]); wait(0.5); click(545, 402); wait(0.3);
    step(1); show('setup', [-60, 180, 1036], [0, 200, 500]); wait(0.4); click(200, 362); type(P.topic, 51, 2.3); wait(0.5);
    look([-60, 850, 1036], [0, 800, 500], 1.2); click(37, 994); reveal(P.product); wait(0.7);
    look([-60, 1518 - 1036 * H / W, 1036], [400, 1090, 516], 1); click(491, 1296); reveal(P.more); wait(0.4); look([-60, 1518 - 1036 * H / W, 1036], [0, 1060, 500], small ? 0.7 : 0.01); click(92, 1466); wait(0.4);
    step(2); show('draft', [0, 150, 1208], [0, 250, 620]); wait(1.6); look([0, 520, 1208], [0, 640, 620], 1.4); wait(1.8);
    step(3); look([0, 232, 1208], [770, 430, 438], 1); wait(0.4); click(1160, 641); look([0, 232, 1208], [0, 220, 620], small ? 0.8 : 0.01); reveal(P.title); tl.fromTo(P.title, { '--glow': 1 }, { '--glow': 0, duration: 1.4, ease: 'power1.in' }, at); wait(1.7);
    step(4); look([0, 232, 1208], [770, 420, 438], small ? 0.9 : 0.01); click(921, 510); show('claims', [0, 232, 1208], [770, 420, 438], 0.3); wait(0.3); look([452, 548, 752], [780, 556, 420], 1.1); wait(3);
    step(5); look([330, 1298, 860], [780, 1262, 420], 1.5); click(930, 1547); reveal(P.photo, 0.4); wait(0.5); click(960, 1646, 0.6); type(P.alt, 34, 1.7); wait(0.9);
    step(6); look([348, 1750, 860], [780, 1766, 420], 1); click(869, 1843); reveal(P.t0); click(869, 1887, 0.45); reveal(P.t1); click(869, 1932, 0.45); reveal(P.t2); reveal(P.go); wait(0.5); click(938, 2032, 0.6); wait(0.4);
    step(7); show('live', [-60, 150, 1036], [440, 150, 476]); wait(0.8); click(868, 556, 1); wait(0.2); show('store', [0, 0, 1152], [126, 0, 900], 0.4); wait(3.4);
    tl.addLabel('e7', at - 0.1); tl.to(arrow, { opacity: 0, duration: 0.2 }, at - 3.2); tl.to(screen.store, { autoAlpha: 0, duration: 0.4 }, at);
    tl.time(0.5); // the first screen is already there, so the stage is never empty
  }
  var current = -1;
  function mark() {
    var t = tl.time(); var n = 0; for (var i = 0; i < 8; i++) if (t >= tl.labels['s' + i] - 0.01) n = i;
    if (n === current) return; current = n;
    steps.forEach(function (b, k) { if (k === n) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
  }

  build();
  var stopped = reduce; var visible = false;
  function still(i) { tl.pause(); tl.time(tl.labels['e' + i]); mark(); }
  function sync() { if (stopped || !visible) tl.pause(); else tl.play(); }
  function label() { pause.textContent = stopped ? 'Play animation' : 'Pause animation'; }
  if (reduce) { still(0); pause.hidden = true; }
  label();
  pause.addEventListener('click', function () { stopped = !stopped; label(); sync(); });
  steps.forEach(function (b, i) { b.addEventListener('click', function () { if (stopped) still(i); else { tl.time(tl.labels['s' + i] + 0.01); mark(); sync(); } }); });
  if ('IntersectionObserver' in window) new IntersectionObserver(function (es) { visible = es[es.length - 1].isIntersecting; sync(); }, { threshold: 0.25 }).observe(stage); else { visible = true; sync(); }

  // Rebuilt for the new size when the window changes, and put back where it was.
  var timer; var width = window.innerWidth; var height = window.innerHeight;
  window.addEventListener('resize', function () {
    // A phone's address bar sliding away changes only the height; that is no reason to start over.
    if (window.innerWidth === width && (small || window.innerHeight === height)) return;
    clearTimeout(timer); timer = setTimeout(function () {
      width = window.innerWidth; height = window.innerHeight; var i = Math.max(0, current);
      [P.topic, P.alt].forEach(function (el, k) { el.style.width = (k ? 282 : 412) + 'px'; });
      tl.kill(); build(); if (reduce) still(i); else tl.time(tl.labels['s' + i] + 0.01); mark(); sync();
    }, 160);
  });
})();
