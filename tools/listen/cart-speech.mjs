const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const CART_WINDOW_MS = 12_000;

// Guidepup 0.41.1 records speech during commands. Sleeping after press()
// and then reading the log again cannot recover a delayed announcement.
export async function hearCart(page, reader, add) {
  const from = (await reader.spokenPhraseLog()).length;
  const activate = async () => {
    if (!await add.evaluate((e) => e === document.activeElement && document.hasFocus())) {
      throw new Error('Focus left Add to cart before activation.');
    }
    await page.keyboard.press('Enter');
  };

  if (reader.practice) {
    await reader.press('Enter');
  } else if (/nvda/i.test(reader.name)) {
    // The NVDA listener is attached for the entire capture action. Its
    // one-second quiet timer starts only when this callback returns.
    // No nested reader.press(): that would queue behind the active capture.
    await reader.capture(async () => {
      await activate();
      await wait(CART_WINDOW_MS);
    }, { capture: true });
  } else if (/voiceover/i.test(reader.name)) {
    // VoiceOver samples the current caption AFTER each action. Take short,
    // passive samples without typing again, moving focus or interrupting speech.
    await reader.capture(activate, { capture: 'initial' });
    const until = Date.now() + CART_WINDOW_MS;
    while (Date.now() < until) {
      await reader.capture(() => wait(100), { capture: 'initial' });
    }
  } else {
    throw new Error('Cart speech capture requires NVDA or VoiceOver.');
  }
  const phrases = (await reader.spokenPhraseLog()).slice(from)
    .map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  // A caption can persist through many polls. Keep the order of distinct phrases.
  return phrases.filter((s, i) => !i || s !== phrases[i - 1]);
}
