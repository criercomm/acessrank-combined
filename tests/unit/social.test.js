import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../../server/lib/markdown.js';
import { zonedToUtc, copyPost, createPost, updatePost, saveVariant, submitForReview, approve, deny, schedule, unschedule, getPost, listPosts, markPosted, approvalState, getSavedSources, setSavedSources, addMedia, listMedia, updateMedia, deletePost, saveFinished } from '../../server/lib/social.js';
import { socialRepo } from '../../server/lib/social-repo.js';
import { createBlog, updateBlog, setBlogPublished } from '../../server/lib/blog.js';
import { cleanDesign, imageIdFor, renderDesignHtml } from '../../server/lib/social-layouts.js';
import { tick, mediaFor } from '../../server/lib/social-publish.js';
import { closeBrowser } from '../../server/lib/browser.js';

after(() => closeBrowser()); // uploading a picture opens one

// The in-memory store, shaped like store.js's MemoryStore as far as the social repo is concerned.
const memStore = () => ({ kind: 'memory' });
const jp = { email: 'jp@accessrank.ai', name: 'JP Lincoln', role: 'admin', isMaster: true };
const carlos = { email: 'carlos@accessrank.ai', name: 'Carlos Marruffo', role: 'operator', isMaster: true };

test('markdown escapes markup and keeps only safe links', () => {
  const { html } = renderMarkdown('## Title <b>x</b>\n\nHi <script>alert(1)</script> [ok](/home) [bad](javascript:alert(1)) **bold**\n\n- one\n- two');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<a href="/home">ok</a>'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('<strong>bold</strong>'));
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
  assert.ok(html.startsWith('<h2 id="title-b-x-b">'));
});

test('Pacific wall-clock times convert across daylight saving', () => {
  assert.equal(zonedToUtc('2027-01-13', '08:00', 'America/Los_Angeles').toISOString(), '2027-01-13T16:00:00.000Z');
  assert.equal(zonedToUtc('2027-06-02', '08:00', 'America/Los_Angeles').toISOString(), '2027-06-02T15:00:00.000Z');
});

test('designs are cleaned to known layouts, themes and limits', () => {
  const d = cleanDesign({ layout: 'nope', theme: 'pink', headline: 'x'.repeat(500), imageId: 'not-a-uuid' });
  assert.equal(d.layout, 'headline');
  assert.equal(d.theme, 'navy');
  assert.equal(d.headline.length, 140);
  assert.equal(d.imageId, undefined);
});

test('story designs stay clear of Instagram’s header; carousel sizes keep the sides clear for arrows', () => {
  assert.match(renderDesignHtml({ headline: 'x' }, 'story'), /\.frame\{[^}]*padding:250px 126px 126px/);
  assert.match(renderDesignHtml({ headline: 'x' }, 'square'), /\.frame\{[^}]*padding:96px 132px 96px/);
  assert.match(renderDesignHtml({ headline: 'x' }, 'portrait'), /\.frame\{[^}]*padding:86px 119px 86px/);
  assert.match(renderDesignHtml({ headline: 'x' }, 'landscape'), /\.frame\{[^}]*padding:72px 72px 72px/);
});

test('an ad keeps its layout data, cleaned, and draws its words over the background for each size', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const raw = { layout: 'ad', headline: 'A sign isn’t a ramp.\nA widget isn’t a fix.', body: 'One **two** <b>three</b>', button: 'Check your store', ad: {
    square: { imageId: id, headline: { x: -5, y: 99999, w: 400, h: 300, size: 74, color: 'red' }, body: { x: 1, y: 2, w: 3, h: 4, size: 5, color: '#16182b' }, button: { x: 1144, y: 1081, h: 72, size: 31, align: 'right', max: 700 } }, nope: { imageId: id } } };
  const d = cleanDesign(raw);
  assert.deepEqual(d.ad.square.headline, { x: 0, y: 1200, w: 400, h: 300, size: 74, color: '#FFFFFF' });
  assert.equal(d.ad.nope, undefined);
  assert.equal(imageIdFor(d, 'square'), id);
  assert.equal(imageIdFor(d, 'story'), null);
  const html = renderDesignHtml(raw, 'square');
  assert.match(html, /A sign isn’t a ramp\.<br>A widget/);
  assert.match(html, /One <b>two<\/b> &lt;b&gt;three/);
  assert.match(html, /right:56px;top:1081px/);
  // Without backgrounds of its own, an ad falls back to the standard arrangement around one photo.
  assert.match(renderDesignHtml({ layout: 'ad', headline: 'x', button: 'Go' }, 'landscape', { image: { data: Buffer.from('x'), contentType: 'image/jpeg' } }), /class="pic" src="[^"]+" alt="" style="left:760px/);
  // With no photo at all it is words on a color theme, and an arrow turns the button into a link.
  const copy = renderDesignHtml({ layout: 'ad', theme: 'blue', headline: 'x', body: '**Access:** y', button: 'Go →' }, 'portrait');
  assert.match(copy, /background:#3156B0/);
  assert.match(copy, /<b class="label">Access:<\/b> y/);
  assert.match(copy, /class="cta link"><span>Go<\/span>/);
  assert.doesNotMatch(copy, /class="pic"/);
  assert.equal(cleanDesign({ layout: 'headline', ad: raw.ad }).ad, undefined);
});

