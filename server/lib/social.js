import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';
import { log } from './logger.js';
import { socialRepo } from './social-repo.js';
import { FORMATS, LAYOUTS, THEMES, cleanDesign, imageIdFor, renderDesignPng, slimImage, toJpeg } from './social-layouts.js';
import { PortalError, sanitizeFilename } from './portal.js';

/**
 * The social posting engine: posts, their platform versions, designs, media, approvals and the
 * schedule. Publishing itself lives in social-publish.js.
 *
 * The rules that matter:
 *   - Every edit to what a post says or shows raises its version. Approvals are recorded per
 *     version, so an edit after approval clears them and takes the post off the schedule.
 *   - A post is scheduled only once every required approver has approved the current version.
 *   - Designs are rendered at every platform size when they are saved, so what was approved is
 *     exactly what goes out.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.join(__dirname, '..', 'assets', 'social', 'seed');

export const PLATFORMS = {
  linkedin: { label: 'LinkedIn page', limit: 3000, format: 'square', time: '08:00', auto: true, maxImages: 9 },
  facebook: { label: 'Facebook page', limit: 5000, format: 'square', time: '08:00', auto: true, maxImages: 10 },
  instagram: { label: 'Instagram feed', limit: 2200, format: 'portrait', time: '12:00', auto: true, maxImages: 10 },
  instagram_story: { label: 'Instagram Story', limit: 300, format: 'story', time: '12:00', auto: true, maxImages: 1, note: 'Story text is a note for the sticker and overlay; it is not posted as a caption.' },
  x: { label: 'X', limit: 280, format: 'landscape', time: '08:00', auto: true, maxImages: 4 },
  linkedin_jp: { label: 'LinkedIn (JP, reshare)', limit: 3000, format: 'square', time: '10:00', auto: false, maxImages: 0, note: 'Posted by hand from JP’s own account.' },
  linkedin_carlos: { label: 'LinkedIn (Carlos, reshare)', limit: 3000, format: 'square', time: '10:00', auto: false, maxImages: 0, note: 'Posted by hand from Carlos’s own account.' },
};
export const PLATFORM_ORDER = Object.keys(PLATFORMS);

export const BUCKETS = {
  lawsuit: { label: 'Lawsuit watch', pillar: 'access' },
  overlay: { label: 'Overlay reality check', pillar: 'access' },
  agent: { label: 'Found by AI', pillar: 'rank' },
  rank: { label: 'Rank and speed', pillar: 'rank' },
  origin: { label: 'Our story', pillar: 'story' },
};
export const CTAS = { check: 'Run the free check', beta: 'Apply for the beta', follow: 'Follow' };
const STATUSES = ['idea', 'draft', 'review', 'approved', 'scheduled', 'published', 'held', 'denied'];

/** The note that marks an image as the wordless background of an ad: part of the design, not a file to post. */
export const AD_BACKGROUND = 'ad-background';

const iso = (v) => (v ? new Date(v).toISOString() : null);
const day = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/** The calendar day an instant falls on in the engine's time zone, as YYYY-MM-DD. */
const zonedDay = (v) => new Intl.DateTimeFormat('en-CA', { timeZone: config.social.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(v));
const by = (session) => String(session?.name || session?.email || 'team').slice(0, 120);
const str = (v, max) => String(v ?? '').replace(/\r/g, '').slice(0, max);

/* -------------------------------------------------------------- time --- */

/** The UTC instant for a wall-clock date and time in the engine's time zone (Pacific by default). */
export function zonedToUtc(dateStr, timeStr, tz = config.social.timezone) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
    const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    guess += Date.UTC(y, m - 1, d, hh, mm) - shown;
  }
  return new Date(guess);
}

/* ------------------------------------------------------- media links --- */

const mediaKey = () => crypto.createHash('sha256').update(`social-media:${config.security.ipHashSalt || 'dev-only'}`).digest();
const sign = (s) => crypto.createHmac('sha256', mediaKey()).update(s).digest('base64url').slice(0, 22);

/**
 * Public, unguessable address for one image or video, for the platforms that fetch media by URL
 * (Instagram and Facebook). Served only while the post is approved, scheduled or published.
 */
export function mediaPath(assetId, format = null, ext = 'png') {
  const key = format ? `${assetId}.${format}` : assetId;
  return `/social-media/${key}.${sign(key)}.${ext}`;
}
export function verifyMediaKey(key, sig) { return typeof sig === 'string' && sig.length === 22 && crypto.timingSafeEqual(Buffer.from(sign(key)), Buffer.from(sig)); }

/* ---------------------------------------------------------- approvals --- */

export function approvalState(post, approvals) {
  const current = approvals.filter((a) => a.version === post.version);
  const doneBy = current.map((a) => ({ email: a.approver_email, name: a.approver_name, at: iso(a.approved_at), override: Boolean(a.override) }));
  const required = config.social.approvers;
  const override = current.find((a) => a.override);
  let complete;
  let needed;
  if (override) {
    complete = true;
    needed = [];
  } else if (required.length) {
    const have = new Set(current.map((a) => a.approver_email));
    const missing = required.filter((e) => !have.has(e));
    complete = missing.length === 0;
    needed = missing;
  } else {
    complete = new Set(current.map((a) => a.approver_email)).size >= 2;
    needed = complete ? [] : [`${2 - current.length} more team member${current.length === 1 ? '' : 's'}`];
  }
  return {
    required: required.length ? required : ['any two team members'], approvedBy: doneBy, complete, needed,
    overriddenBy: override ? (override.approver_name || override.approver_email) : null,
  };
}

export function canOverride(session) {
  if (!session) return false;
  const named = config.social.overriders;
  if (named === null) return Boolean(session.isMaster);
  return named.includes(String(session.email || '').toLowerCase());
}

/* --------------------------------------------------------------- shape --- */

