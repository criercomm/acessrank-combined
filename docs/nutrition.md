# Nutrition panels

`server/lib/nutrition.js` finds the product photos that are really nutrition facts or ingredient lists, reads them with free OCR and checks the numbers, so a person can review them and the information can go on the page as real text. A human tester found (Dec 2026) that a food store's nutrition facts and ingredients existed only inside a photo: a screen reader user gets nothing, and neither do search engines or AI assistants.

## Running it

```
npm run nutrition -- https://store.com                    # every product (up to 600 photos), on any platform
npm run nutrition -- https://site.com/product/granola/     # just that page
npm run nutrition -- https://store.com --product handle   # one product
npm run nutrition -- https://store.com --max 1500         # a very large store
npm run nutrition -- --files label.jpg other.png          # photos saved on this computer
```

Results go to `nutrition-results/<store>/` (not committed): `Review.html`, with each photo beside what was read and doubtful values marked, and `Data.json`.

## How it works

1. Finds the products (`listSite`), whatever the site runs on:
   - **Shopify:** the store's public product list (`/products.json`).
   - **A page that isn't the home page:** just that page.
   - **WordPress with WooCommerce:** its public product list (`/wp-json/wc/store/v1/products`). If a product's gallery has no panel, its page is read too, since the panel often sits in the description.
   - **Wix, Squarespace, custom sites:** product pages from the sitemap (`robots.txt`, `/sitemap.xml`, `/sitemap_index.xml`, `/wp-sitemap.xml`). Photos listed in the sitemap are used directly; otherwise the page is read.
   - **None of those:** the home page only, and the result says so.
   A page's photos are taken from the page as sent; if that shows fewer than two, the page is opened in the app's Chromium so script-built pages (Wix) work. Small copies are swapped for the full-size original where the pattern is known (Wix `/v1/fill/...`, WordPress `-300x300`).
2. Goes product by product. Each photo gets a cheap first look (a 900-pixel copy read once, about a second) to see whether words like "Calories" or "Ingredients:" are there. Likeliest photos go first: a file name or description saying "nutrition", "ingredients" or "label", then from the last photo backwards. A product is finished once its nutrition facts and ingredients are both found, and a photo shared by several products is read once.
3. Reads each panel carefully (about ten seconds): the photo is enlarged and turned grey with more contrast (in the app's own Chromium), then read four ways (as blocks, as scattered text, inverted for light-on-dark text).
4. Pulls out serving size, calories, each nutrient with its amount and % Daily Value, the ingredients and any "Contains:" line.
5. Checks: each amount against its % Daily Value (FDA daily values), calories against fat, carbohydrate and protein, readings against each other, and allergens named in the ingredients against the "Contains:" line.

It stops at 600 photos or 25 minutes, says so, and lists the products where no panel was found. Running it again carries on safely: panels already saved are kept.

OCR is Tesseract (the `tesseract.js` package, with its English data from `@tesseract.js-data/eng`). It runs on this computer; nothing is sent to an outside service. 

## In the team portal

Team members have a **Nutrition** tab at `/portal/nutrition` (`server/routes/nutrition.js`, mounted at `/api/portal/nutrition`). Clients get "not found".

- **Find panels:** enter a store (and optionally one product). The scan runs in the background, one at a time, and saves each panel as "To review" (`portal_nutrition_panels`, migration 020).
- **Review:** the photo sits beside the values as read. Every value can be corrected, nutrients added or removed, and the checks are worked out again on each save.
- **Approve:** needs the box ticked ("I compared every number... with the photo"), and any value that still doesn't add up needs a note. Approved and rejected panels are locked until reopened.
- **Page markup:** only an approved panel gives markup: a real table, the ingredients and the allergen line, with no styling of its own. Adding it to a store is done by hand.
- Scanning a store again updates panels nobody has touched and never changes one that was edited or reviewed.

Photos are shown through our own address (`/panels/:id/photo`) because portal pages only load images from the site itself; every fetch is checked so a store can't point us at an internal address. OCR now runs on the server, so `tesseract.js` and its English data are regular dependencies (about 60 MB; kept out of git, installed by `npm ci`).

## What it can't do

- It is not a source of truth. Every value must be checked against the photo by a person before it's used. A wrong allergen or sodium figure is worse than a missing one.
- "Checks out" means an amount and its % Daily Value agree. Trans fat, total sugars and often protein have no % Daily Value, so they can only be confirmed by eye.
- Small or soft photos read badly. Under 70% OCR confidence the review says so; ask the client for a larger image or the label file from whoever prints their packaging.
- It doesn't write anything to a store. Approved markup is added by hand.

Tests: `tests/integration/nutrition.test.js` and `tests/integration/portal-nutrition.test.js`, with practice label photos in `tests/fixtures/nutrition/`.

## Sending a batch to a store

`GET /api/portal/nutrition/batch?store=` previews, and `POST /api/portal/nutrition/batch` (`{ store, how: 'store' | 'file', only: 'new' | 'all' }`) sends, every approved panel for one store.

- One entry per product (`buildBatch` in `nutrition.js`): the approved nutrition photo and the approved ingredients photo are joined. Two approved photos that disagree hold that product back.
- The value written is the product field `custom.nutrition_panel` (JSON; `storePanel`), which the store theme's "Ingredients and nutrition" block reads. Nothing else on the store is written.
- `how: 'store'` needs the store's access in the `NUTRITION_SHOPIFY` setting, a JSON object keyed by storefront host: `{ "freshemeals.com": { "shop": "d27aba-26.myshopify.com", "token": "shpat_..." } }`. The token needs `write_products` only. Set it as a Fly secret, never in the repo. Without it only `how: 'file'` works.
- Panels stay approved. Sending only sets `sent_at`, `sent_by`, `sent_batch`, `sent_how` (migration 021). Reopening a panel clears them.
