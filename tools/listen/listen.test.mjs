import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, report } from './listen.mjs';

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