function variantOut(v) {
  const p = PLATFORMS[v.platform];
  return {
    id: v.id, platform: v.platform, label: p?.label ?? v.platform, auto: Boolean(p?.auto), limit: p?.limit ?? 0, note: p?.note ?? '',
    enabled: v.enabled, body: v.body, firstComment: v.first_comment, link: v.link, mediaMode: v.media_mode, mediaIds: v.media_ids ?? [],
    scheduledAt: iso(v.scheduled_at), status: v.publish_status, externalUrl: v.external_url, error: v.error, postedAt: iso(v.posted_at),
  };
}

function assetOut(a, renders = []) {
  const mine = renders.filter((r) => r.asset_id === a.id);
  return {
    id: a.id, kind: a.kind, slide: a.slide, name: a.name, postId: a.post_id ?? null, contentType: a.content_type, bytes: a.bytes,
    altText: a.alt_text, notes: a.notes, finished: Boolean(a.kind === 'image' && a.layout?.finished), design: a.kind === 'design' ? a.layout : null, updatedAt: iso(a.updated_at),
    renders: Object.fromEntries(mine.map((r) => [r.format, { width: r.width, height: r.height, at: iso(r.rendered_at) }])),
    url: a.kind === 'design' ? null : `/api/portal/social/media/${a.id}`,
  };
}

function postSummary(p, variants, approvals) {
  const state = approvalState(p, approvals);
  const live = variants.filter((v) => v.enabled && (v.body || v.publish_status !== 'draft'));
  const posted = live.filter((v) => v.publish_status === 'posted');
  const firstPosted = posted.map((v) => iso(v.posted_at)).filter(Boolean).sort()[0];
  return {
    // What has actually gone out, and the first day any of it did.
    posted: { done: posted.length, total: live.length, on: firstPosted ? zonedDay(firstPosted) : null },
    id: p.id, date: day(p.plan_date), bucket: p.bucket, bucketLabel: BUCKETS[p.bucket]?.label ?? p.bucket, pillar: BUCKETS[p.bucket]?.pillar ?? '',
    title: p.title, angle: p.angle, cta: p.cta, status: p.status, version: p.version, createdAt: iso(p.created_at), updatedAt: iso(p.updated_at), updatedBy: p.updated_by_name,
    approvals: { done: state.approvedBy.length, complete: state.complete },
    platforms: live
      .sort((a, b) => PLATFORM_ORDER.indexOf(a.platform) - PLATFORM_ORDER.indexOf(b.platform))
      .map((v) => ({ platform: v.platform, status: v.publish_status, scheduledAt: iso(v.scheduled_at), postedAt: iso(v.posted_at), url: v.external_url })),
  };
}

export async function listPosts(store) {
  const repo = socialRepo(store);
  const [posts, variants, approvals, assets] = await Promise.all([repo.listPosts(), repo.listAllVariants(), repo.listAllApprovals(), repo.listAssets()]);
  return posts.map((p) => ({
    ...postSummary(p, variants.filter((v) => v.post_id === p.id), approvals.filter((a) => a.post_id === p.id)),
    designs: assets.filter((a) => a.kind === 'design' && a.post_id === p.id).length,
  }));
}

async function postOrThrow(repo, id) {
  const post = /^[0-9a-f-]{36}$/i.test(String(id)) ? await repo.getPost(id) : null;
  if (!post) throw new PortalError('That post no longer exists.', { code: 'not_found', status: 404 });
  return post;
}

export async function getPost(store, id) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  const [variants, assets, approvals, logRows] = await Promise.all([
    repo.listVariants(id), repo.listAssets(id), repo.listApprovals(id), repo.listLog(id, 40),
  ]);
  const renders = await repo.renderedFormats(assets.map((a) => a.id));
  // A post made from another one uses files that still sit with the original, so those are listed here too.
  const borrowed = [...new Set(variants.flatMap((v) => v.media_ids ?? []))].filter((m) => !assets.some((a) => a.id === m));
  const files = [...assets, ...(await Promise.all(borrowed.map((m) => repo.getAsset(m)))).filter(Boolean)];
  const byPlatform = Object.fromEntries(variants.map((v) => [v.platform, v]));
  return {
    ...postSummary(post, variants, approvals),
    notes: post.notes, sources: post.sources ?? [], altText: post.alt_text, createdBy: post.created_by_name,
    approval: approvalState(post, approvals),
    variants: PLATFORM_ORDER.map((platform) => (byPlatform[platform] ? variantOut(byPlatform[platform]) : variantOut({
      id: null, platform, enabled: !PLATFORMS[platform].auto ? false : true, body: '', first_comment: '', link: '', media_mode: 'designs', media_ids: [],
      scheduled_at: null, publish_status: 'draft', external_url: '', error: '', posted_at: null,
    }))),
    slides: assets.filter((a) => a.kind === 'design').sort((a, b) => a.slide - b.slide).map((a) => assetOut(a, renders)),
    media: files.filter((a) => a.kind !== 'design' && a.notes !== AD_BACKGROUND).map((a) => assetOut(a)),
    log: logRows.map((l) => ({ at: iso(l.at), actor: l.actor, action: l.action, detail: l.detail })),
  };
}

/* ------------------------------------------------------------- editing --- */

async function note(repo, postId, session, action, detail = '') {
  await repo.addLog({ post_id: postId, actor: session ? by(session) : 'Scheduler', action, detail: String(detail).slice(0, 500) });
}

/**
 * The post changed: raise the version, clear its standing approval and take it off the schedule.
 * Posted variants are left alone; they are history.
 */
async function bump(repo, post, session, what) {
  const wasLive = post.status === 'approved' || post.status === 'scheduled';
  const status = wasLive ? 'review' : ['idea', 'denied'].includes(post.status) ? 'draft' : post.status;
  await repo.updatePost(post.id, { version: post.version + 1, status, updated_by_name: by(session) });
  if (post.status === 'scheduled') {
    for (const v of await repo.listVariants(post.id)) {
      if (v.publish_status === 'queued' || v.publish_status === 'manual') await repo.updateVariant(v.id, { publish_status: 'draft' });
    }
  }
  if (wasLive) await note(repo, post.id, session, 'Approvals cleared', `${what} changed after approval; both approvals are needed again.`);
}