test('Instagram is given JPEG addresses; other platforms keep PNG', async () => {
  const repo = {
    listAssets: async () => [{ id: '00000000-0000-4000-8000-000000000001', kind: 'design', slide: 0, alt_text: '' }],
    getRender: async () => ({ png: Buffer.from('x') }),
  };
  const url = async (platform) => (await mediaFor(repo, { platform, post_id: 'p', media_mode: 'designs' }))[0].url;
  assert.match(await url('instagram'), /\.portrait\.[\w-]{22}\.jpg$/);
  assert.match(await url('instagram_story'), /\.story\.[\w-]{22}\.jpg$/);
  assert.match(await url('facebook'), /\.square\.[\w-]{22}\.png$/);
});

test('a denied post comes off the schedule and stays on record until it is reopened', async () => {
  const store = memStore();
  let post = await createPost(store, jp, { title: 'Deny me', date: '2027-01-13', bucket: 'lawsuit', cta: 'check' });
  post = await saveVariant(store, jp, post.id, 'x', { body: 'Hello' });
  post = await submitForReview(store, jp, post.id);
  post = await approve(store, jp, post.id, post.version);
  post = await approve(store, carlos, post.id, post.version);
  post = await schedule(store, jp, post.id);
  await assert.rejects(deny(store, carlos, post.id, post.version - 1), /changed/);
  post = await deny(store, carlos, post.id, post.version, 'Wrong headline');
  assert.equal(post.status, 'denied');
  assert.equal(post.approval.approvedBy.length, 0);
  assert.equal(post.variants.find((v) => v.platform === 'x').status, 'draft');
  assert.ok(post.log.some((l) => l.action === 'Denied' && l.detail === 'Wrong headline'));
  await assert.rejects(approve(store, jp, post.id, post.version), /draft or a post in review/);
  await assert.rejects(schedule(store, jp, post.id), /approvals/);
  post = await saveVariant(store, jp, post.id, 'x', { body: 'Better headline' });
  assert.equal(post.status, 'draft');
});

test('a post needs two approvals on the exact version, and an edit clears them', async () => {
  const store = memStore();
  let post = await createPost(store, jp, { title: 'Test post', date: '2027-01-13', bucket: 'lawsuit', cta: 'check' });
  post = await saveVariant(store, carlos, post.id, 'linkedin', { body: 'Hello LinkedIn' });
  post = await saveVariant(store, carlos, post.id, 'x', { body: 'Hello X' });
  post = await submitForReview(store, carlos, post.id);
  assert.equal(post.status, 'review');

  post = await approve(store, jp, post.id, post.version);
  assert.equal(post.status, 'review');
  await assert.rejects(schedule(store, jp, post.id), /approvals/);
  post = await approve(store, carlos, post.id, post.version);
  assert.equal(post.status, 'approved');

  // An edit raises the version and clears both approvals.
  const before = post.version;
  post = await saveVariant(store, carlos, post.id, 'x', { body: 'Changed' });
  assert.equal(post.version, before + 1);
  assert.equal(post.status, 'review');
  assert.equal(post.approval.approvedBy.length, 0);
  await assert.rejects(approve(store, jp, post.id, before), /changed/);

  post = await approve(store, jp, post.id, post.version);
  post = await approve(store, carlos, post.id, post.version);
  post = await schedule(store, jp, post.id);
  assert.equal(post.status, 'scheduled');
  const li = post.variants.find((v) => v.platform === 'linkedin');
  assert.equal(li.status, 'queued');
  assert.equal(li.scheduledAt, '2027-01-13T16:00:00.000Z');

  // Due and not connected: it waits to be posted by hand.
  assert.equal(await tick(store, new Date('2027-01-13T16:01:00Z')), 2);
  post = await getPost(store, post.id);
  assert.equal(post.variants.find((v) => v.platform === 'linkedin').status, 'manual');

  post = await markPosted(store, jp, post.id, 'linkedin', 'https://www.linkedin.com/feed/update/1');
  post = await markPosted(store, jp, post.id, 'x', '');
  assert.equal(post.status, 'published');
  assert.equal((await listPosts(store))[0].status, 'published');
});

