// The real thing: NVDA on Windows, VoiceOver on a Mac. Store address comes from LISTEN_URL.
import { screenReaderTest as test } from '@guidepup/playwright';
import { listen, save } from './listen.mjs';

test('listen to the store', async ({ page, screenReader }) => {
  test.setTimeout(20 * 60_000);
  if (!process.env.LISTEN_URL) throw new Error('Set LISTEN_URL to the store address.');
  const heard = await listen({ page, reader: screenReader, url: process.env.LISTEN_URL });
  if (!heard.tabs.some((t) => t.said)) throw new Error('The screen reader said nothing at all, so this run is not a result.');
  console.log(`Report: ${await save(heard)}`);
});