function cleanPostInput(input = {}) {
  const out = {};
  if (input.title !== undefined) out.title = str(input.title, 200).trim();
  if (input.angle !== undefined) out.angle = str(input.angle, 600).trim();
  if (input.notes !== undefined) out.notes = str(input.notes, 4000);
  if (input.altText !== undefined) out.alt_text = str(input.altText, 1000).trim();
  if (input.bucket !== undefined) out.bucket = BUCKETS[input.bucket] ? input.bucket : 'lawsuit';
  if (input.cta !== undefined) out.cta = CTAS[input.cta] ? input.cta : 'check';
  if (input.date !== undefined) {
    if (input.date && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new PortalError('Pick a date for this post.', { code: 'bad_date', field: 'date' });
    out.plan_date = input.date || null;
  }
  if (input.sources !== undefined) {
    out.sources = (Array.isArray(input.sources) ? input.sources : String(input.sources).split('\n'))
      .map((s) => str(s, 400).trim()).filter(Boolean).slice(0, 12);
  }
  return out;
}

export async function createPost(store, session, input = {}) {
  const repo = socialRepo(store);
  const fields = cleanPostInput({ bucket: 'lawsuit', cta: 'check', ...input });
  if (!fields.title) throw new PortalError('Give the post a working title.', { code: 'title_required', field: 'title' });
  // Started from a library file: every platform that takes images begins with that file.
  const file = /^[0-9a-f-]{36}$/i.test(String(input.mediaId ?? '')) ? await repo.getAsset(input.mediaId) : null;
  if (input.mediaId && (!file || file.kind === 'design')) throw new PortalError('That file no longer exists.', { code: 'not_found', status: 404 });
  const post = await repo.insertPost({ ...fields, status: 'draft', created_by_name: by(session), updated_by_name: by(session) });
  if (file) {
    for (const platform of PLATFORM_ORDER.filter((k) => PLATFORMS[k].auto)) {
      await repo.upsertVariant(post.id, platform, { media_mode: 'uploads', media_ids: [file.id], enabled: true });
    }
  }
  await note(repo, post.id, session, 'Created');
  return getPost(store, post.id);
}

/**
 * A new, undated draft made from an existing post: its wording, designs and files, with none of its
 * approvals, schedule or posting record. The original is not touched.
 */
export async function copyPost(store, session, id) {
  const repo = socialRepo(store);
  const source = await postOrThrow(repo, id);
  const post = await repo.insertPost({
    title: `${source.title} (new)`.slice(0, 200), bucket: source.bucket, cta: source.cta, angle: source.angle, notes: source.notes,
    sources: source.sources ?? [], alt_text: source.alt_text, plan_date: null, status: 'draft', created_by_name: by(session), updated_by_name: by(session),
  });
  // An ad's wordless backgrounds belong to its post and go when it is deleted, so the copy gets its own.
  const backgrounds = new Map();
  const ownBackground = async (imageId) => {
    if (backgrounds.has(imageId)) return backgrounds.get(imageId);
    const asset = await repo.getAsset(imageId, true);
    let next = imageId;
    if (asset && asset.notes === AD_BACKGROUND && asset.post_id === id) {
      next = (await repo.insertAsset({
        post_id: post.id, kind: asset.kind, slide: asset.slide, name: asset.name, layout: asset.layout, content_type: asset.content_type,
        data: asset.data, bytes: asset.bytes, alt_text: asset.alt_text, notes: asset.notes, added_by_name: by(session),
      })).id;
    }
    backgrounds.set(imageId, next);
    return next;
  };
  const slides = (await repo.listAssets(id)).filter((a) => a.kind === 'design').sort((a, b) => a.slide - b.slide);
  for (const slide of slides) {
    const layout = structuredClone(slide.layout);
    if (layout.imageId) layout.imageId = await ownBackground(layout.imageId);
    for (const size of Object.values(layout.ad ?? {})) if (size.imageId) size.imageId = await ownBackground(size.imageId);
    const row = await repo.insertAsset({ post_id: post.id, kind: 'design', slide: slide.slide, layout, alt_text: slide.alt_text, name: slide.name, added_by_name: by(session) });
    await renderSlide(store, row.id);
  }
  for (const v of await repo.listVariants(id)) {
    await repo.upsertVariant(post.id, v.platform, {
      enabled: v.enabled, body: v.body, first_comment: v.first_comment, link: v.link, media_mode: v.media_mode, media_ids: v.media_ids ?? [],
    });
  }
  await note(repo, post.id, session, 'Created', `Copied from “${source.title}”`);
  return getPost(store, post.id);
}

export async function updatePost(store, session, id, input = {}) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  const fields = cleanPostInput(input);
  if (fields.title === '') throw new PortalError('Give the post a working title.', { code: 'title_required', field: 'title' });
  // Notes are for the team and never published, so they don't need a new approval.
  // The date is when it goes out, not what it says, so moving it keeps the approvals.
  const content = ['title', 'angle', 'alt_text', 'bucket', 'cta', 'sources']
    .some((k) => fields[k] !== undefined && JSON.stringify(fields[k]) !== JSON.stringify(post[k]));
  const moved = fields.plan_date !== undefined && fields.plan_date !== day(post.plan_date);
  if (moved && !content && post.status === 'scheduled') {
    // Its waiting platforms are about to take the new day, and one already past would go out at once.
    if (!fields.plan_date) throw new PortalError('This post is scheduled. Unschedule it before removing its date.', { code: 'scheduled', field: 'date', status: 409 });
    const late = (await repo.listVariants(id)).find((v) => v.publish_status === 'queued' && defaultTime({ ...post, plan_date: fields.plan_date }, v.platform) <= new Date());
    if (late) throw new PortalError(`The usual ${PLATFORMS[late.platform].label} time on that day has already passed. Pick a later date.`, { code: 'date_passed', field: 'date', status: 409 });
  }
  await repo.updatePost(id, { ...fields, updated_by_name: by(session) });
  const updated = await repo.getPost(id);
  if (content) {
    await bump(repo, updated, session, 'The post');
  } else if (moved) {
    await note(repo, id, session, 'Date changed', `${day(post.plan_date) || 'none'} to ${fields.plan_date || 'none'}`);
    // A scheduled post follows its new date: platforms still waiting move to the new day.
    if (updated.status === 'scheduled') {
      for (const v of await repo.listVariants(id)) {
        if (v.publish_status === 'queued') await repo.updateVariant(v.id, { scheduled_at: defaultTime(updated, v.platform) });
      }
    }
  }
  return getPost(store, id);
}

