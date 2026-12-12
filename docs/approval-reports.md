# Approval reports

Client-facing reports that ask a client to approve visible changes. Written in the operator portal at `/portal/reports`, read and answered by the client at `/portal/report/:id`.

## How it fits together

| Piece | Where |
|---|---|
| Builder page | `src/pages/portal-reports.html`, `src/assets/js/reports.js`, `src/assets/css/reports.css` |
| Builder API (team only) | `server/routes/report-builder.js`, mounted at `/api/portal/report-builder` |
| Page generator and draft storage | `server/lib/approval-report.js` |
| Drafts table | `portal_report_drafts` (migration 022) |
| Published reports, client answers, spreadsheet record | Unchanged: `portal_reports`, `portal_approvals`, `/api/portal/reports/:id/approvals` |

A draft is structured content: opening section, "already live" rows, "ready in the draft theme" rows, decisions (approve / request changes, or pick one option), before and after pictures, "what shoppers will notice", "what happens next". Publishing builds one self-contained HTML page from it and stores it with `addReport`, exactly as a hand-written report is stored. The draft is then locked.

## Product text the client checks and corrects

For ingredients and nutrition facts. A draft can carry up to 20 products (`data.panels`), added from the Nutrition tab's approved panels with "Add approved nutrition panels". In the client's report each product is a section that opens, with every value in a box: servings, serving size, calories, each nutrient's amount and % Daily Value, ingredients and the "Contains" line. An operator can add a "Please check" note per product. The client corrects what is wrong and chooses "Approve as shown" or "Use my corrections".

- A draft has a kind: `status` (every section) or `nutrition` (opening section and product text only; the builder hides the rest). In the client's report, a product with a "Please check" note from us is listed first and starts opened; a product with no note is listed as "No issues found" and starts closed, and the client need not answer for it.
- Each product's label photo is fetched from the store when it is added (`fetchPhoto`, the same guarded fetch the Nutrition tab uses) and kept in the draft as picture data, so the client sees it above the boxes. `POST /drafts/:id/photos` fills in any that are missing. A photo over 900 KB is left out and the link to it is shown instead.
- Corrections are saved through the same approvals API as every other answer, in the answer's comment, as readable lines: `Sodium amount: “340mg” → “350mg”`. The decision is `changes` when anything was corrected, `approve` otherwise. So they appear on the Approvals tab and in the spreadsheet record with no other change.
- Corrections are never applied to a store automatically. An operator checks each one against the label photo, edits and approves the panel in the Nutrition tab, and sends it.
- The values in a draft are a copy taken when the product was added. To refresh one, remove it from the draft and add it again.
- A layout change that goes with the text (a new Nutrition facts row, say) is one ordinary decision with a picture.

## Rules the generator follows

- Everything an operator types is escaped. Nothing typed can become markup or script.
- Pictures are accepted only as `data:` URIs of PNG, JPEG, WebP or GIF, up to 900 KB each. The browser shrinks them before they are sent. A report has no outside files.
- The page carries one inline script and one inline style. `reportCsp()` allows exactly those when the page is served.
- Decision keys (`d1`, `d2`, …) are the item keys saved with each answer, so answers can be matched back to the decision.
- Drafts are sent as `application/octet-stream` because the site-wide JSON limit (100 KB) is far smaller than a draft with pictures (16 MB cap).

## What needs a client's approval

Anything shoppers will see change: colours, outlines, layout, something added or removed, new text on a page. Changes to names, roles and keyboard behaviour that shoppers can't see are approved by the team.

## Not built yet

- Answers flowing back to a fix automatically. They are recorded and shown on the Approvals tab; a person acts on them.
- Before and after screenshots taken by the walk-through. Operators attach them by hand.
- Editing a published report. Start a new one and close the old one.
