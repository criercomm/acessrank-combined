# Keyboard walk-through

`server/lib/walkthrough.js` shops a store the way a keyboard and screen reader user does. The free check (`server/lib/scanner.js`) loads a page and runs axe once. Most of what a human tester finds never shows on a page that has just loaded, so the walk-through presses Tab, Enter and Escape in the same headless Chromium and checks what a tester checks at every step.

## What it does (free level)

1. **Home page.** Waits for pop-ups that open on their own (newsletter, offers), tests each one, then tabs through the whole page.
2. **Moving content.** Finds anything still moving with "reduce motion" on, and checks for a pause button a sighted keyboard user can see.
3. **Phone menu.** At phone size, opens the menu with the keyboard, tabs through it, presses Escape.
4. **Product page.** Picks an in-stock product from `/products.json` on Shopify. On other platforms it takes candidates from the WooCommerce product list, the sitemap and product-like links on the home page (`listSite` in `nutrition.js`), and uses the first of up to four whose page has a pressable add-to-cart button. Opens the photo gallery, opens "Write a review" if there is one and cancels it, and presses the quantity button.
5. **Product page details.** Hovers over tooltips and then tries to reach them with the keyboard, presses a review star filter (and switches it off again), picks the subscription option if there is one, and presses an arrow key in each dropdown such as "Sort by".
6. **Cart drawer.** Presses Add to cart, then inside the drawer changes the quantity, presses Add on a suggested item, removes the item and checks the empty drawer.
7. **Cart page.** Changes the quantity and removes the item on `/cart`, then checks the empty cart page.
8. **Clean-up.** Empties the cart.

On the home, product and cart pages it also judges the page as a whole: a main heading, big titles not marked as headings, product cards with no name in text, and carousels that only turn with a mouse.

axe runs in every state it opens (the open menu, gallery, review form, cart drawer, empty cart), not just on page load.

It never goes to checkout and never types an email address, so it can't set off a store's abandoned-checkout emails. A client level that walks checkout needs the store's permission and isn't built yet.

## What it reports

Each finding has a pattern ID from the Human Testing Pattern Library, the WCAG criterion, a severity, the step it happened in, a plain-language detail and the element.

| Pattern | What it checks |
| --- | --- |
| P01 | Pop-ups, drawers and menus: focus moves in, Tab stays in, Escape closes |
| P02 | Focus isn't lost after a cart update, a removal, a pop-up closing or a cancelled form |
| P03 | Nothing the pointer says can be clicked is out of Tab's reach (e.g. photo thumbnails made of divs) |
| P04 | Changes are announced once: not never, not 30 times, not on page load; review filters say how many show |
| P05 | Tab never lands on something off screen or covered |
| P06 | Moving content can be paused with a button you can see |
| P07 | Hover details can be reached by keyboard and closed with Escape; carousels have buttons or keyboard support |
| P08 | Spoken names include the words on screen; neighbours don't share a name ("Page 2" twice); the cart icon says its count |
| P09 | Links aren't announced as buttons; buttons that look disabled say so; filters say when they're on |
| P10 | Form boxes and icon buttons reach 3:1; main buttons (Add to cart) have a border or fill (best practice) |
| P11 | Text on disabled buttons ("Sold out") is readable (best practice; WCAG exempts it) |
| P12 | No tab stops that do nothing |
| P14 | Title or logo images don't have empty alt; alt text doesn't just repeat its heading |
| P15 | Each page has an H1; section titles are headings; product cards have a name in text |
| P16 | Dropdowns don't reload, scroll or move focus while an arrow key moves through them |
| P17 | A suggested item in the cart that can't be added says so |
| P18 | Email, name, phone and address fields are marked for autofill |
| P19 | Tab follows what's on screen: no hand-set tab positions, no backwards steps along a row or up a column |
| P20 | An open cookie banner never completely covers what Tab lands on (phone and computer size) |
| P21 | Form boxes have a label people can see, not only a hint that disappears |
| P22 | The hint inside a form box is dark enough to read (4.5:1) |
| P23 | At 320px wide (400% zoom) the page doesn't scroll sideways or cut off words |
| AXE | Any axe rule that fails in a state the page-load check never sees |

## Quick view, the empty cart and tab order (0.4)

- **Quick view.** After a product is found, the walk looks on the home page and up to two product lists (plus
  `/collections/all` on Shopify) for a button named "Quick view", "Quick add", "Choose options" or similar,
  or a product card whose link opens an overlay (`#!/products/...`). It opens it with the keyboard and runs
  the pop-up test, then inside it: axe, the static checks (thumbnails only a mouse can use), the tab-order
  check, buying choices Tab skips, and a status message written more than six times as it opens. A link that
  goes to the product page is not a quick view and is noted as such.
