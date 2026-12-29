import { withGuidepup } from '@guidepup/playwright';
// The pairs most blind shoppers use: NVDA with a Chromium browser, VoiceOver with Safari's engine.
export default withGuidepup({
  testMatch: 'listen.spec.js',
  retries: 1,
  reporter: 'list',
  use: { browserName: process.platform === 'darwin' ? 'webkit' : 'chromium' },
});