/** "Ad: Check what’s in your website." → "Check Whats In Your Website": letters, digits and spaces only. */
function fileTitle(title) {
  const words = String(title ?? '').replace(/^Ad:\s*/i, '').replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  let name = '';
  for (const w of words) {
    if (`${name} ${w}`.length > 60) break;
    name = `${name} ${w[0].toUpperCase()}${w.slice(1)}`.trim();
  }
  return name || 'Post';
}

/**
 * Copies a post's finished images into the media library, every slide at every size, as PNG files of their own.
 * They no longer depend on the post. An image that is already there unchanged is not saved twice.
 */
export async function saveFinished(store, session, postId) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, postId);
  const slides = (await repo.listAssets(postId)).filter((a) => a.kind === 'design').sort((a, b) => a.slide - b.slide);
  if (!slides.length) throw new PortalError('This post has no designs to save.', { code: 'no_designs', status: 409 });
  const library = (await repo.listAssets()).filter((a) => a.kind === 'image');
  const have = new Set(library.map((a) => a.layout?.finished?.hash).filter(Boolean));
  const names = new Set(library.map((a) => a.name));
  let saved = 0; let already = 0;
  for (const [i, slide] of slides.entries()) {
    for (const format of Object.keys(FORMATS)) {
      let r = await repo.getRender(slide.id, format);
      if (!r) { await renderSlide(store, slide.id); r = await repo.getRender(slide.id, format); }
      const data = Buffer.from(r.png);
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (have.has(hash)) { already++; continue; }
      const base = `${fileTitle(post.title)}${slides.length > 1 ? ` Slide ${i + 1}` : ''} ${format[0].toUpperCase()}${format.slice(1)}`;
      let name = `${base}.png`;
      for (let n = 2; names.has(name); n++) name = `${base} V${n}.png`;
      await repo.insertAsset({
        post_id: null, kind: 'image', name, content_type: 'image/png', data, bytes: data.length, alt_text: slide.alt_text, added_by_name: by(session),
        layout: { finished: { hash, format, post: post.title } },
      });
      have.add(hash); names.add(name); saved++;
    }
  }
  if (saved) await note(repo, postId, session, 'Saved to the library', `${saved} image${saved === 1 ? '' : 's'}`);
  return { saved, already };
}

export async function deletePost(store, session, id, { keepImages = false } = {}) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  const variants = await repo.listVariants(id);
  if (variants.some((v) => v.publish_status === 'posted')) {
    throw new PortalError('Part of this post is already published. Hold it instead of deleting it, so the record stays.', { code: 'has_posted', status: 409 });
  }
  if (variants.some((v) => v.publish_status === 'posting')) {
    throw new PortalError('This post is going out right now, so it can’t be deleted.', { code: 'posting', status: 409 });
  }
  // Saved first: if this fails, nothing has been deleted.
  const kept = keepImages && (await repo.listAssets(post.id)).some((a) => a.kind === 'design') ? await saveFinished(store, session, post.id) : null;
  // Deleting a post takes its designs with it. Uploaded photos and videos belong to the library, and other
  // posts may use them, so they are let go of first.
  for (const a of await repo.listAssets(post.id)) {
    if (a.kind !== 'design' && a.notes !== AD_BACKGROUND) await repo.updateAsset(a.id, { post_id: null });
  }
  await repo.deletePost(post.id);
  log.info('social post deleted', { id, by: by(session) });
  return { kept };
}

export async function saveVariant(store, session, postId, platform, input = {}) {
  if (!PLATFORMS[platform]) throw new PortalError('Unknown platform.', { code: 'bad_platform', status: 400 });
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, postId);
  const existing = (await repo.listVariants(postId)).find((v) => v.platform === platform);
  if (existing?.publish_status === 'posted' || existing?.publish_status === 'posting') {
    throw new PortalError('This version has already gone out and can’t be edited.', { code: 'already_posted', status: 409 });
  }
  const fields = {};
  if (input.body !== undefined) fields.body = str(input.body, 6000);
  if (input.firstComment !== undefined) fields.first_comment = str(input.firstComment, 1500);
  if (input.link !== undefined) {
    const link = str(input.link, 500).trim();
    if (link && !/^https?:\/\//i.test(link)) throw new PortalError('Links start with https://', { code: 'bad_link', field: 'link' });
    fields.link = link;
  }
  if (input.enabled !== undefined) fields.enabled = Boolean(input.enabled);
  if (input.mediaMode !== undefined) fields.media_mode = ['designs', 'first', 'uploads', 'none'].includes(input.mediaMode) ? input.mediaMode : 'designs';
  if (input.mediaIds !== undefined) fields.media_ids = (Array.isArray(input.mediaIds) ? input.mediaIds : []).filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 10);
  if (input.scheduledAt !== undefined) {
    const at = input.scheduledAt ? new Date(input.scheduledAt) : null;
    if (at && Number.isNaN(at.getTime())) throw new PortalError('That time isn’t valid.', { code: 'bad_time', field: 'scheduledAt' });
    fields.scheduled_at = at;
  }
  const limit = PLATFORMS[platform].limit;
  if (fields.body && limit && fields.body.length > limit) {
    throw new PortalError(`${PLATFORMS[platform].label} allows ${limit.toLocaleString('en-US')} characters; this is ${fields.body.length.toLocaleString('en-US')}.`, { code: 'too_long', field: 'body' });
  }
  const changedContent = ['body', 'first_comment', 'link', 'media_mode', 'media_ids', 'enabled']
    .some((k) => fields[k] !== undefined && JSON.stringify(fields[k]) !== JSON.stringify(existing ? existing[k] : undefined));
  await repo.upsertVariant(postId, platform, fields);
  // A new time on an already scheduled version just moves it; it is not a content change.
  if (fields.scheduled_at !== undefined && post.status === 'scheduled' && existing?.publish_status === 'queued' && !changedContent) {
    await note(repo, postId, session, 'Rescheduled', `${PLATFORMS[platform].label}: ${fields.scheduled_at ? fields.scheduled_at.toISOString() : 'no time'}`);
  }
  if (changedContent) await bump(repo, post, session, `The ${PLATFORMS[platform].label} version`);
  return getPost(store, postId);
}

