import express from 'express';
import config from '../lib/config.js';
import { log } from '../lib/logger.js';
import { getStore } from '../lib/store.js';
import { PortalError, sessionFor, isStaff, contentDisposition, clearSessionCookie } from '../lib/portal.js';
import {
  BUILDER, listPosts, getPost, createPost, updatePost, deletePost, copyPost, saveFinished, saveVariant, saveSlides, previewDesign,
  listMedia, addMedia, updateMedia, deleteMedia, mediaFile, mediaThumb, renderFile, submitForReview, approve, deny, withdrawApproval,
  schedule, unschedule, setHeld, markPosted, importPlan, approvalState, canOverride, getSavedSources, setSavedSources, PLATFORMS,
} from '../lib/social.js';
import { socialRepo } from '../lib/social-repo.js';
import { notChanged, sendFile } from '../lib/file-cache.js';
import { connectionStatus, runVariant, testConnection, mediaFor } from '../lib/social-publish.js';
import { imagesToPdf } from '../lib/social-layouts.js';
import { listBlog, getBlog, createBlog, updateBlog, setBlogPublished, deleteBlog, previewHtml, blogDraftCreator } from '../lib/blog.js';

/**
 * Team API for the posting engine and the blog, mounted at /api/portal/social and /api/portal/blog.
 * Every route needs a team session (the owner or any operator). Clients get "not found".
 */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const staffOnly = wrap(async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await sessionFor(await getStore(), req);
  if (!session) throw new PortalError('Your session has ended. Sign in again.', { code: 'signed_out', status: 401 });
  if (!isStaff(session)) throw new PortalError('Not found.', { code: 'not_found', status: 404 });
  req.portal = session;
  next();
});

const rawUpload = express.raw({ type: 'application/octet-stream', limit: `${config.portal.maxFileMb}mb` });
// Slides carry only text and settings, but ten of them with notes can pass the global 100 kB.
const bigJson = express.json({ limit: '1mb' });

function errorHandler(err, req, res, _next) {
  let status = err.status ?? 500;
  let message = err.public === true ? err.message : 'Something went wrong on our side. Please try again.';
  let code = err.code ?? 'error';
  if (err.type === 'entity.too.large') { status = 413; code = 'file_too_large'; message = `That file is over the ${config.portal.maxFileMb} MB limit.`; }
  if (code === 'signed_out') clearSessionCookie(res);
  if (status >= 500) log.error('social api error', { err: err.message, code, path: req.path, stack: err.stack?.split('\n')[1] });
  res.status(status).json({ ok: false, code, field: err.field ?? undefined, error: message });
}

/* ================================================================ social === */

export const social = express.Router();
social.use(staffOnly);

social.get('/saved-sources', wrap(async (req, res) => { res.json({ ok: true, sources: await getSavedSources(await getStore()) }); }));
social.put('/saved-sources', wrap(async (req, res) => { res.json({ ok: true, sources: await setSavedSources(await getStore(), req.portal, req.body?.sources) }); }));

social.get('/config', wrap(async (req, res) => {
  res.json({ ok: true, builder: BUILDER, connections: connectionStatus(), approvers: config.social.approvers, savedSources: await getSavedSources(await getStore()), me: { email: req.portal.email, name: req.portal.name, canOverride: canOverride(req.portal) } });
}));

social.get('/posts', wrap(async (req, res) => {
  const store = await getStore();
  const [posts, media] = await Promise.all([listPosts(store), listMedia(store)]);
  res.json({ ok: true, posts, media, connections: connectionStatus() });
}));

social.post('/posts', wrap(async (req, res) => {
  res.json({ ok: true, post: await createPost(await getStore(), req.portal, req.body ?? {}) });
}));

social.post('/import-plan', wrap(async (req, res) => {
  const store = await getStore();
  const result = await importPlan(store, req.portal, { createBlogDraft: blogDraftCreator(store, req.portal) });
  res.json({ ok: true, ...result });
}));

