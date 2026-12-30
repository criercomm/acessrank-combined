# Labels tab

Clients edit their own nutrition labels at `/portal#labels`. The team checks every change at `/portal/label-changes`. Nothing a client does reaches a store by itself.

## How a change travels

1. **Client:** opens a product, edits the boxes, adds a photo of the new label and presses Send for review. The photo is always required.
2. **Team:** gets an email at `PORTAL_NOTIFY_EMAIL` and sees the change under "Waiting for your check". Compare it with the photo, correct anything misread, tick the box and approve, or send it back with what to fix.
3. **Nutrition tab:** the approved label becomes the product's one approved record ("product review"); its older photos are set aside. It shows as not yet sent.
4. **Store:** go to Nutrition, "Send approved labels to the store". The client's status changes to Live. A pack shows its products' labels, so it updates too.

## Statuses a client sees

| Status | Meaning |
|---|---|
| Live | Approved and sent to the store |
| Approved | Approved, not sent yet |
| In review | The client's change is waiting for us |
| Please check | We asked a question or sent a change back |

## Switching it on

On Label changes, choose the client, the store (it must already be in the Nutrition tab) and the label changes a month, then Save. The tab appears the next time they open their portal. Leave the limit empty for no limit.

## The monthly limit

Months run on Los Angeles time. Two things count: a change the client sent (waiting or approved) and a new product's label we approved whose first photo came in that month. A change sent back or taken back doesn't count. Labels already there when the tab was switched on are onboarding and never count.

## Checks

The same ones as the Nutrition tab (`approvalProblem` in `server/lib/nutrition.js`): an amount and its % Daily Value must agree, a nutrient in an unusual unit (mg where the label uses mcg) is flagged, and parts can't be bigger than wholes. A flagged line must be corrected or explained in the note, by name, before approval.

## Where it lives

`server/lib/label-changes.js`, `server/routes/labels.js`, `src/assets/js/labels.js`, `src/assets/css/labels.css`, `src/pages/portal-label-changes.html`; tables in migration 028. Every change is kept with who sent it, who decided it and when. Tests: `tests/integration/portal-labels.test.js`.

## Not built yet

- Emailing the client when a label goes live or is sent back. They see it in the portal.
- Clients adding a brand new product. The team adds it in the Nutrition tab.
- Writing to stores that aren't on Shopify. Approved labels are added by hand there.