/* ------------------------------------------------------------- designs --- */

async function imageFor(repo, design, format) {
  const id = imageIdFor(design, format);
  if (!id) return null;
  const asset = await repo.getAsset(id, true);
  if (!asset || asset.kind !== 'image' || !asset.data) return null;
  return { contentType: asset.content_type, data: asset.data };
}

export async function renderSlide(store, assetId) {
  const repo = socialRepo(store);
  const asset = await repo.getAsset(assetId);
  if (!asset || asset.kind !== 'design') return;
  for (const format of Object.keys(FORMATS)) {
    const image = await imageFor(repo, asset.layout, format);
    const out = await renderDesignPng(asset.layout, format, { image });
    await repo.putRender(assetId, format, out);
  }
}

/**
 * Save the post's slides in order. Each slide is { id?, design, altText }. Slides that are gone are
 * deleted; changed ones are rendered again at every size.
 */
export async function saveSlides(store, session, postId, slides = []) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, postId);
  if (!Array.isArray(slides) || slides.length > 10) throw new PortalError('A post can have up to 10 slides.', { code: 'too_many_slides' });
  const existing = (await repo.listAssets(postId)).filter((a) => a.kind === 'design');
  const keep = new Set();
  const toRender = [];
  let changed = false;
  for (let i = 0; i < slides.length; i++) {
    const s = slides[i] ?? {};
    const design = cleanDesign(s.design ?? s);
    const altText = str(s.altText, 1000).trim();
    const prior = s.id ? existing.find((a) => a.id === s.id) : null;
    if (prior) {
      keep.add(prior.id);
      const same = JSON.stringify(prior.layout) === JSON.stringify(design);
      if (!same || prior.slide !== i || prior.alt_text !== altText) {
        await repo.updateAsset(prior.id, { layout: design, slide: i, alt_text: altText });
        changed = true;
      }
      if (!same) toRender.push(prior.id);
    } else {
      const row = await repo.insertAsset({ post_id: postId, kind: 'design', slide: i, layout: design, alt_text: altText, name: `Slide ${i + 1}`, added_by_name: by(session) });
      keep.add(row.id); toRender.push(row.id); changed = true;
    }
  }
  for (const a of existing) if (!keep.has(a.id)) { await repo.deleteAsset(a.id); changed = true; }
  for (const id of toRender) await renderSlide(store, id);
  if (changed) {
    await note(repo, postId, session, 'Designs saved', `${slides.length} slide${slides.length === 1 ? '' : 's'}`);
    await bump(repo, post, session, 'The designs');
  }
  return getPost(store, postId);
}

export async function previewDesign(store, rawDesign, format) {
  const design = cleanDesign(rawDesign);
  const image = await imageFor(socialRepo(store), design, FORMATS[format] ? format : 'square');
  const { png, width, height } = await renderDesignPng(design, FORMATS[format] ? format : 'square', { image });
  return { png, width, height };
}

/* --------------------------------------------------------------- media --- */

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const VIDEO_TYPES = { '.mp4': 'video/mp4', '.mov': 'video/quicktime' };

/** Library files, each with the posts and platform versions that use it, so its row can say what has gone out. */
export async function listMedia(store) {
  const repo = socialRepo(store);
  const [assets, variants] = await Promise.all([repo.listAssets(), repo.listAllVariants()]);
  return assets.filter((a) => a.kind !== 'design' && a.notes !== AD_BACKGROUND).map((a) => {
    const uses = new Map();
    const use = (postId) => { if (!uses.has(postId)) uses.set(postId, { postId, platforms: [] }); return uses.get(postId); };
    if (a.post_id) use(a.post_id);
    for (const v of variants) {
      if (!v.enabled || v.media_mode !== 'uploads' || !(v.media_ids ?? []).includes(a.id)) continue;
      const u = use(v.post_id);
      // Same rule as the calendar: a platform counts once something is written for it or it has gone out.
      if (!v.body && v.publish_status === 'draft') continue;
      u.platforms.push({ platform: v.platform, status: v.publish_status, postedAt: iso(v.posted_at), url: v.external_url });
    }
    for (const d of assets) if (d.kind === 'design' && d.layout?.imageId === a.id && d.post_id) use(d.post_id);
    for (const u of uses.values()) u.platforms.sort((x, y) => PLATFORM_ORDER.indexOf(x.platform) - PLATFORM_ORDER.indexOf(y.platform));
    return { ...assetOut(a), usedIn: [...uses.values()] };
  });
}

