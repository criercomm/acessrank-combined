# Social posting engine and blog

Team-only tools in the operator portal:

- **Social** (`/portal/social`): the calendar of weekly posts, the media library, and platform connections.
- **Social post** (`/portal/social-post?id=…`): one post's details, designs, platform versions, approvals and schedule.
- **Blog** (`/portal/blog`): articles for `accessrank.ai/blog`.

The first time, press **Load the 2027 plan** on the Social page. It adds the January–June 2027 calendar (26 posts, January written in full with designs at every size), the first video, and two blog drafts. It skips anything already loaded, so pressing it twice is safe.

## How a post goes out

1. **Draft.** Write each platform version and build the designs. Saving designs renders every slide at four sizes:
   - square 1200 × 1200 for LinkedIn and Facebook
   - portrait 1080 × 1350 for the Instagram carousel
   - story 1080 × 1920, with the top 250 px left clear for Instagram's header
   - landscape 1600 × 900 for X
2. **Review.** Send for review. Both approvers approve the exact version.
3. **Schedule.** Every version gets its time:
   - LinkedIn, Facebook and X: 8 a.m. Pacific on the post's date.
   - Instagram: noon Pacific.
   - JP's and Carlos's personal reshares: a 10 a.m. reminder.

   Any time can be changed per platform.
4. **Posting.** Once a minute the scheduler posts what's due. A platform that isn't connected, or a personal account, turns into **Post by hand**: copy the text, download the images, post it, then press **I posted this by hand** and paste the link.

Any edit to the copy, designs, sources or alt text after approval raises the version, clears both approvals and takes the post off the schedule. Team notes don't.

## Instagram preview

Where to find it:

- **Calendar:** press **Preview** on a post's row, or its **IG** or **Story** label. A pop-up shows the saved version.
- **Post page:** at the top, beside Approve and schedule, with buttons to switch between feed and Story. The same previews sit beside the Instagram forms under Platform versions. Both update as you type.

- The feed preview shows the carousel, the caption cut where "more" appears (about 125 characters), and the first comment.
- The Story preview shows Instagram's own header over the design, so you can see what it covers.
- Notes under the preview flag unsaved designs, images or videos in the wrong shape, more than five hashtags, and web addresses that won't be clickable.
- It's an approximation. Instagram varies slightly by phone and app version.

## Approvers

By default, any two different team members can approve. To require specific people, set:

```
fly secrets set SOCIAL_APPROVERS="jp@accessrank.ai,carlos.marruffo@nextlatam.com"
```

**Approval override.** JP and Carlos can approve a post on their own with **Approve with override**
(a second click confirms). The post is then ready to schedule without the other approval, and the
approval panel and activity list show that it was an override. Like any approval, it covers that
one version: an edit clears it. By default the portal's master operators can override. To name
people instead, set `SOCIAL_OVERRIDERS` to a comma-separated list of their portal sign-in emails;
set it to `none` to turn overrides off.

Use the email each person signs in to the portal with.

## Connecting the platforms

Each platform turns on when its secrets are set. Then use **Test connection** on the Social page, and **Post now** on one approved version before you trust the schedule.

### LinkedIn (Accessrank page)

| Secret | What it is |
|---|---|
| `LINKEDIN_ACCESS_TOKEN` | A 3-legged OAuth token with `w_organization_social` and `r_organization_social`. It comes from a LinkedIn developer app that has the Community Management API product, authorized by a Super admin of the page. Tokens last 60 days; refresh before then. |
| `LINKEDIN_ORG_ID` | The number in the page's admin URL: `linkedin.com/company/<ID>/admin`. |
| `LINKEDIN_API_VERSION` | Optional, `YYYYMM`. LinkedIn retires versions after about a year. If posting fails with a version error, set a current one. |

### Facebook page and Instagram (Meta)

| Secret | What it is |
|---|---|
| `META_PAGE_ID` | The Accessrank Facebook Page ID. |
| `META_PAGE_ACCESS_TOKEN` | A long-lived Page access token. It needs `pages_manage_posts`, `pages_read_engagement`, `instagram_basic` and `instagram_content_publish`, and comes from a Meta app in the Accessrank, Inc. business portfolio. A System User token from Business Settings doesn't expire. |
| `META_IG_USER_ID` | The Instagram professional account ID linked to the page (Graph API: `/{page-id}?fields=instagram_business_account`). |
| `META_GRAPH_VERSION` | Optional, for example `v24.0`. |

Instagram and Facebook fetch images from `accessrank.ai/social-media/…`. These addresses are signed and work only once a post is approved, so drafts are never public. Instagram only accepts JPEG, so its images are converted from PNG as they're served.

### X

| Secret | What it is |
|---|---|
| `X_API_KEY`, `X_API_SECRET` | The app's consumer keys, from the X developer portal. The app needs Read and Write permission. |
| `X_ACCESS_TOKEN`, `X_ACCESS_SECRET` | The access token and secret for @accessrankai, generated after setting Read and Write. |

Video posts to X go out by hand for now.

## Videos

Upload finished videos to the media library, then choose **Files from the media library** on a platform version.

- LinkedIn, Facebook and X: 16:9 works.
- Instagram Reels and Stories: export a 9:16 version first.

## Scheduler

- It runs inside the web app, once a minute (`SOCIAL_TICK_SECONDS`).
- Each due version is claimed in the database before it's posted, so two machines can't post it twice.
- To turn it off on a machine, set `SOCIAL_SCHEDULER=off`.

## Blog

- Articles are written in Markdown and saved in the database. They're served at `/blog/<address>`, with `/blog`, `/blog/feed.xml` and `/blog-sitemap.xml` (listed in robots.txt).
- Drafts can be previewed by a signed-in team member at `/blog/<address>?preview=1`.
- Publishing needs a title, a description and at least 120 words.
- Once an article is live, its address is locked.
