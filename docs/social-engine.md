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

   Any time can be changed per platform. Click a date in the calendar to move the whole post to another day. Approvals stay in place, and platforms still waiting go back to their usual times on the new day.
4. **Posting.** Once a minute the scheduler posts what's due. A platform that isn't connected, or a personal account, turns into **Post by hand**: copy the text, download the images, post it, then record it with **Mark as posted** (or **I posted this by hand** on the post's page) and paste the link.

Any edit to the copy, designs, sources or alt text after approval raises the version, clears both approvals and takes the post off the schedule. Team notes don't.

## Preview and edit

**Preview and edit** opens a pop-up with every platform's version: the text, link, first comment and images on one side, a live preview on the other. It's in three places:

- **Calendar and Unscheduled:** on each post's row, or press a platform's label (LI, FB, IG…).
- **Media library, on a file that's in a post:** beside each post the file is used in.
- **Media library, on any file:** "Preview and write a post" starts a new unscheduled post with that file on every platform. Nothing is created until you save.

Each platform saves on its own. Editing an approved or scheduled post clears its approvals, as it does on the post's own page.

Under **Images or video** you can add, edit, reorder and delete what goes out:

- **Design slides** (up to 10) are shared by every platform on the post that uses them. Saving any platform saves the slides and renders them at every size.
- **Ads** use the Ad layout: headline, copy and button are fields, and the words are drawn into the image at all four sizes. A new ad takes one photo from the library, or none for a copy-only ad on a color theme. A button that ends in → is drawn as a link. An ad can also carry its own wordless background and text positions for each size (`design.ad` in `server/lib/social-layouts.js`); those backgrounds are uploaded with the note `ad-background`, which keeps them out of the media library.
- **Files from the media library** are chosen and ordered separately for each platform, up to its limit: LinkedIn 9, Facebook and Instagram 10, X 4, a Story 1. One video goes out on its own. You can upload from here too.
- Rows marked **Not sent** are past that platform's limit.

## What has been posted

- Platforms the portal posts to are marked **Posted** by themselves, with the date and link.
- Anything posted by hand has to be recorded: open the post and use **Mark as posted**, with the day and the link. This works on drafts too, without approvals.
- A post's row shows **Posted 2 of 5** until every platform with text has gone out, then **Posted**. Posted platforms have a check mark.
- A post with no date moves out of Unscheduled to the day it was first posted.
- Each media library file lists the posts it's in and which platforms have gone out. Filter by **Not used yet**, **In a post, not posted** or **Posted**.

## About the previews

They show each post the way it sits in that platform's feed: copy above the image on LinkedIn, Facebook and X, and below it on Instagram. They open with all the copy showing; press **less** to see where the feed cuts it, which the note under the preview also says. They're approximations, and vary slightly by phone and app version.

Posts with several images look the way each platform shows them: pages to swipe on Instagram, and a photo grid on Facebook, X and LinkedIn (press an image to step through them). LinkedIn also has a **Swipe carousel** view, which is how a PDF uploaded by hand looks. The portal itself posts LinkedIn images as a grid. To post a carousel, press **Download as PDF** on the LinkedIn preview, upload the file to LinkedIn as a document, then record it with **Mark as posted**. The PDF has one page per slide and carries each slide's alt text.

The post's own page has the same previews: at the top beside Approve and schedule, with a button per platform, and next to each platform's form.

- The feed preview shows the carousel, the caption cut where "more" appears (about 125 characters), and the first comment.
- The Story preview shows Instagram's own header over the design, so you can see what it covers.
- Notes under the preview flag unsaved designs, images or videos in the wrong shape, more than five hashtags, and web addresses that won't be clickable.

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

## Deleting a post

Every calendar row that hasn't been posted anywhere has a **Delete** button, which asks before it deletes. The post's copy, designs, approvals and log go with it. Uploaded photos and videos stay in the media library. So do its finished images, as long as **Save the finished images to the media library** is ticked (it is by default): every slide, at every size, as PNG files named after the post. A post that has gone out on any platform can't be deleted, because it's the record of what was published. Pressing **Load the 2027 plan** again brings back any plan post that was deleted.

## Finished images in the library

**Save images to library**, in the pop-up and on the full post page, copies a post's designs into the media library without deleting anything. The copies are flat images: they can be posted or downloaded again, but their words can't be edited. Saving again adds only images that have changed, as V2, V3 and so on. The library's **Type** filter separates photos, finished images and videos, and only photos are offered as the picture for a new design.