export async function addMedia(store, session, { filename, data, postId = null }) {
  if (!Buffer.isBuffer(data) || !data.length) throw new PortalError('That file is empty.', { code: 'file_empty' });
  const name = sanitizeFilename(filename || 'upload');
  const ext = path.extname(name).toLowerCase();
  const contentType = IMAGE_TYPES[ext] || VIDEO_TYPES[ext];
  if (!contentType) throw new PortalError('Upload a PNG, JPG, WebP or GIF image, or an MP4 or MOV video.', { code: 'bad_type' });
  const repo = socialRepo(store);
  if (postId) await postOrThrow(repo, postId);
  const file = { name, contentType, data };
  if (IMAGE_TYPES[ext]) {
    // Social never needs a full-resolution original. If one can't be shrunk, it is kept as it came.
    const slim = await slimImage(data, contentType).catch((err) => { log.warn('image kept at its uploaded size', { name, error: err.message }); return null; });
    if (slim) {
      file.data = slim.data;
      file.contentType = slim.contentType;
      if (slim.contentType !== contentType) file.name = `${path.basename(name, path.extname(name))}${slim.contentType === 'image/png' ? '.png' : '.jpg'}`;
    }
  }
  const row = await repo.insertAsset({
    post_id: postId || null, kind: VIDEO_TYPES[ext] ? 'video' : 'image', name: file.name, content_type: file.contentType, data: file.data, bytes: file.data.length, added_by_name: by(session),
  });
  if (postId) await note(repo, postId, session, 'Media added', name);
  return assetOut(row);
}

export async function updateMedia(store, session, id, input = {}) {
  const repo = socialRepo(store);
  const asset = await repo.getAsset(id);
  if (!asset || asset.kind === 'design') throw new PortalError('That file no longer exists.', { code: 'not_found', status: 404 });
  const fields = {};
  if (input.altText !== undefined) fields.alt_text = str(input.altText, 1000).trim();
  if (input.notes !== undefined) fields.notes = str(input.notes, 1000);
  if (input.name !== undefined) fields.name = sanitizeFilename(input.name);
  if (input.postId !== undefined) {
    if (input.postId) await postOrThrow(repo, input.postId);
    fields.post_id = input.postId || null;
  }
  return assetOut(await repo.updateAsset(id, fields));
}

export async function deleteMedia(store, session, id) {
  const repo = socialRepo(store);
  const asset = await repo.getAsset(id);
  if (!asset || asset.kind === 'design') throw new PortalError('That file no longer exists.', { code: 'not_found', status: 404 });
  const variants = await repo.listAllVariants();
  if (variants.some((v) => (v.media_ids ?? []).includes(id) && ['queued', 'posting'].includes(v.publish_status))) {
    throw new PortalError('A scheduled post uses this file. Unschedule it first.', { code: 'in_use', status: 409 });
  }
  await repo.deleteAsset(id);
}

export async function mediaFile(store, id, { withData = true } = {}) {
  const asset = await socialRepo(store).getAsset(id, withData);
  if (!asset || asset.kind === 'design' || (withData && !asset.data)) return null;
  return asset;
}

/** A small JPEG of an uploaded image for the library, made the first time it is needed and then kept. */
let thumbQueue = Promise.resolve();
export async function mediaThumb(store, asset) {
  const repo = socialRepo(store);
  const kept = await repo.getRender(asset.id, 'thumb'); if (kept) return kept.png;
  // One at a time: a library full of new images would otherwise open a browser page for each.
  const job = thumbQueue.then(async () => {
    const again = await repo.getRender(asset.id, 'thumb'); if (again) return again.png;
    const full = await repo.getAsset(asset.id, true); if (!full?.data) return null;
    const jpg = await toJpeg(full.data, full.content_type, { max: 480, quality: 0.8 });
    await repo.putRender(asset.id, 'thumb', { width: 480, height: 480, png: jpg });
    return jpg;
  });
  thumbQueue = job.catch(() => {});
  return job;
}

export async function renderFile(store, assetId, format, { withData = true } = {}) {
  if (!FORMATS[format]) return null;
  return socialRepo(store).getRender(assetId, format, withData);
}

/** Public media for the platforms: only once the post it belongs to has been approved. */
export async function publicMedia(store, assetId, format) {
  const repo = socialRepo(store);
  const asset = await repo.getAsset(assetId);
  if (!asset) return null;
  if (asset.post_id) {
    const post = await repo.getPost(asset.post_id);
    if (!post || !['approved', 'scheduled', 'published'].includes(post.status)) return null;
  } else {
    // Library media is public only while a queued or posting version uses it.
    const used = (await repo.listAllVariants()).some((v) => (v.media_ids ?? []).includes(assetId) && ['queued', 'posting', 'posted'].includes(v.publish_status));
    if (!used) return null;
  }
  if (format) {
    const r = await repo.getRender(assetId, format);
    return r ? { contentType: 'image/png', data: r.png } : null;
  }
  const full = await repo.getAsset(assetId, true);
  return full?.data ? { contentType: full.content_type, data: full.data } : null;
}

/* ---------------------------------------------------- approve & schedule --- */

export async function submitForReview(store, session, id) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  if (!['idea', 'draft', 'held', 'denied'].includes(post.status)) return getPost(store, id);
  await repo.updatePost(id, { status: 'review', updated_by_name: by(session) });
  await note(repo, id, session, 'Sent for review', `Version ${post.version}`);
  return getPost(store, id);
}

export async function approve(store, session, id, version, { override = false } = {}) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  if (Number(version) !== post.version) {
    throw new PortalError('This post changed while you were reading it. Review the latest version, then approve.', { code: 'stale_version', status: 409 });
  }
  if (!['draft', 'review', 'approved'].includes(post.status)) {
    throw new PortalError('Only a draft or a post in review can be approved.', { code: 'bad_status', status: 409 });
  }
  const email = String(session.email || '').toLowerCase();
  if (!email) throw new PortalError('Your sign-in has no email address, so it can’t approve.', { code: 'no_email', status: 403 });
  if (override && !canOverride(session)) {
    throw new PortalError('Only JP and Carlos can approve a post on their own.', { code: 'not_overrider', status: 403 });
  }
  if (!override && config.social.approvers.length && !config.social.approvers.includes(email)) {
    throw new PortalError('You aren’t one of the approvers for social posts.', { code: 'not_approver', status: 403 });
  }
  await repo.addApproval({ post_id: id, version: post.version, approver_email: email, approver_name: by(session), override });
  await note(repo, id, session, override ? 'Approved with override' : 'Approved',
    override ? `Version ${post.version}, approved alone without a second approval` : `Version ${post.version}`);
  const state = approvalState(post, await repo.listApprovals(id));
  if (state.complete) {
    await repo.updatePost(id, { status: 'approved' });
    await note(repo, id, null, 'Ready to schedule', override ? 'Approved by override.' : 'Every required approval is in.');
  } else if (post.status !== 'review') {
    await repo.updatePost(id, { status: 'review' });
  }
  return getPost(store, id);
}

