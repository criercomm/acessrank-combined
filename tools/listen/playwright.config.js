import { withGuidepup } from '@guidepup/playwright';
// The pairs most blind shoppers use: NVDA with a Chromium browser, VoiceOver with Safari's engine.
export default withGuidepup({
  testMatch: 'listen.spec.js',
  retries: 0,
  reporter: 'list',
  use: { browserName: process.platform === 'darwin' ? 'webkit' : 'chromium',
    ...(process.platform === 'win32' ? { channel: 'chrome' } : {}) },
});