test('a hand-posted draft can be recorded without approvals, on the day it went out', async () => {
  const store = memStore();
  let post = await createPost(store, jp, { title: 'Posted by hand' });
  post = await saveVariant(store, jp, post.id, 'linkedin', { body: 'Hello' });
  post = await saveVariant(store, jp, post.id, 'facebook', { body: 'Hello' });
  await assert.rejects(markPosted(store, carlos, post.id, 'linkedin', '', '2999-01-01'), /today or earlier/);
  post = await markPosted(store, carlos, post.id, 'linkedin', 'https://www.linkedin.com/feed/update/2', '2026-12-21');
  assert.equal(post.status, 'draft');
  assert.deepEqual(post.posted, { done: 1, total: 2, on: '2026-12-21' });
  await assert.rejects(markPosted(store, carlos, post.id, 'linkedin'), /already gone out/);
  await assert.rejects(saveVariant(store, jp, post.id, 'linkedin', { body: 'Changed' }), /already gone out/);
  post = await markPosted(store, carlos, post.id, 'facebook', '', '2026-12-22');
  assert.equal(post.status, 'published');
  assert.deepEqual(post.posted, { done: 2, total: 2, on: '2026-12-21' });
});

test('a post can start from a library file, and the file says where it is used and posted', async () => {
  const store = memStore();
  const file = await addMedia(store, jp, { filename: 'Ad.png', data: Buffer.from('png') });
  assert.deepEqual((await listMedia(store))[0].usedIn, []);
  await assert.rejects(createPost(store, jp, { title: 'x', mediaId: '00000000-0000-4000-8000-000000000009' }), /no longer exists/);
  let post = await createPost(store, jp, { title: 'From a file', mediaId: file.id });
  assert.equal(post.date, null);
  assert.match(post.createdAt, /^\d{4}-\d{2}-\d{2}T/); // unscheduled posts are listed newest first by this
  assert.deepEqual(post.variants.find((v) => v.platform === 'x').mediaIds, [file.id]);
  assert.deepEqual(post.variants.find((v) => v.platform === 'linkedin_jp').mediaIds, []);
  post = await saveVariant(store, jp, post.id, 'x', { body: 'Hi' });
  await markPosted(store, jp, post.id, 'x', 'https://x.com/a/1', '2026-12-20');
  const [use] = (await listMedia(store))[0].usedIn;
  assert.equal(use.postId, post.id);
  assert.equal(use.platforms.find((v) => v.platform === 'x').status, 'posted');
  assert.equal(use.platforms.length, 1); // nothing is written for the others
});

test('unscheduling keeps approvals; text over a platform limit is refused', async () => {
  const store = memStore();
  let post = await createPost(store, jp, { title: 'Limits', date: '2027-02-03' });
  await assert.rejects(saveVariant(store, jp, post.id, 'x', { body: 'x'.repeat(281) }), /280/);
  post = await saveVariant(store, jp, post.id, 'facebook', { body: 'ok' });
  post = await approve(store, jp, post.id, post.version);
  post = await approve(store, carlos, post.id, post.version);
  post = await schedule(store, jp, post.id);
  post = await unschedule(store, jp, post.id);
  assert.equal(post.status, 'approved');
  assert.ok(approvalState({ version: post.version }, post.approval.approvedBy.map((a) => ({ version: post.version, approver_email: a.email }))).complete);
});