export async function withdrawApproval(store, session, id) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  if (post.status === 'scheduled') throw new PortalError('Unschedule the post first.', { code: 'scheduled', status: 409 });
  await repo.removeApproval(id, post.version, String(session.email || '').toLowerCase());
  if (post.status === 'approved') await repo.updatePost(id, { status: 'review' });
  await note(repo, id, session, 'Approval withdrawn', `Version ${post.version}`);
  return getPost(store, id);
}

/**
 * Say no to a post. It comes off the schedule and its approvals are cleared, but it stays on record
 * with the reason. Editing it, or sending it for review again, reopens it.
 */
export async function deny(store, session, id, version, reason = '') {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  if (Number(version) !== post.version) {
    throw new PortalError('This post changed while you were reading it. Review the latest version first.', { code: 'stale_version', status: 409 });
  }
  if (!['draft', 'review', 'approved', 'scheduled'].includes(post.status)) {
    throw new PortalError('Only a draft, or a post in review, approved or scheduled, can be denied.', { code: 'bad_status', status: 409 });
  }
  const email = String(session.email || '').toLowerCase();
  if (!canOverride(session) && config.social.approvers.length && !config.social.approvers.includes(email)) {
    throw new PortalError('You aren’t one of the approvers for social posts.', { code: 'not_approver', status: 403 });
  }
  if ((await repo.listVariants(id)).some((v) => ['posting', 'posted'].includes(v.publish_status))) {
    throw new PortalError('Part of this post has already gone out, so it can’t be denied.', { code: 'has_posted', status: 409 });
  }
  if (post.status === 'scheduled') await unschedule(store, session, id);
  for (const a of await repo.listApprovals(id)) {
    if (a.version === post.version) await repo.removeApproval(id, post.version, a.approver_email);
  }
  await repo.updatePost(id, { status: 'denied', updated_by_name: by(session) });
  await note(repo, id, session, 'Denied', str(reason, 400).trim() || `Version ${post.version}`);
  return getPost(store, id);
}

export function defaultTime(post, platform) {
  const date = day(post.plan_date) || day(new Date(Date.now() + 86_400_000));
  return zonedToUtc(date, PLATFORMS[platform].time);
}

export async function schedule(store, session, id) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  const state = approvalState(post, await repo.listApprovals(id));
  if (!state.complete || post.status !== 'approved') {
    throw new PortalError('This exact version needs both approvals, or an override, before it can be scheduled.', { code: 'not_approved', status: 409 });
  }
  const variants = (await repo.listVariants(id)).filter((v) => v.enabled && v.body.trim() && v.publish_status !== 'posted');
  if (!variants.length) throw new PortalError('Write at least one platform version first.', { code: 'nothing_to_post', status: 409 });
  for (const v of variants) {
    const at = v.scheduled_at ? new Date(v.scheduled_at) : defaultTime(post, v.platform);
    await repo.updateVariant(v.id, { scheduled_at: at, publish_status: 'queued', error: '' });
  }
  await repo.updatePost(id, { status: 'scheduled', updated_by_name: by(session) });
  await note(repo, id, session, 'Scheduled', variants.map((v) => PLATFORMS[v.platform].label).join(', '));
  return getPost(store, id);
}

export async function unschedule(store, session, id) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  if (post.status !== 'scheduled') return getPost(store, id);
  for (const v of await repo.listVariants(id)) {
    if (['queued', 'manual', 'failed'].includes(v.publish_status)) await repo.updateVariant(v.id, { publish_status: 'draft' });
  }
  await repo.updatePost(id, { status: 'approved' });
  await note(repo, id, session, 'Unscheduled');
  return getPost(store, id);
}

export async function setHeld(store, session, id, held) {
  const repo = socialRepo(store);
  const post = await postOrThrow(repo, id);
  if (held) {
    if (post.status === 'scheduled') await unschedule(store, session, id);
    await repo.updatePost(id, { status: 'held' });
    await note(repo, id, session, 'Held');
  } else if (post.status === 'held') {
    await repo.updatePost(id, { status: 'draft' });
    await note(repo, id, session, 'Released from hold');
  }
  return getPost(store, id);
}

/**
 * A version posted by hand: record where it went, and when, so the calendar stays true. This works
 * without approvals, because it records something that has already happened.
 */
export async function markPosted(store, session, id, platform, url = '', date = '') {
  const repo = socialRepo(store);
  await postOrThrow(repo, id);
  const v = (await repo.listVariants(id)).find((x) => x.platform === platform);
  if (!v) throw new PortalError('That version doesn’t exist.', { code: 'not_found', status: 404 });
  const link = str(url, 500).trim();
  if (link && !/^https?:\/\//i.test(link)) throw new PortalError('Paste the post’s full address, starting with https://', { code: 'bad_link', field: 'url' });
  if (v.publish_status === 'posted' || v.publish_status === 'posting') throw new PortalError('This version has already gone out.', { code: 'already_posted', status: 409 });
  const today = zonedDay(new Date());
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || date > today)) {
    throw new PortalError('Pick the day it went out: today or earlier.', { code: 'bad_date', field: 'date' });
  }
  const at = date && date !== today ? zonedToUtc(date, '12:00') : new Date();
  await repo.updateVariant(v.id, { publish_status: 'posted', posted_at: at, external_url: link, error: '' });
  await note(repo, id, session, 'Marked as posted', `${PLATFORMS[platform].label}${link ? `: ${link}` : ''}`);
  await settlePost(repo, id);
  return getPost(store, id);
}

