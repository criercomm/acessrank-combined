# Prospecting (/portal/prospects)

The team's new-business CRM, ported from the Maybe portal's Prospecting mode. Master operators only; anyone
else gets "not found", like the Repository.

## What's where

| Tab | What it does |
| --- | --- |
| Prospects | The list: company, contact, email, stage, assigned to (both changeable in place) and notes, which come from the Background or Notes column of a CSV. Filters cover follow-up and priority; an overdue next step shows under the company. The Columns button picks which fields show (website, location, priority, last contact and others), and each browser remembers its own choice. Import, export, bulk pitch. Each name opens a record with email, notes and history. |
| Pitches | First emails and follow-ups, with fields that fill themselves in, and both signatures. |
| Outbox | Every draft. Nothing is sent until a person opens it and presses Send; then it goes out at once. |
| Sent | Every email that has gone out, newest first (the latest 300), with how and when it was sent and whether they replied. |
| Replies | Mail from prospects, filed automatically once a mailbox is connected. |
| Setup | Microsoft mailboxes, sending guide, the footer's postal address. |

The jp@ / carlos@ / Both switch filters every tab. It never hides anything: both people can read and edit everything.

## A batch of drafts for review

Drafts arrive in the Outbox from Pitch ticked, from the follow-up drafter, or from Claude in a chat working in a signed-in portal.
"Review drafts one by one" shows one at a time with who it goes to, our background on them, and any earlier contact with the
company. Send or Delete brings up the next; Skip for now leaves it in the Outbox. Nothing is sent by the batch itself.

## Rules the code enforces

- Only the person who signed a mailbox in to Microsoft can send from it. The other can write and edit drafts for them.
- An email with a `{{tag}}` or `[BRACKET]` left in it can't be sent.
- A reply that asks us to stop marks the address do not contact for both mailboxes, for good. Deleting or re-importing the prospect doesn't undo it.
- One click on Send sends that email immediately, at any hour. There is no queue, schedule or sending window (removed Dec 2026). Anything left in the old queue shows as a draft.
- 20 a day and 70 a week per mailbox (editable) are a guide. The Outbox says when they are passed; nothing is held back.
- Follow-ups are drafted 4 days after an email with no reply, up to 3 emails in all (editable), and wait for someone to press Send.
- Sample prospects (`.example` addresses) can never be emailed.

## Turning on Microsoft sending and replies

The portal uses Microsoft Graph with each person's own sign-in. It never sees a mailbox password.

1. At https://entra.microsoft.com, App registrations, New registration. Accounts in this organization only.
   Web redirect address: `https://accessrank.ai/api/portal/prospects/mailbox/callback`
2. API permissions, Microsoft Graph, Delegated: `User.Read`, `Mail.ReadWrite`, `Mail.Send`, `offline_access`. Then Grant admin consent.
3. Certificates & secrets, New client secret. Then:
   `fly secrets set MS_TENANT_ID=... MS_CLIENT_ID=... MS_CLIENT_SECRET=...`
4. Each person opens Prospects, Setup, Connect to Microsoft, and signs in to their own mailbox.

Our mailboxes were bought through GoDaddy, which can hold the administrator rights step 2 needs. If Microsoft won't
let you register the app or grant consent, ask GoDaddy support for "Microsoft Entra application registration and admin consent".
Until this is done, each email has Open in Outlook, Copy with signature and I sent it.

When the client secret expires or is replaced, set the new one and have both people reconnect.

## Settings

- `ANTHROPIC_API_KEY`: the same key as the Nutrition tab. `PROSPECTING_AI=off` turns Claude off here; `PROSPECTING_AI_MODEL` changes the model.
- `PROSPECTING_SCHEDULER=off` stops mailbox checks and follow-up drafting on a machine. `PROSPECTING_TICK_SECONDS` (default 120) sets how often they run.
- The two mailboxes on the switch are in `server/lib/config.js`, `prospecting.people`.

## Files

`server/lib/crm.js` (rules), `crm-graph.js` (Microsoft), `crm-ai.js` (Claude), `crm-repo.js` (storage), `server/routes/prospects.js` (API),
`db/migrations/026_prospecting.sql`, `src/pages/portal-prospects.html`, `src/assets/js/prospects.js`, `src/assets/css/prospects.css`,
`tests/integration/portal-prospects.test.js`.
