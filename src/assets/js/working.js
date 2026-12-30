/* /working-with-us: steps through the sample screens. Without this script all four show, one under another. */
(function () {
  var root = document.querySelector('[data-medley]');
  if (!root) return;
  var scenes = [].slice.call(root.querySelectorAll('[data-scene]'));
  var tabs = [].slice.call(root.querySelectorAll('[data-go]'));
  var pause = root.querySelector('[data-pause]');
  var still = window.matchMedia('(prefers-reduced-motion: reduce)');
  var at = 0; var stopped = false; var hover = false; var focus = false; var seen = !('IntersectionObserver' in window);

  function hold() { root.classList.toggle('is-held', stopped || hover || focus || !seen); }
  function show(n) {
    at = (n + scenes.length) % scenes.length;
    scenes.forEach(function (s, i) { s.hidden = i !== at; });
    tabs.forEach(function (t, i) { t.setAttribute('aria-pressed', i === at ? 'true' : 'false'); });
  }
  function auto(on) {
    root.classList.toggle('is-auto', on);
    pause.textContent = on && !stopped ? 'Pause' : 'Play';
  }
  function motion() {
    pause.hidden = still.matches;
    auto(!still.matches && !stopped);
  }

  root.classList.add('is-ready');
  root.querySelector('[data-medley-controls]').hidden = false;
  show(0); motion(); hold();

  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () { show(i); stopped = true; root.classList.remove('is-held'); auto(false); });
  });
  pause.addEventListener('click', function () {
    if (!root.classList.contains('is-auto')) { stopped = false; show(at); auto(false); void root.offsetWidth; auto(true); }
    else { stopped = !stopped; pause.textContent = stopped ? 'Play' : 'Pause'; }
    hold();
  });
  root.addEventListener('animationend', function (e) {
    if (e.animationName === 'wwu-bar' && !stopped) show(at + 1);
  });
  scenes.forEach(function (s) {
    s.addEventListener('mouseenter', function () { hover = !stopped; hold(); });
    s.addEventListener('mouseleave', function () { hover = false; hold(); });
  });
  if (still.addEventListener) still.addEventListener('change', motion);
  if (!seen) new IntersectionObserver(function (list) { seen = list[0].isIntersecting; hold(); }, { threshold: 0.2 }).observe(root);
}());
