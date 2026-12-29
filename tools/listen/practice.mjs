/**
 * Practice run: the same steps with Guidepup's stand-in reader, which predicts speech from the page's code.
 * It checks that this tool works. It is not a real screen reader, and its report says so.
 *   node practice.mjs https://store.com
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { listen, save } from './listen.mjs';

export async function practice(url, options = {}) {
  const script = await readFile(fileURLToPath(new URL('./node_modules/@guidepup/virtual-screen-reader/lib/esm/index.browser.js', import.meta.url)), 'utf8');
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const page = await (await browser.newContext({ bypassCSP: true })).newPage();
    await page.route('**/__practice-reader.js', (r) => r.fulfill({ contentType: 'text/javascript', body: script }));
    const phrases = [];
    const run = async (method, ...args) => {
      const said = await page.evaluate(async ([m, a]) => {
        const v = window.__reader; const from = (await v.spokenPhraseLog()).length;
        await v[m](...a);
        if (m === 'press') await new Promise((r) => setTimeout(r, 800));
        return (await v.spokenPhraseLog()).slice(from);
      }, [method, args]);
      phrases.push(...said);
    };
    const reader = {
      name: 'Practice', version: 'stand-in', practice: true,
      spokenPhraseLog: async () => phrases,
      navigateToWebContent: () => page.evaluate(async () => {
        const { virtual } = await import('/__practice-reader.js');
        try { await virtual.stop(); } catch { /* not started yet */ }
        await virtual.start({ container: document.body });
        window.__reader = virtual;
        window.__read = (await virtual.spokenPhraseLog()).length;
      }),
      // Real key presses, so focus moves as it would for a shopper.
      press: async (key) => {
        await page.keyboard.press(key);
        await page.waitForTimeout(key === 'Enter' ? 5000 : 60);
        const said = await page.evaluate(async () => {
          const v = window.__reader; const log = await v.spokenPhraseLog();
          const from = window.__read ?? 0; window.__read = log.length; return log.slice(from);
        });
        phrases.push(...said);
      },
      nextHeading: async () => { await run('perform', 'moveToNextHeading'); },
    };
    return await listen({ page, reader, url, ...options });
  } finally { await browser.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error('Usage: node practice.mjs https://store.com'); process.exit(1); }
  console.log(`Report: ${await save(await practice(process.argv[2]))}`);
}