/** When nothing is left waiting, the post becomes published, whether it was scheduled or posted by hand. */
export async function settlePost(repo, postId) {
  const post = await repo.getPost(postId);
  if (!post || post.status === 'published') return;
  const live = (await repo.listVariants(postId)).filter((v) => v.enabled && v.body.trim());
  if (live.length && live.every((v) => v.publish_status === 'posted')) {
    await repo.updatePost(postId, { status: 'published' });
    await note(repo, postId, null, 'Published', 'Every version has gone out.');
  }
}

/* -------------------------------------------------------- the 2027 plan --- */

const SLIDE_PLATFORMS = { linkedin: 'designs', facebook: 'first', instagram: 'designs', instagram_story: 'first', x: 'first' };

/**
 * Load Accessrank's January–June 2027 plan: 26 posts, January written in full with designs for
 * every platform, the first video, and two blog drafts. Skips anything already loaded, so it is
 * safe to press twice.
 */
export async function importPlan(store, session, { createBlogDraft } = {}) {
  const repo = socialRepo(store);
  const plan = JSON.parse(fs.readFileSync(path.join(SEED_DIR, 'plan-2027.json'), 'utf8'));
  const existing = await repo.listPosts();
  const have = new Set(existing.map((p) => `${day(p.plan_date)}|${p.title}`));
  const full = Object.fromEntries(plan.january.map((j) => [j.date, j]));
  let created = 0;
  for (const c of plan.calendar) {
    const j = full[c.date];
    const title = j?.title ?? c.title;
    if (have.has(`${c.date}|${title}`)) continue;
    const post = await repo.insertPost({
      plan_date: c.date, bucket: c.bucket, title, angle: c.angle, cta: c.cta, status: j ? 'draft' : 'idea',
      notes: [j?.note, c.ownerStory ? `Owner story option: ${c.ownerStory}. Only with the owner’s permission on file.` : ''].filter(Boolean).join('\n'),
      sources: j?.sources ?? [], alt_text: j?.alt ?? '', created_by_name: by(session), updated_by_name: by(session),
    });
    created++;
    if (!j) { await note(repo, post.id, session, 'Loaded from the 2027 plan', 'Topic only; to be written.'); continue; }
    const link = c.cta === 'beta' ? 'https://accessrank.ai/beta' : c.cta === 'check' ? 'https://accessrank.ai/home#audit' : '';
    for (const [platform, body] of Object.entries(j.variants)) {
      const key = platform === 'story' ? 'instagram_story' : platform;
      await repo.upsertVariant(post.id, key, { body, link, media_mode: SLIDE_PLATFORMS[key] ?? 'designs', enabled: true });
    }
    const voices = plan.voices?.[c.date];
    if (voices) {
      await repo.upsertVariant(post.id, 'linkedin_jp', { body: voices.jp, enabled: true, media_mode: 'none' });
      await repo.upsertVariant(post.id, 'linkedin_carlos', { body: voices.carlos, enabled: true, media_mode: 'none' });
    }
    for (let i = 0; i < j.slides.length; i++) {
      const design = cleanDesign({ ...j.slides[i], footer: 'accessrank.ai' });
      const row = await repo.insertAsset({ post_id: post.id, kind: 'design', slide: i, layout: design, alt_text: i === 0 ? j.alt : '', name: `Slide ${i + 1}`, added_by_name: by(session) });
      await renderSlide(store, row.id);
    }
    await note(repo, post.id, session, 'Loaded from the 2027 plan', 'Copy for every platform and designs at every size. Ready for review.');
  }

  let video = null;
  const videoFile = path.join(SEED_DIR, 'how-your-products-sound-15s.mp4');
  const media = await repo.listAssets();
  if (fs.existsSync(videoFile) && !media.some((a) => a.kind === 'video' && a.name === 'How Your Products Sound 15s.mp4')) {
    const data = fs.readFileSync(videoFile);
    video = await repo.insertAsset({
      kind: 'video', name: 'How Your Products Sound 15s.mp4', content_type: 'video/mp4', data, bytes: data.length, added_by_name: by(session),
      alt_text: 'A shopper tabs through three shirts. The navy one is announced only as "Image 5678." Closing card: This is how your products sound to someone who cannot see.',
      notes: '15 seconds, 1280 × 720 (16:9) with captions. Runs as-is on LinkedIn, Facebook and X. Reframe to 9:16 for Instagram Reels and Stories.',
    });
  }

  let blog = 0;
  if (createBlogDraft) for (const d of plan.blogDrafts ?? []) if (await createBlogDraft(d)) blog++;
  log.info('social plan imported', { created, video: Boolean(video), blog });
  return { created, video: Boolean(video), blog };
}

export const BUILDER = {
  formats: Object.fromEntries(Object.entries(FORMATS).map(([k, v]) => [k, { width: v.width, height: v.height, label: v.label, use: v.use }])),
  layouts: LAYOUTS, themes: Object.keys(THEMES), buckets: BUCKETS, ctas: CTAS,
  platforms: Object.fromEntries(Object.entries(PLATFORMS).map(([k, v]) => [k, { label: v.label, limit: v.limit, format: v.format, auto: v.auto, note: v.note ?? '', time: v.time, maxImages: v.maxImages }])),
  statuses: STATUSES,
};

/* ------------------------------------------------------- saved sources --- */

/** The team's standard source lines, ready to add to any post (see migration 019). */
export async function getSavedSources(store) {
  const value = await socialRepo(store).getSetting('saved_sources');
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [];
}

export async function setSavedSources(store, session, lines) {
  const clean = (Array.isArray(lines) ? lines : String(lines ?? '').split('\n'))
    .map((s) => str(s, 400).trim()).filter(Boolean).slice(0, 12);
  await socialRepo(store).setSetting('saved_sources', clean, by(session));
  return clean;
}
