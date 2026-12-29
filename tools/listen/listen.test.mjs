import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, report } from './listen.mjs';
import { hearCart, CART_WINDOW_MS } from './cart-speech.mjs';

for (const name of ['NVDA', 'VoiceOver']) {
  test(`${name} captures a second announcement after a long gap with one activation`, async (t) => {
    let clock = 0;
    const keys = [];
    const log = ['Previous action'];
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => { clock += ms; queueMicrotask(fn); });
    const reader = {
      name,
      spokenPhraseLog: async () => log,
      async capture(action, options) {
        await action();
        // NVDA listens during the action. VoiceOver exposes the most recent caption.
        if (name === 'NVDA') {
          assert.equal(options.capture, true);
          log.push(clock >= 6500 ? 'unavailable. Soup added' : 'unavailable');
        } else {
          assert.equal(options.capture, 'initial');
          log.push(clock >= 6500 ? 'Soup added' : 'unavailable');
        }
      },
    };
    const page = { keyboard: { press: async k => keys.push(k) } };
    const result = await hearCart(page, reader, { evaluate: async () => true });
    assert.deepEqual(keys, ['Enter']);
    assert.equal(clock, CART_WINDOW_MS);
    assert.deepEqual(result, name === 'NVDA' ? ['unavailable. Soup added'] : ['unavailable', 'Soup added']);
  });
}

test('does not activate a different control if focus moves', async () => {
  const reader = { name: 'NVDA', spokenPhraseLog: async () => [], capture: action => action() };
  await assert.rejects(hearCart({}, reader, { evaluate: async () => false }), /Focus left/);
});

test('practice reader keeps its keyboard path and ignores prior speech', async () => {
  const log = ['Before'];
  const reader = { practice: true, spokenPhraseLog: async () => log, press: async () => log.push('Added') };
  assert.deepEqual(await hearCart({}, reader), ['Added']);
});

// Replay focus as exposed by the page, separately from what the reader announces.
async function replay(t, stops, { name = 'NVDA', headings = ['Heading level 1, Food'], ...limits } = {}) {
  t.mock.method(globalThis, 'setTimeout', (fn) => queueMicrotask(fn));
  const phrases = [];
  let current;
  const page = {
    async goto() {},
    async evaluate(fn, url) { return url ? null : current; },
  };
  const reader = {
    name,
    async spokenPhraseLog() { return phrases; },
    async navigateToWebContent() {},
    async nextHeading() { phrases.push(headings.shift() ?? 'No next heading'); },
    async press(key) {
      if (key === 'Escape') return;
      assert.equal(key, name === 'VoiceOver' ? 'Option+Tab' : 'Tab');
      current = stops.shift();
      if (current) phrases.push(current.said);
    },
  };
  return listen({ reader, page, url: 'https://example.org/food', log() {}, ...limits });
}

const home = { key: 1, element: 'a', said: 'Home link' };
const video = { key: 2, element: 'video.fd-video', said: 'Play button' };
const email = { key: 3, element: 'input#email', said: 'Work email' };

for (const name of ['NVDA', 'VoiceOver']) {
  test(`${name} continues past native controls to the form, including after 60 tabs`, async (t) => {
    const links = Array.from({ length: 60 }, (_, i) => ({ key: i + 10, element: 'a', said: 'Link ' + i }));
    const result = await replay(t, [home, video, { ...video, said: 'Mute button' }, ...links, email, home], { name });
    assert.equal(result.tabs[2].said, 'Mute button');
    assert.equal(result.tabs.at(-1).said, 'Work email');
    assert.match(result.notes[0], /returned to a \(stop 1\)/);
  });
}

test('repeated media cannot spin forever, even with changing speech', async (t) => {
  const result = await replay(t, Array.from({length: 25}, (_, i) => ({ ...video, said: 'Time ' + i })));
  assert.equal(result.tabs.length, 16);
  assert.match(report(result), /keyboard trap/);
});

test('an ordinary repeated control still stops the walk', async (t) => {
  const result = await replay(t, [home, email, email]);
  assert.equal(result.tabs.length, 2);
  assert.match(result.notes[0], /stop 2/);
});

test('key and heading limits are visible even with fewer recorded stops', async (t) => {
  const result = await replay(t, [null, home, null, email], { maxTabs: 4, maxHeadings: 1 });
  const html = report(result);
  assert.match(html, /Tab limit reached/);
  assert.match(html, /Heading limit reached/);
  assert.ok(html.indexOf('What was tested') < html.indexOf('To check'));
  assert.match(html, /does not confirm full coverage/);
});

test('Escape still exits a dialog and audio controls remain reachable', async (t) => {
  const dialog = { key: 4, element: 'button', dialog: 'Offer', said: 'Close' };
  const audio = { key: 5, element: 'audio#sample', said: 'Play' };
  const result = await replay(t, [dialog, dialog, audio, audio, email, home, home]);
  assert.equal(result.tabs[3].said, 'Work email');
  assert.match(result.notes[0], /Escape/);
});