- **Buying choices Tab skips** (`optionsCheck`, reported as P03, high). A radio or checkbox group whose inputs
  are all `display: none`, `visibility: hidden` or `tabindex="-1"` while their labels are visible. A group
  whose label sits inside something focusable is left alone.
- **Cart opened empty.** Before anything is added, the cart is opened from the header and tested. Findings
  that only repeat what the drawer does with an item in it are dropped at the end, so one fault is one finding.
- **Tab order** (`orderCheck`, P19). The order is computed the way a browser does. Reported: any `tabindex`
  above 0, and a step to a control that is on the same row and wholly to the left, or in the same column and
  more than 24px above. Fixed and sticky bars, running animations and carousels are skipped. Three or more
  backwards steps make it medium, fewer make it low. Proven on the practice store only.

## Cookie banners, form boxes and enlarged text (0.5)

Found by hand on accessrank.ai/food in December 2026, where axe reported nothing. P20 to P23 are our own numbers,
not from the Human Testing Pattern Library.

- **Cookie banner** (`bannerCheck`, P20, WCAG 2.4.11). The rest of the walk closes the banner first. This step opens
  the home page as a new visitor, at phone and then computer size, closes any newsletter pop-up, leaves the banner
  open and presses Tab up to 90 times. A control counts only when nine points across the part of it on screen are
  all under the banner, and it is looked at again half a second later in case the page was still scrolling. A banner
  that fills more than 60% of the screen is noted, not judged: it has to be answered first. Many stores only show a
  banner to visitors from certain places, so "No cookie banner appeared" is a normal result.
- **Visible label** (`formBoxChecks`, P21, WCAG 3.3.2). Counts a visible `<label>`, `aria-labelledby` text, a floating
  label, or words right above or beside the box. Search and quantity boxes are left out. One box beside its own button
  (a newsletter sign-up) is an accepted technique, so it is reported as a low best practice, not a failure.
- **Hint text** (`formBoxChecks`, P22, WCAG 1.4.3). The colour of the placeholder against its box. axe doesn't
  report it. Boxes on a photo or gradient are skipped.
- **Enlarged text** (`reflowCheck`, P23, WCAG 1.4.10). The home and product pages at 320px wide. Carousels, tables,
  maps and strips that scroll by themselves are left out.

The two new steps run last, so a slow store loses them rather than its cart tests. The budget is now 180 seconds.
Checked on the practice store and on our own food page: the version before the fixes gives six findings, the version
after gives none. Not yet run on a client's live store.

**To fix P20:** while the banner shows, give the page room for it, for example
`html:has(.banner:not([hidden])) { scroll-padding-bottom: 240px }` and the same `padding-bottom` on `body`.

## Whose code a finding is in (0.4.1)

Each finding carries `owner: { kind: 'theme' | 'app' | 'platform', name }`, judged from the element's address
and markup against a short list (`OWNERS` in `walkthrough.js`): review, subscription, pop-up, chat and
pay-later apps, accessibility overlays, and Shopify's own captcha badge, Shop Pay and chat. Anything not on
the list counts as the theme. The result's `owners` gives the three totals. Add an app to the list when a
store turns up one we don't know. A finding with no element (a focus or announcement finding about a whole
step) is counted as the theme's.

Carousel duplicates (`slick-cloned`, `swiper-slide-duplicate` and the like) no longer add to a finding's count.
"Quick add" and "Quick buy" buttons are only opened as a quick view when they declare a pop-up
(`aria-haspopup`, or inside `modal-opener`); otherwise they would put an item in the cart. The budget
is 180 seconds since 0.5.

## Products opened in place (0.4.2)

If no quick-view button is found, the walk looks for a product tile the store's script opens in place: a link
to a product carrying `data-product`, `data-handle` or similar, or classed `view_product`. It presses it and
takes the largest block that was hidden and is now shown as the product view. A tile that simply goes to the
product page is noted and left. In the view it runs axe, the static checks, tab order, buying choices and the
repeated-announcement check, and reports P02 when focus is left on the page top or on something no longer on
screen. Requests for `/cdn/shopifycloud/checkout-web/` are refused: checkout is never visited, and preloading
it after an add crashed the tab on one client store.

## When the add crashes the tab (0.4.3)

