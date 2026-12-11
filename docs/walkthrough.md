# Keyboard walk-through

`server/lib/walkthrough.js` shops a store the way a keyboard and screen reader user does. The free check (`server/lib/scanner.js`) loads a page and runs axe once. Most of what a human tester finds never shows on a page that has just loaded, so the walk-through presses Tab, Enter and Escape in the same headless Chromium and checks what a tester checks at every step.

## What it does (free level)

1. **Home page.** Waits for pop-ups that open on their own (newsletter, offers), tests each one, then tabs through the whole page.
2. **Moving content.** Finds anything still moving with "reduce motion" on, and checks for a pause button a sighted keyboard user can see.
3. **Phone menu.** At phone size, opens the menu with the keyboard, tabs through it, presses Escape.
4. **Product page.** Picks an in-stock product from `/products.json` (Shopify) or the first product link. Opens the photo gallery, opens "Write a review" if there is one, and presses the quantity button.
5. **Cart drawer.** Presses Add to cart, then inside the drawer changes the quantity, removes the item and checks the empty drawer.
6. **Cart page.** Changes the quantity and removes the item on `/cart`.
7. **Clean-up.** Empties the cart.

axe runs in every state it opens (the open menu, gallery, review form, cart drawer, empty cart), not just on page load.

It never goes to checkout and never types an email address, so it can't set off a store's abandoned-checkout emails. A client level that walks checkout needs the store's permission and isn't built yet.

## What it reports

Each finding has a pattern ID from the Human Testing Pattern Library, the WCAG criterion, a severity, the step it happened in, a plain-language detail and the element.

| Pattern | What it checks |
| --- | --- |
| P01 | Pop-ups, drawers and menus: focus moves in, Tab stays in, Escape closes |
| P02 | Focus isn't lost after a cart update, a removal or a pop-up closing |
| P04 | Changes are announced once (not never, not 30 times) |
| P05 | Tab never lands on something off screen or covered |
| P06 | Moving content can be paused with a button you can see |
| P08 | Spoken names include the words on screen |
| P09 | Links aren't announced as buttons; buttons that look disabled say so |
| P10 | Form boxes and icon buttons reach 3:1 against what's behind them |
| P12 | No tab stops that do nothing |
| P18 | Email fields are marked for autofill |
| AXE | Any axe rule that fails in a state the page-load check never sees |

## What it can't do

It is an automated keyboard walk-through, not human testing. It can't judge alt-text quality, reading order, hover-only content or how a real screen reader behaves. It must not be described as a conformance (VPAT) test. Stores behind a password or a bot check can't be walked; the step reports that instead of passing.

## In the team portal

Signed-in team members (the owner and any operator) have a **Walk-through** tab at `/portal/walk`. Enter a store address and, optionally, a product to shop, then press Start. The walk runs in the background (`POST /api/portal/walk`), the page checks on it every few seconds (`GET /api/portal/walk/:id`), and the results appear on the page with a download as JSON. The last 30 runs are kept in memory for a day; a restart clears them. At most three run at once.

Clients get "not found", and signed-out visitors are sent to the sign-in page. The public free check (`/api/scan`) is unchanged. On the server the walk uses the same Chromium as the scanner (`CHROMIUM_PATH`).

Tests: `tests/integration/portal-walk.test.js`.

## Known issue

On freshemeals.com (Dawn 15 with Freshé's own drawer scripts) the test browser's tab crashes right after Add to cart, in both Playwright's headless shell and full Chromium. A real Chrome is fine: the drawer opens and takes focus. When it happens the step says so and lists what the page last loaded, and the rest of the walk carries on.

## Running it

```
npm run walk -- https://example-store.com
npm run walk -- --fixture broken     # practice store with known problems
npm run walk -- --fixture good       # the same store, fixed
npm run walk -- https://example-store.com --product /products/some-product   # shop this product
npm run walk -- https://example-store.com --json
```

Tests: `node --test tests/integration/walkthrough.test.js` runs it against both practice stores (`tests/fixtures/walk-store`). The broken store must trip every check, and the fixed store must come back clean.

A walk takes about 30 seconds on the practice store; real stores are slower. It shares the scanner's concurrency limit (`SCAN_CONCURRENCY`) and has its own 120-second budget.
