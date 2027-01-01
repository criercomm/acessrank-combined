/**
 * Image descriptions only: sorts the images a browser found into what a shopper with a screen reader
 * would get from each. Pure functions, so they are tested without a browser.
 */
const FILE_EXT = /\.(jpe?g|png|webp|gif|avif|heic|svg|tiff?)$/i;
const CAMERA = /^(img|dsc|dscn|dscf|pxl|mvimg|photo|image|screenshot|screen shot|untitled)[\s_-]*\(?\d[\d\s_()-]*$/i;
const GENERIC = /^(image|photo|picture|pic|img|product|product image|product photo|logo|banner|icon|thumbnail)$/i;

/** True when the words read like a file name or a number, not a description. */
export function looksLikeFileName(text) {
  const t = String(text).trim();
  if (!t) return false;
  if (FILE_EXT.test(t) || CAMERA.test(t)) return true;
  if (/^[\d\s_.()#-]+$/.test(t)) return true;
  // One unbroken token mixing digits with underscores or hashes: an upload name, not words.
  return !/\s/.test(t) && t.length > 6 && /\d/.test(t) && (/_/.test(t) || /[a-f0-9]{12,}/i.test(t));
}

export function fileName(src) {
  if (!src || /^data:/i.test(src)) return '';
  try {
    const last = new URL(src, 'https://store.invalid/').pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(last).slice(0, 80);
  } catch {
    return '';
  }
}

/** 'missing' | 'filename' | 'generic' | 'empty-link' | 'decorative' | 'described' */
export function classifyImage(image) {
  const text = (image.alt ?? '').trim() || image.label || '';
  if (!text) {
    if (image.inLink && !image.linkName) return 'empty-link';
    return image.alt === null ? 'missing' : 'decorative';
  }
  if (looksLikeFileName(text)) return 'filename';
  if (GENERIC.test(text)) return 'generic';
  return 'described';
}

const PROBLEMS = ['missing', 'empty-link', 'filename', 'generic'];
export const MAX_LISTED = 60;

export function needsDescription(image) {
  return PROBLEMS.includes(classifyImage(image));
}

export function summarizeImages(pages, previews = new Map()) {
  const counts = { total: 0, missing: 0, 'empty-link': 0, filename: 0, generic: 0, decorative: 0, described: 0 };
  const seen = new Set();
  const problems = [];
  for (const page of pages) {
    for (const image of page.images) {
      // The same picture on several pages (a logo, a header) is one thing to fix.
      const key = `${image.src.split('?')[0]}|${image.alt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const kind = classifyImage(image);
      counts.total += 1;
      counts[kind] += 1;
      if (PROBLEMS.includes(kind) && problems.length < MAX_LISTED) {
        problems.push({
          kind,
          file: fileName(image.src),
          alt: (image.alt ?? '').trim().slice(0, 140) || image.label.slice(0, 140),
          page: page.url,
          ...(previews.has(image.src) ? { preview: previews.get(image.src) } : {}),
        });
      }
    }
  }
  const needsWork = PROBLEMS.reduce((n, k) => n + counts[k], 0);
  return { pagesChecked: pages.length, counts, needsWork, problems };
}
