import crypto from 'node:crypto';
import config from './config.js';
import { log } from './logger.js';
import { socialRepo } from './social-repo.js';
import { PLATFORMS, mediaPath, settlePost } from './social.js';

/**
 * Publishing: the platform connectors and the scheduler that calls them.
 *
 * Each connector turns on when its credentials are set (see config.social). A version whose
 * platform isn't connected, or that is posted by hand (the personal LinkedIn reshares), becomes
 * "Post by hand" at its time: the text and images wait in the portal to copy.
 *
 * These connectors follow each platform's published API. They can only be proven against the real
 * accounts: use "Test connection" in the portal once the keys are in, then post one version with
 * "Post now" before trusting the schedule.
 */

const TIMEOUT_MS = 60_000;

class PublishError extends Error {
  constructor(message, detail) { super(message); this.detail = detail; }
}

async function http(url, { method = 'GET', headers = {}, body, json } = {}) {
  const res = await fetch(url, {
    method,
    headers: json !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: json !== undefined ? JSON.stringify(json) : body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.error?.message || data.detail || data.title || data.errors?.[0]?.message)) || `${res.status} ${res.statusText}`;
    throw new PublishError(`${res.status}: ${String(msg).slice(0, 300)}`, data);
  }
  return { data, headers: res.headers, status: res.status };
}