social.get('/posts/:id', wrap(async (req, res) => { res.json({ ok: true, post: await getPost(await getStore(), req.params.id) }); }));
social.put('/posts/:id', wrap(async (req, res) => { res.json({ ok: true, post: await updatePost(await getStore(), req.portal, req.params.id, req.body ?? {}) }); }));
social.delete('/posts/:id', wrap(async (req, res) => { res.json({ ok: true, ...(await deletePost(await getStore(), req.portal, req.params.id, { keepImages: req.query.keepImages === '1' })) }); }));
social.post('/posts/:id/copy', wrap(async (req, res) => { res.json({ ok: true, post: await copyPost(await getStore(), req.portal, req.params.id) }); }));
social.post('/posts/:id/save-images', wrap(async (req, res) => { res.json({ ok: true, ...(await saveFinished(await getStore(), req.portal, req.params.id)) }); }));

social.put('/posts/:id/variants/:platform', wrap(async (req, res) => {
  res.json({ ok: true, post: await saveVariant(await getStore(), req.portal, req.params.id, req.params.platform, req.body ?? {}) });
}));

social.put('/posts/:id/slides', bigJson, wrap(async (req, res) => {
  res.json({ ok: true, post: await saveSlides(await getStore(), req.portal, req.params.id, req.body?.slides ?? []) });
}));

/** The saved LinkedIn images as a PDF, to upload to LinkedIn by hand as a swipe carousel. */
social.get('/posts/:id/variants/:platform/carousel.pdf', wrap(async (req, res) => {
  const store = await getStore();
  const post = await getPost(store, req.params.id);
  const variant = post.variants.find((v) => v.platform === req.params.platform && v.platform.startsWith('linkedin'));
  if (!variant) throw new PortalError('Only LinkedIn versions can be downloaded as a PDF.', { code: 'bad_platform', status: 400 });
  // Read as the page version, because personal accounts have no image limit of their own.
  const images = await mediaFor(socialRepo(store), { platform: 'linkedin', post_id: post.id, media_mode: variant.mediaMode, media_ids: variant.mediaIds });
  if (!images.length || images.some((m) => m.kind === 'video')) throw new PortalError('This version has no slides or images to put in a PDF.', { code: 'nothing_to_pdf', status: 409 });
  // "Our client got sued. So we built it." becomes "Our Client Got Sued So We Built It LinkedIn Carousel.pdf".
  const name = post.title.replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase()).slice(0, 90).trim() || 'Post';
  const pdf = await imagesToPdf(images, post.title);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition(`${name} LinkedIn Carousel.pdf`));
  res.send(Buffer.from(pdf));
}));

social.post('/posts/:id/review', wrap(async (req, res) => { res.json({ ok: true, post: await submitForReview(await getStore(), req.portal, req.params.id) }); }));
social.post('/posts/:id/approve', wrap(async (req, res) => { res.json({ ok: true, post: await approve(await getStore(), req.portal, req.params.id, req.body?.version, { override: req.body?.override === true }) }); }));
social.post('/posts/:id/deny', wrap(async (req, res) => { res.json({ ok: true, post: await deny(await getStore(), req.portal, req.params.id, req.body?.version, req.body?.reason) }); }));
social.post('/posts/:id/withdraw', wrap(async (req, res) => { res.json({ ok: true, post: await withdrawApproval(await getStore(), req.portal, req.params.id) }); }));
social.post('/posts/:id/schedule', wrap(async (req, res) => { res.json({ ok: true, post: await schedule(await getStore(), req.portal, req.params.id) }); }));
social.post('/posts/:id/unschedule', wrap(async (req, res) => { res.json({ ok: true, post: await unschedule(await getStore(), req.portal, req.params.id) }); }));
social.post('/posts/:id/hold', wrap(async (req, res) => { res.json({ ok: true, post: await setHeld(await getStore(), req.portal, req.params.id, req.body?.held !== false) }); }));
social.post('/posts/:id/variants/:platform/mark-posted', wrap(async (req, res) => {
  res.json({ ok: true, post: await markPosted(await getStore(), req.portal, req.params.id, req.params.platform, req.body?.url, req.body?.date) });
}));

