# The Blog tab for clients

A food brand writes a post itself or has AI write the first draft, checks it and approves it in the client portal (`/portal#blog`). Authorized team members can read drafts in the client view. Only the client can edit or approve them.

The editor saves a draft after a short pause once a headline or article text is present. Saving does not call AI, publish, notify the team or use a monthly approval. The editor shows unsaved changes if a newer edit arrives while a save is running. Save draft is still available for manual saves and retries.

## Switch it on

1. Run migration `030_client_blog` (`npm run migrate`, or however the last ones were run).
2. In `/portal/client-blogs` (the Client blogs tab in the team console), choose the client and add the brand, store address, name on posts and posts a month. Growth is 2.
3. Products appear when the client also has a Labels tab: their approved labels are the facts the AI may use.

AI help uses the same `ANTHROPIC_API_KEY` as the Nutrition tab. `CLIENT_BLOG_AI=off` turns it off; `CLIENT_BLOG_AI_MODEL` changes the model. Each client gets 60 requests a day.

## Getting posts onto the store

- **Shopify, direct:** set `CLIENT_BLOG_SHOPIFY` to `{"example.com": {"shop": "abc.myshopify.com", "token": "shpat_...", "blog": "news"}}`. The token needs `write_content` only. Approving a post then publishes it at once. Without `blog`, the store's first blog is used.
- **Everything else:** an approved post waits in `/portal/client-blogs` with its HTML, photo and social words to copy. Post it, paste the address and choose Mark as live. The team gets an email for each approval.

If a store refuses a post, the approval is kept and the post waits for the team with the reason. Social words are written and approved here, but not sent to the client's accounts: post them by hand for now.

## Checks

On save and reopen, the editor flags wording in the article and social copy separately, even when AI help is off. Editing clears the previous review and approval ticks. The optional **Check my claims** action sends both texts to AI with the selected label facts and source titles and URLs. AI cannot read the linked pages. A suggested source is a prompt for the client to open it and verify the claim. The editor only links to sources the client selected.

A post can't be approved without a headline, summary, 200 characters of text, a described photo and three ticks, or while it has an `[ADD FACT]` gap. "Check my claims" compares claims with the label and lists wording to look at again (`WATCH` in `server/lib/client-blog.js`). It is a helper, not a legal review.

## Files

`server/lib/client-blog.js`, `server/lib/client-blog-ai.js`, `server/routes/client-blog.js`, `src/assets/js/client-blog.js`, `src/assets/css/client-blog.css`, `src/pages/portal-client-blogs.html`; tables in migration 030. Tests: `tests/integration/portal-client-blog.test.js`. The tour on `/food#blog-builder` is `src/assets/js/blog-tour.js`; its screens are drawn in `src/pages/food.html`.

## The tour on /food

The animation on the food page (`src/assets/js/blog-tour.js`) plays over pictures of this tab, in `src/assets/img/food/blog-tour/`, taken at twice the size with a made-up brand. If the tab's design changes, take them again at the same widths (916px for the list and set-up screens, 1208px for the editor) and check the positions at the top of the script: a tick or a line of typing is a piece of one picture laid over another.