test('blog articles need a title, a description and enough words before publishing', async () => {
  const store = memStore();
  const a = await createBlog(store, jp, { title: 'Is Shopify ADA compliant?' });
  assert.equal(a.slug, 'is-shopify-ada-compliant');
  await assert.rejects(setBlogPublished(store, jp, a.id, true), /description/);
  await updateBlog(store, jp, a.id, { description: 'A short answer.', body: 'word '.repeat(130) });
  const live = await setBlogPublished(store, jp, a.id, true);
  assert.equal(live.status, 'published');
  await assert.rejects(updateBlog(store, jp, a.id, { slug: 'new-address' }), /live/);
  await assert.rejects(createBlog(store, jp, { title: 'Is Shopify ADA compliant?' }), /address/);
});

test('JP or Carlos can approve alone with an override; others cannot, and an edit clears it', async () => {
  const store = memStore();
  const emerson = { email: 'emerson@crierpr.com', name: 'Emerson', role: 'operator' };
  let post = await createPost(store, jp, { title: 'Override post', date: '2027-01-20', bucket: 'overlay', cta: 'check' });
  post = await saveVariant(store, jp, post.id, 'linkedin', { body: 'Hello' });
  post = await submitForReview(store, jp, post.id);

  await assert.rejects(approve(store, emerson, post.id, post.version, { override: true }), /Only JP and Carlos/);
  post = await approve(store, carlos, post.id, post.version, { override: true });
  assert.equal(post.status, 'approved');
  assert.equal(post.approval.complete, true);
  assert.equal(post.approval.overriddenBy, 'Carlos Marruffo');
  assert.equal(post.approval.approvedBy[0].override, true);
  post = await schedule(store, carlos, post.id);
  assert.equal(post.status, 'scheduled');
  await unschedule(store, carlos, post.id);

  // An edit clears the override like any other approval.
  post = await saveVariant(store, jp, post.id, 'linkedin', { body: 'Changed' });
  assert.equal(post.approval.complete, false);
  assert.equal(post.approval.overriddenBy, null);

  // Approving normally first, then overriding, upgrades the same approval.
  post = await approve(store, jp, post.id, post.version);
  assert.equal(post.status, 'review');
  post = await approve(store, jp, post.id, post.version, { override: true });
  assert.equal(post.status, 'approved');
  assert.equal(post.approval.approvedBy.length, 1);
});

test('moving a post to another date keeps its approval and moves its queued times', async () => {
  const store = memStore();
  let post = await createPost(store, jp, { title: 'Date move', date: '2030-01-13', bucket: 'origin', cta: 'check' });
  post = await saveVariant(store, jp, post.id, 'linkedin', { body: 'Hello' });
  post = await approve(store, jp, post.id, post.version, { override: true });
  post = await schedule(store, jp, post.id);
  const version = post.version;
  post = await updatePost(store, jp, post.id, { date: '2030-01-09' });
  assert.equal(post.version, version);
  assert.equal(post.status, 'scheduled');
  assert.equal(post.approval.complete, true);
  assert.equal(post.variants.find((v) => v.platform === 'linkedin').scheduledAt, '2030-01-09T16:00:00.000Z');
  // A day whose posting time has passed would send it at once, and no date would send it tomorrow.
  await assert.rejects(updatePost(store, jp, post.id, { date: '2020-01-09' }), { code: 'date_passed' });
  await assert.rejects(updatePost(store, jp, post.id, { date: '' }), { code: 'scheduled' });
  assert.equal((await getPost(store, post.id)).date, '2030-01-09');
  // A wording change still clears it.
  post = await updatePost(store, jp, post.id, { title: 'New title' });
  assert.equal(post.approval.complete, false);
});

test('standard sources are saved for the team, cleaned and capped', async () => {
  const store = memStore();
  assert.deepEqual(await getSavedSources(store), []);
  const saved = await setSavedSources(store, jp, ' Source one: https://example.com \n\n Source two ');
  assert.deepEqual(saved, ['Source one: https://example.com', 'Source two']);
  assert.deepEqual(await getSavedSources(store), saved);
});