/** Post one approved version now, ahead of its time. */
social.post('/posts/:id/variants/:platform/post-now', wrap(async (req, res) => {
  const store = await getStore();
  const repo = socialRepo(store);
  const post = await repo.getPost(req.params.id);
  if (!post) throw new PortalError('That post no longer exists.', { code: 'not_found', status: 404 });
  if (!approvalState(post, await repo.listApprovals(post.id)).complete || !['approved', 'scheduled', 'published'].includes(post.status)) {
    throw new PortalError('This exact version needs both approvals, or an override, before anything is posted.', { code: 'not_approved', status: 409 });
  }
  const variant = (await repo.listVariants(post.id)).find((v) => v.platform === req.params.platform);
  if (!variant || !variant.body.trim()) throw new PortalError('There’s nothing written for this platform yet.', { code: 'empty', status: 409 });
  if (['posted', 'posting'].includes(variant.publish_status)) throw new PortalError('This version has already gone out.', { code: 'already_posted', status: 409 });
  if (!PLATFORMS[variant.platform].auto) throw new PortalError('This one is posted by hand from a personal account.', { code: 'manual', status: 409 });
  if (post.status === 'approved') await repo.updatePost(post.id, { status: 'scheduled' });
  const claimed = await repo.updateVariant(variant.id, { publish_status: 'posting', scheduled_at: variant.scheduled_at ?? new Date() });
  const result = await runVariant(store, claimed, req.portal.name || req.portal.email);
  res.json({ ok: true, result, post: await getPost(store, post.id) });
}));

/**
 * Post the whole approved version now: every platform that's switched on and has text. Connected
 * platforms go out straight away; the rest are marked ready to post by hand.
 */
social.post('/posts/:id/post-now', wrap(async (req, res) => {
  const store = await getStore();
  const repo = socialRepo(store);
  const post = await repo.getPost(req.params.id);
  if (!post) throw new PortalError('That post no longer exists.', { code: 'not_found', status: 404 });
  if (!approvalState(post, await repo.listApprovals(post.id)).complete || !['approved', 'scheduled'].includes(post.status)) {
    throw new PortalError('This exact version needs both approvals, or an override, before anything is posted.', { code: 'not_approved', status: 409 });
  }
  const waiting = (await repo.listVariants(post.id))
    .filter((v) => v.enabled && v.body.trim() && !['posted', 'posting'].includes(v.publish_status));
  if (!waiting.length) throw new PortalError('Nothing is left to post: every platform is posted or switched off.', { code: 'nothing_to_post', status: 409 });
  if (post.status === 'approved') await repo.updatePost(post.id, { status: 'scheduled' });
  const actor = req.portal.name || req.portal.email;
  const results = [];
  for (const v of waiting) {
    const label = PLATFORMS[v.platform].label;
    if (!PLATFORMS[v.platform].auto) {
      await repo.updateVariant(v.id, { publish_status: 'manual', scheduled_at: v.scheduled_at ?? new Date(), error: '' });
      await repo.addLog({ post_id: post.id, actor, action: 'Ready to post by hand', detail: label });
      results.push({ platform: v.platform, label, manual: true });
      continue;
    }
    const claimed = await repo.updateVariant(v.id, { publish_status: 'posting', scheduled_at: new Date() });
    results.push({ platform: v.platform, label, ...(await runVariant(store, claimed, actor)) });
  }
  res.json({ ok: true, results, post: await getPost(store, post.id) });
}));

social.post('/preview', bigJson, wrap(async (req, res) => {
  const { png, width, height } = await previewDesign(await getStore(), req.body?.design ?? {}, req.body?.format);
  res.json({ ok: true, width, height, src: `data:image/png;base64,${png.toString('base64')}` });
}));