export function connectionStatus() {
  const s = config.social;
  return {
    linkedin: { connected: Boolean(s.linkedin.accessToken && s.linkedin.orgId), needs: ['LINKEDIN_ACCESS_TOKEN', 'LINKEDIN_ORG_ID'] },
    facebook: { connected: Boolean(s.meta.pageId && s.meta.pageToken), needs: ['META_PAGE_ID', 'META_PAGE_ACCESS_TOKEN'] },
    instagram: { connected: Boolean(s.meta.igUserId && s.meta.pageToken), needs: ['META_IG_USER_ID', 'META_PAGE_ACCESS_TOKEN'] },
    instagram_story: { connected: Boolean(s.meta.igUserId && s.meta.pageToken), needs: ['META_IG_USER_ID', 'META_PAGE_ACCESS_TOKEN'] },
    x: { connected: Boolean(s.x.apiKey && s.x.apiSecret && s.x.accessToken && s.x.accessSecret), needs: ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET'] },
    linkedin_jp: { connected: false, manual: true, needs: [] },
    linkedin_carlos: { connected: false, manual: true, needs: [] },
  };
}

/* ------------------------------------------------------------ media --- */

/**
 * The images or video a version carries, in order: { kind, contentType, data, url }.
 * `url` is the public address the platform fetches (Instagram and Facebook need one).
 */
export async function mediaFor(repo, variant) {
  const platform = PLATFORMS[variant.platform];
  // Instagram only accepts JPEG. An address ending in .jpg is converted as it's served (see app.js).
  const jpeg = variant.platform === 'instagram' || variant.platform === 'instagram_story';
  const base = config.siteUrl;
  const out = [];
  if (variant.media_mode === 'none' || !platform.maxImages) return out;
  if (variant.media_mode === 'uploads') {
    for (const id of variant.media_ids ?? []) {
      const a = await repo.getAsset(id, true);
      if (!a?.data) continue;
      const ext = a.kind === 'video' ? (a.content_type === 'video/quicktime' ? 'mov' : 'mp4') : jpeg ? 'jpg' : (a.content_type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      out.push({ kind: a.kind, contentType: a.content_type, data: a.data, url: base + mediaPath(a.id, null, ext), alt: a.alt_text });
    }
  } else {
    const slides = (await repo.listAssets(variant.post_id)).filter((a) => a.kind === 'design').sort((a, b) => a.slide - b.slide);
    const chosen = variant.media_mode === 'first' ? slides.slice(0, 1) : slides;
    for (const s of chosen) {
      const r = await repo.getRender(s.id, platform.format);
      if (r) out.push({ kind: 'image', contentType: 'image/png', data: r.png, url: base + mediaPath(s.id, platform.format, jpeg ? 'jpg' : 'png'), alt: s.alt_text });
    }
  }
  const videos = out.filter((m) => m.kind === 'video');
  if (videos.length) return videos.slice(0, 1); // one video per post, on every platform
  return out.slice(0, platform.maxImages);
}

const textFor = (variant) => {
  let text = variant.body.trim();
  if (variant.link && variant.platform !== 'instagram' && variant.platform !== 'instagram_story' && !text.includes(variant.link.replace(/^https?:\/\//, ''))) {
    text += `\n\n${variant.link}`;
  }
  return text;
};

/* ---------------------------------------------------------- LinkedIn --- */

function li() {
  const c = config.social.linkedin;
  return {
    org: `urn:li:organization:${c.orgId}`,
    headers: { Authorization: `Bearer ${c.accessToken}`, 'LinkedIn-Version': c.apiVersion, 'X-Restli-Protocol-Version': '2.0.0' },
  };
}

async function liUploadImage(m) {
  const { org, headers } = li();
  const init = await http('https://api.linkedin.com/rest/images?action=initializeUpload', { method: 'POST', headers, json: { initializeUploadRequest: { owner: org } } });
  const { uploadUrl, image } = init.data.value;
  await http(uploadUrl, { method: 'PUT', headers: { Authorization: headers.Authorization, 'Content-Type': m.contentType }, body: m.data });
  return image;
}

async function liUploadVideo(m) {
  const { org, headers } = li();
  const init = await http('https://api.linkedin.com/rest/videos?action=initializeUpload', {
    method: 'POST', headers, json: { initializeUploadRequest: { owner: org, fileSizeBytes: m.data.length, uploadCaptions: false, uploadThumbnail: false } },
  });
  const { video, uploadInstructions, uploadToken } = init.data.value;
  const etags = [];
  for (const part of uploadInstructions) {
    const chunk = m.data.subarray(part.firstByte, part.lastByte + 1);
    const res = await http(part.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: chunk });
    etags.push(res.headers.get('etag'));
  }
  await http('https://api.linkedin.com/rest/videos?action=finalizeUpload', {
    method: 'POST', headers, json: { finalizeUploadRequest: { video, uploadToken: uploadToken || '', uploadedPartIds: etags } },
  });
  return video;
}

async function postLinkedIn(variant, media) {
  const { org, headers } = li();
  const body = { author: org, commentary: textFor(variant), visibility: 'PUBLIC', distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false };
  if (media.length === 1 && media[0].kind === 'video') {
    body.content = { media: { id: await liUploadVideo(media[0]), title: variant.body.slice(0, 80) } };
  } else if (media.length === 1) {
    body.content = { media: { id: await liUploadImage(media[0]), altText: (media[0].alt || '').slice(0, 4000) } };
  } else if (media.length > 1) {
    const images = [];
    for (const m of media) images.push({ id: await liUploadImage(m), altText: (m.alt || '').slice(0, 4000) });
    body.content = { multiImage: { images } };
  }
  const res = await http('https://api.linkedin.com/rest/posts', { method: 'POST', headers, json: body });
  const urn = res.headers.get('x-restli-id') || res.data?.id || '';
  if (variant.first_comment && urn) {
    await http(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}/comments`, {
      method: 'POST', headers, json: { actor: org, object: urn, message: { text: variant.first_comment } },
    }).catch((err) => log.warn('linkedin first comment failed', { err: err.message }));
  }
  return { id: urn, url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : '' };
}

/* ------------------------------------------------------ Facebook (Meta) --- */

const graph = (p) => `https://graph.facebook.com/${config.social.meta.graphVersion}/${p}`;

async function postFacebook(variant, media) {
  const { pageId, pageToken } = config.social.meta;
  const message = textFor(variant);
  let res;
  if (media.length === 1 && media[0].kind === 'video') {
    res = await http(graph(`${pageId}/videos`), { method: 'POST', json: { file_url: media[0].url, description: message, access_token: pageToken } });
  } else if (media.length === 1) {
    res = await http(graph(`${pageId}/photos`), { method: 'POST', json: { url: media[0].url, message, access_token: pageToken } });
  } else if (media.length > 1) {
    const ids = [];
    for (const m of media) {
      const up = await http(graph(`${pageId}/photos`), { method: 'POST', json: { url: m.url, published: false, access_token: pageToken } });
      ids.push({ media_fbid: up.data.id });
    }
    res = await http(graph(`${pageId}/feed`), { method: 'POST', json: { message, attached_media: ids, access_token: pageToken } });
  } else {
    res = await http(graph(`${pageId}/feed`), { method: 'POST', json: { message, ...(variant.link ? { link: variant.link } : {}), access_token: pageToken } });
  }
  const id = res.data.post_id || res.data.id || '';
  if (variant.first_comment && id) {
    await http(graph(`${id}/comments`), { method: 'POST', json: { message: variant.first_comment, access_token: pageToken } })
      .catch((err) => log.warn('facebook first comment failed', { err: err.message }));
  }
  return { id, url: id ? `https://www.facebook.com/${id}` : '' };
}

/* ------------------------------------------------------------ Instagram --- */

async function igWaitReady(containerId) {
  const { pageToken } = config.social.meta;
  for (let i = 0; i < 40; i++) {
    const s = await http(graph(`${containerId}?fields=status_code,status&access_token=${encodeURIComponent(pageToken)}`));
    if (s.data.status_code === 'FINISHED') return;
    if (s.data.status_code === 'ERROR' || s.data.status_code === 'EXPIRED') throw new PublishError(`Instagram couldn't process the media: ${s.data.status || s.data.status_code}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new PublishError('Instagram took too long to process the media. Try "Post now" again in a few minutes.');
}

async function postInstagram(variant, media, { story = false } = {}) {
  const { igUserId, pageToken } = config.social.meta;
  if (!media.length) throw new PublishError('Instagram needs an image or a video. Add a design or choose media for this version.');
  const caption = story ? undefined : textFor(variant);
  let creation;
  if (story) {
    const m = media[0];
    const c = await http(graph(`${igUserId}/media`), { method: 'POST', json: { media_type: 'STORIES', ...(m.kind === 'video' ? { video_url: m.url } : { image_url: m.url }), access_token: pageToken } });
    creation = c.data.id;
  } else if (media.length === 1) {
    const m = media[0];
    const c = await http(graph(`${igUserId}/media`), { method: 'POST', json: m.kind === 'video'
      ? { media_type: 'REELS', video_url: m.url, caption, access_token: pageToken }
      : { image_url: m.url, caption, alt_text: (m.alt || '').slice(0, 1000) || undefined, access_token: pageToken } });
    creation = c.data.id;
  } else {
    const children = [];
    for (const m of media) {
      const c = await http(graph(`${igUserId}/media`), { method: 'POST', json: { image_url: m.url, is_carousel_item: true, alt_text: (m.alt || '').slice(0, 1000) || undefined, access_token: pageToken } });
      children.push(c.data.id);
    }
    const c = await http(graph(`${igUserId}/media`), { method: 'POST', json: { media_type: 'CAROUSEL', children: children.join(','), caption, access_token: pageToken } });
    creation = c.data.id;
  }
  await igWaitReady(creation);
  const pub = await http(graph(`${igUserId}/media_publish`), { method: 'POST', json: { creation_id: creation, access_token: pageToken } });
  const id = pub.data.id;
  let url = '';
  try { url = (await http(graph(`${id}?fields=permalink&access_token=${encodeURIComponent(pageToken)}`))).data.permalink || ''; } catch { /* the post is up either way */ }
  if (!story && variant.first_comment) {
    await http(graph(`${id}/comments`), { method: 'POST', json: { message: variant.first_comment, access_token: pageToken } })
      .catch((err) => log.warn('instagram first comment failed', { err: err.message }));
  }
  return { id, url };
}

/* -------------------------------------------------------------------- X --- */

const pct = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** OAuth 1.0a user-context signature (the keys from the X developer portal never expire). */
function oauthHeader(method, url, params = {}) {
  const c = config.social.x;
  const oauth = {
    oauth_consumer_key: c.apiKey, oauth_nonce: crypto.randomBytes(16).toString('hex'), oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_token: c.accessToken, oauth_version: '1.0',
  };
  const all = { ...params, ...oauth };
  const paramStr = Object.keys(all).sort().map((k) => `${pct(k)}=${pct(all[k])}`).join('&');
  const base = [method.toUpperCase(), pct(url), pct(paramStr)].join('&');
  const key = `${pct(c.apiSecret)}&${pct(c.accessSecret)}`;
  oauth.oauth_signature = crypto.createHmac('sha1', key).update(base).digest('base64');
  return `OAuth ${Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k])}"`).join(', ')}`;
}

async function xUploadImage(m) {
  const url = 'https://api.x.com/2/media/upload';
  const form = new FormData();
  form.append('media', new Blob([m.data], { type: m.contentType }), 'image.png');
  form.append('media_category', 'tweet_image');
  const res = await http(url, { method: 'POST', headers: { Authorization: oauthHeader('POST', url) }, body: form });
  const id = res.data?.data?.id || res.data?.media_id_string || res.data?.id;
  if (!id) throw new PublishError('X accepted the image but returned no media id.');
  return String(id);
}

async function postX(variant, media) {
  const url = 'https://api.x.com/2/tweets';
  const payload = { text: textFor(variant) };
  const images = media.filter((m) => m.kind === 'image');
  if (media.some((m) => m.kind === 'video')) throw new PublishError('Video posts to X go out by hand for now. Download the video from the media library and post it in X.');
  if (images.length) {
    const ids = [];
    for (const m of images) ids.push(await xUploadImage(m));
    payload.media = { media_ids: ids };
  }
  if (payload.text.length > 280) throw new PublishError('The X version is over 280 characters, including the link.');
  const res = await http(url, { method: 'POST', headers: { Authorization: oauthHeader('POST', url) }, json: payload });
  const id = res.data?.data?.id || '';
  return { id, url: id ? `https://x.com/i/web/status/${id}` : '' };
}

/* ------------------------------------------------------------ dispatch --- */

export async function publishVariant(store, variant) {
  const repo = socialRepo(store);
  const status = connectionStatus()[variant.platform];
  if (!status?.connected) return { manual: true };
  const media = await mediaFor(repo, variant);
  switch (variant.platform) {
    case 'linkedin': return postLinkedIn(variant, media);
    case 'facebook': return postFacebook(variant, media);
    case 'instagram': return postInstagram(variant, media);
    case 'instagram_story': return postInstagram(variant, media, { story: true });
    case 'x': return postX(variant, media);
    default: return { manual: true };
  }
}

/** Post one claimed variant and record what happened. */
export async function runVariant(store, variant, actor = 'Scheduler') {
  const repo = socialRepo(store);
  const label = PLATFORMS[variant.platform]?.label ?? variant.platform;
  try {
    const result = await publishVariant(store, variant);
    if (result.manual) {
      await repo.updateVariant(variant.id, { publish_status: 'manual', error: '' });
      await repo.addLog({ post_id: variant.post_id, actor, action: 'Ready to post by hand', detail: label });
      return { manual: true };
    }
    await repo.updateVariant(variant.id, { publish_status: 'posted', posted_at: new Date(), external_id: String(result.id || ''), external_url: result.url || '', error: '' });
    await repo.addLog({ post_id: variant.post_id, actor, action: 'Posted', detail: `${label}${result.url ? `: ${result.url}` : ''}` });
    await settlePost(repo, variant.post_id);
    return { posted: true, url: result.url };
  } catch (err) {
    const message = String(err.message || err).slice(0, 500);
    await repo.updateVariant(variant.id, { publish_status: 'failed', error: message });
    await repo.addLog({ post_id: variant.post_id, actor, action: 'Posting failed', detail: `${label}: ${message}` });
    log.warn('social publish failed', { platform: variant.platform, err: message });
    return { failed: true, error: message };
  }
}

export async function tick(store, now = new Date()) {
  const repo = socialRepo(store);
  let handled = 0;
  for (let i = 0; i < 20; i++) {
    const v = await repo.claimDue(now);
    if (!v) break;
    await runVariant(store, v);
    handled++;
  }
  return handled;
}

let timer = null;
export function startSocialScheduler(getStore) {
  if (timer || !config.social.schedulerEnabled) return;
  const run = async () => {
    try {
      const store = await getStore();
      const n = await tick(store);
      if (n) log.info('social scheduler ran', { handled: n });
    } catch (err) {
      log.error('social scheduler error', { err: err.message });
    }
  };
  timer = setInterval(run, Math.max(15, config.social.tickSeconds) * 1000);
  timer.unref?.();
  setTimeout(run, 5000).unref?.();
  log.info('social scheduler started', { everySeconds: config.social.tickSeconds });
}
export function stopSocialScheduler() { if (timer) clearInterval(timer); timer = null; }

/* ------------------------------------------------------- test connection --- */

export async function testConnection(platform) {
  const s = connectionStatus()[platform];
  if (!s) throw new PublishError('Unknown platform.');
  if (s.manual) return { ok: true, message: 'Posted by hand from a personal account; nothing to connect.' };
  if (!s.connected) return { ok: false, message: `Not connected. Set ${s.needs.join(', ')} with fly secrets set.` };
  try {
    if (platform === 'linkedin') {
      const { headers } = li();
      const r = await http(`https://api.linkedin.com/rest/organizations/${config.social.linkedin.orgId}`, { headers });
      return { ok: true, message: `Connected to ${r.data?.localizedName || 'the company page'}.` };
    }
    if (platform === 'facebook') {
      const r = await http(graph(`${config.social.meta.pageId}?fields=name&access_token=${encodeURIComponent(config.social.meta.pageToken)}`));
      return { ok: true, message: `Connected to ${r.data?.name || 'the page'}.` };
    }
    if (platform === 'instagram' || platform === 'instagram_story') {
      const r = await http(graph(`${config.social.meta.igUserId}?fields=username&access_token=${encodeURIComponent(config.social.meta.pageToken)}`));
      return { ok: true, message: `Connected to @${r.data?.username || 'the account'}.` };
    }
    if (platform === 'x') {
      const url = 'https://api.x.com/2/users/me';
      const r = await http(url, { headers: { Authorization: oauthHeader('GET', url) } });
      return { ok: true, message: `Connected to @${r.data?.data?.username || 'the account'}.` };
    }
  } catch (err) {
    return { ok: false, message: err.message };
  }
  return { ok: false, message: 'Unknown platform.' };
}
