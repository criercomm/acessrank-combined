import { MAX_LISTED, needsDescription } from './alt-check.js';

// Reuse only raster images already downloaded by the guarded scan. Never fetch a URL
// supplied by a store from the visitor's browser or through a separate image proxy.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;

export function watchImages(page) {
  const requests = new Map();
  page.on('requestfinished', (request) => {
    if (request.resourceType() !== 'image' || requests.size >= 500) return;
    let first = request;
    while (first.redirectedFrom()) first = first.redirectedFrom();
    requests.set(first.url(), request);
  });
  return requests;
}

// Run in a blank page isolated from store scripts. No original bytes or metadata
// are passed through to the results, even when the source file is very small.
async function resize(src) {
  const image = new Image();
  image.src = src;
  await image.decode();
  const scale = Math.min(1, 200 / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/webp', 0.76);
}

export async function addPreviews(context, requests, images, previews, deadline) {
  let canvasPage;
  const end = Math.min(deadline, Date.now() + 1800);
  const tried = new Set();
  try {
    for (const image of images) {
      if (previews.size >= MAX_LISTED || tried.size >= MAX_LISTED || Date.now() >= end) break;
      if (!image.pixels || image.pixels > MAX_PIXELS || previews.has(image.src) || tried.has(image.src)) continue;
      const request = requests.get(image.src.split('#')[0]);
      if (!request || !needsDescription(image)) continue;
      tried.add(image.src);
      try {
        const response = await request.response();
        if (!response?.ok()) continue;
        const headers = response.headers();
        const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
        if (!/^image\/(png|jpeg|webp|gif|avif)$/.test(type) || headers['content-encoding']) continue;
        if ((await request.sizes()).responseBodySize > MAX_BYTES) continue;
        const bytes = await response.body();
        if (!bytes.length || bytes.length > MAX_BYTES) continue;
        canvasPage ??= await context.newPage();
        const preview = await canvasPage.evaluate(resize, `data:${type};base64,${bytes.toString('base64')}`);
        if (preview.startsWith('data:image/webp;base64,') && preview.length <= 24576) {
          previews.set(image.src, preview);
        }
      } catch { /* A missing or undecodable preview must never hide a finding. */ }
    }
  } finally {
    await canvasPage?.close().catch(() => {});
  }
}