On one client store the tab crashes just after `/cart/add` answers, on every run, with or without checkout's
code. The cause is not known. Since the item is in the cart by then, the walk opens a fresh page, opens the
cart from the header (`findCartIcon`) and runs the same drawer tests there. The step is marked as a note and
names what was not tested: focus right after "Add to cart". `WALK_FORCE_DRAWER_FALLBACK=1` (tests only)
makes the walk behave as if the tab had crashed.

## What it can't do

It is an automated keyboard walk-through, not human testing. It can't judge whether alt text describes the picture, whether reading order makes sense, whether an announcement says enough, or how a real screen reader behaves. It doesn't read text inside images (nutrition panels) and doesn't enter checkout. It must not be described as a conformance (VPAT) test. Stores behind a password or a bot check can't be walked; the step reports that instead of passing.

To hear what NVDA or VoiceOver says on a store, use the separate listening tool in `tools/listen` (see its README).

## In the team portal

Signed-in team members (the owner and any operator) have a **Walk-through** tab at `/portal/walk`. Enter a store address and, optionally, a product to shop, then press Start. The walk runs in the background (`POST /api/portal/walk`), the page checks on it every few seconds (`GET /api/portal/walk/:id`), and the results appear on the page with a download as JSON. The last 30 runs are kept in memory for a day; a restart clears them. At most three run at once.

Clients get "not found", and signed-out visitors are sent to the sign-in page. The public free check (`/api/scan`) is unchanged. On the server the walk uses the same Chromium as the scanner (`CHROMIUM_PATH`).

Tests: `tests/integration/portal-walk.test.js`.

## Known issue

On freshemeals.com (Dawn 15 with Freshé's own drawer scripts) Playwright's own Chromium builds crash right after Add to cart, even with none of the walk-through's settings switched on and with Shopify's checkout preload files blocked. Real Google Chrome is fine. `npm run walk:crash` tests this on any product page. So the walk-through uses real Google Chrome wherever it is installed. Since 0.4.4 the server image installs it (`playwright-core install chrome` in the Dockerfile) and the walk prefers it there too; each result's `browser` says which was used. If the install fails at build time the walk falls back to `CHROMIUM_PATH`, and if the tab still crashes the drawer is tested from the header instead (see above). Chrome on the server is unproven against this store until the first run after deploy.

## Running it on many stores

```
npm run walk:batch                          # every store in scripts/walk-stores.json
npm run walk:batch -- --only fishwife        # just one of them
npm run walk:batch -- --list my-stores.json  # another list, same shape
```

Results go to `walk-results/<date and time>/` (not committed): one JSON file per store, `Summary.md` (each store's theme, apps and findings, and how many stores had each problem) and `Summary.csv`. Each store is saved as it finishes, so Ctrl+C keeps what's done. Each result also records the store's theme and the review, subscription, email and overlay apps it loads (`site` in the JSON).

## Running it

```
npm run walk -- https://example-store.com
npm run walk -- --fixture broken     # practice store with known problems
npm run walk -- --fixture good       # the same store, fixed
npm run walk -- https://example-store.com --product /products/some-product   # shop this product
npm run walk -- https://example-store.com --json
```

Tests: `node --test tests/integration/walkthrough.test.js` runs it against both practice stores (`tests/fixtures/walk-store`). The broken store must trip every check, and the fixed store must come back clean.

A walk takes about 30 seconds on the practice store; real stores are slower. It shares the scanner's concurrency limit (`SCAN_CONCURRENCY`) and has its own 180-second budget.

## Stores that aren't on Shopify (v0.3.0)

The walk-through detects the platform (Shopify, WooCommerce, Wix, Squarespace, BigCommerce, Webflow, WordPress or unknown) and reports it.

- **Add to cart** is found by known selectors per platform, then by a button whose words are "Add to cart / bag / basket / trolley" outside recommendation rows.
- **"The store accepted it"** means a non-GET request that looks like a cart call answered 2xx/3xx, a form post that reloaded the page, or a drawer that opened. A reload is not reported as lost focus.
- **Cart page**: the store's own cart link, else `/cart`. An item counts as present when there is a visible Remove/Delete control.
- **Clean-up**: `/cart/clear.js` on Shopify only. Elsewhere the browser session is discarded.
- **Skipped, with a note**: no product page with a pressable add button (options that must be chosen first, unusual wording, or not a store).

Tested on the practice store served both ways (`startWalkStore({ platform: 'other' })`). Not yet run against live WooCommerce, Wix or Squarespace stores.