test('deleting a post keeps its uploaded files, takes its ad backgrounds, and is refused once it has gone out', async () => {
  const store = memStore();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const post = await createPost(store, jp, { title: 'To delete' });
  const photo = await addMedia(store, jp, { filename: 'photo.png', data: png, postId: post.id });
  const plate = await addMedia(store, jp, { filename: 'plate.png', data: png, postId: post.id });
  await updateMedia(store, jp, plate.id, { notes: 'ad-background' });
  await deletePost(store, jp, post.id);
  assert.equal((await listPosts(store)).length, 0);
  const left = await listMedia(store);
  assert.deepEqual(left.map((m) => m.id), [photo.id]);
  assert.deepEqual(left[0].usedIn, []);
  await assert.rejects(updateMedia(store, jp, plate.id, { notes: '' }));

  const out = await createPost(store, jp, { title: 'Went out' });
  await saveVariant(store, jp, out.id, 'x', { body: 'Hello' });
  await markPosted(store, jp, out.id, 'x', '');
  await assert.rejects(deletePost(store, jp, out.id), /already published/);
});

test('finished images are copied to the library once, named after the post, and outlive it', async () => {
  const store = memStore();
  const post = await createPost(store, jp, { title: 'Ad: Check what’s in your website.' });
  await assert.rejects(saveFinished(store, jp, post.id), /no designs/);
  const repo = socialRepo(store);
  const slide = await repo.insertAsset({ post_id: post.id, kind: 'design', slide: 0, layout: { layout: 'ad' }, alt_text: 'A jar', name: 'Slide 1' });
  for (const f of ['square', 'portrait', 'story', 'landscape']) await repo.putRender(slide.id, f, { width: 1, height: 1, png: Buffer.from(f) });
  assert.deepEqual(await saveFinished(store, jp, post.id), { saved: 4, already: 0 });
  assert.deepEqual(await saveFinished(store, jp, post.id), { saved: 0, already: 4 });
  // Only the size that changed is saved again, beside the first one.
  await repo.putRender(slide.id, 'square', { width: 1, height: 1, png: Buffer.from('new square') });
  assert.deepEqual(await deletePost(store, jp, post.id, { keepImages: true }), { kept: { saved: 1, already: 3 } });
  const left = await listMedia(store);
  assert.deepEqual(left.map((m) => m.name).sort(), ['Check Whats In Your Website Landscape.png', 'Check Whats In Your Website Portrait.png', 'Check Whats In Your Website Square V2.png', 'Check Whats In Your Website Square.png', 'Check Whats In Your Website Story.png']);
  assert.ok(left.every((m) => m.finished && m.altText === 'A jar' && m.postId === null));
});

test('an ad can be used as a new one: wording and files come across, approvals and dates do not', async () => {
  const store = memStore();
  const source = await createPost(store, jp, { title: 'Label ad', date: '2027-01-13' });
  const clip = await socialRepo(store).insertAsset({ post_id: source.id, kind: 'video', name: 'clip.mp4', content_type: 'video/mp4', bytes: 1, notes: '', slide: 0, layout: {}, alt_text: '' });
  await saveVariant(store, jp, source.id, 'linkedin', { body: 'Old words', mediaMode: 'uploads', mediaIds: [clip.id] });
  await approve(store, jp, source.id, (await getPost(store, source.id)).version);
  const before = await getPost(store, source.id);
  const copy = await copyPost(store, jp, source.id);
  assert.notEqual(copy.id, source.id);
  assert.equal(copy.title, 'Label ad (new)');
  assert.equal(copy.status, 'draft');
  assert.equal(copy.date, null);
  assert.equal(copy.approval.approvedBy.length, 0);
  assert.equal(copy.variants.find((v) => v.platform === 'linkedin').body, 'Old words');
  await saveVariant(store, jp, copy.id, 'linkedin', { body: 'New words' });
  const after = await getPost(store, source.id);
  assert.equal(after.variants.find((v) => v.platform === 'linkedin').body, 'Old words');
  assert.equal(after.version, before.version);
  assert.deepEqual(copy.media.map((m) => m.id), [clip.id], 'the copy shows the original\u2019s video');
  await deletePost(store, jp, source.id);
  assert.deepEqual((await getPost(store, copy.id)).media.map((m) => m.id), [clip.id], 'and keeps it after the original is deleted');
});