social.get('/renders/:assetId/:format', wrap(async (req, res) => {
  const format = String(req.params.format).replace(/\.png$/, '');
  const store = await getStore(); const id = /^[0-9a-f-]{36}$/i.test(req.params.assetId) ? req.params.assetId : null;
  const meta = id && await renderFile(store, id, format, { withData: false });
  const tag = meta && `"${id}-${format}-${new Date(meta.rendered_at).getTime()}"`;
  if (meta && !req.query.download && notChanged(req, res, tag)) return;
  const r = meta && await renderFile(store, id, format);
  if (!r) throw new PortalError('That image isn’t rendered yet. Save the designs first.', { code: 'not_found', status: 404 });
  if (req.query.download) res.setHeader('Content-Disposition', contentDisposition(`Accessrank ${format} ${req.params.assetId.slice(0, 8)}.png`));
  sendFile(req, res, { data: r.png, type: 'image/png', tag });
}));

social.get('/media', wrap(async (req, res) => { res.json({ ok: true, media: await listMedia(await getStore()) }); }));
social.post('/media', rawUpload, wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new PortalError('Upload the file as application/octet-stream.', { code: 'bad_upload', status: 415 });
  const media = await addMedia(await getStore(), req.portal, { filename: String(req.query.name || ''), data: req.body, postId: req.query.postId || null });
  res.json({ ok: true, media });
}));
social.put('/media/:id', wrap(async (req, res) => { res.json({ ok: true, media: await updateMedia(await getStore(), req.portal, req.params.id, req.body ?? {}) }); }));
social.delete('/media/:id', wrap(async (req, res) => { await deleteMedia(await getStore(), req.portal, req.params.id); res.json({ ok: true }); }));
social.get('/media/:id', wrap(async (req, res) => {
  const store = await getStore(); const id = /^[0-9a-f-]{36}$/i.test(req.params.id) ? req.params.id : null;
  const meta = id && await mediaFile(store, id, { withData: false });
  const small = meta?.kind === 'image' && req.query.size === 'thumb' && !req.query.download;
  const tag = `"${id}${small ? '-thumb' : ''}"`;
  if (meta && !req.query.download && notChanged(req, res, tag)) return;
  if (small) {
    const jpg = await mediaThumb(store, meta).catch((err) => { log.warn('social thumbnail failed', { id, err: err.message }); return null; });
    if (jpg) { sendFile(req, res, { data: jpg, type: 'image/jpeg', tag }); return; }
  }
  const file = meta && await mediaFile(store, id);
  if (!file) throw new PortalError('That file no longer exists.', { code: 'not_found', status: 404 });
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${String(file.name).replace(/[^\w .-]/g, '_')}"`);
  sendFile(req, res, { data: file.data, type: file.content_type, tag });
}));

social.get('/connections/:platform/test', wrap(async (req, res) => {
  res.json({ ok: true, ...(await testConnection(req.params.platform)) });
}));

social.use(errorHandler);

/* ================================================================== blog === */

export const blog = express.Router();
blog.use(staffOnly);
blog.get('/', wrap(async (req, res) => { res.json({ ok: true, posts: await listBlog(await getStore()) }); }));
blog.post('/', bigJson, wrap(async (req, res) => { res.json({ ok: true, post: await createBlog(await getStore(), req.portal, req.body ?? {}) }); }));
blog.post('/preview', bigJson, wrap(async (req, res) => { res.json({ ok: true, html: previewHtml(String(req.body?.body ?? '')) }); }));
blog.get('/:id', wrap(async (req, res) => { res.json({ ok: true, post: await getBlog(await getStore(), req.params.id) }); }));
blog.put('/:id', bigJson, wrap(async (req, res) => { res.json({ ok: true, post: await updateBlog(await getStore(), req.portal, req.params.id, req.body ?? {}) }); }));
blog.post('/:id/publish', wrap(async (req, res) => { res.json({ ok: true, post: await setBlogPublished(await getStore(), req.portal, req.params.id, req.body?.published !== false) }); }));
blog.delete('/:id', wrap(async (req, res) => { await deleteBlog(await getStore(), req.params.id); res.json({ ok: true }); }));
blog.use(errorHandler);
