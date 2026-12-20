import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';
import { socialRepo } from './social-repo.js';
import { renderMarkdown, markdownToText } from './markdown.js';
import { PortalError } from './portal.js';
import { BUCKETS } from './social.js';

/**
 * The blog at accessrank.ai/blog: written in the portal, stored in the database, served by the app
 * inside the same page shell the build gives every other page (dist/blog/index.html), so the nav,
 * footer, styles and policies are identical.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHELL = path.join(__dirname, '..', '..', 'dist', 'blog', 'index.html');

export const AUTHORS = {
  jp: { name: 'JP Lincoln', role: 'Co-Founder & CEO, Accessrank' },
  carlos: { name: 'Carlos Marruffo', role: 'Co-Founder & CTO, Accessrank' },
  team: { name: 'Accessrank team', role: 'Accessrank' },
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const iso = (v) => (v ? new Date(v).toISOString() : null);
const longDate = (v) => new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' }).format(new Date(v));

export function slugify(s) {
  return String(s ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function blogOut(row, { withBody = true } = {}) {
  const words = markdownToText(row.body_md).split(' ').filter(Boolean).length;
  return {
    id: row.id, slug: row.slug, title: row.title, description: row.description, author: row.author, authorName: AUTHORS[row.author]?.name ?? 'Accessrank team',
    bucket: row.bucket, relatedUrl: row.related_url, status: row.status, publishedAt: iso(row.published_at), updatedAt: iso(row.updated_at),
    updatedBy: row.updated_by_name, words, minutes: Math.max(1, Math.round(words / 220)), url: `/blog/${row.slug}`,
    ...(withBody ? { body: row.body_md } : {}),
  };
}

export async function listBlog(store) { return (await socialRepo(store).listBlog()).map((r) => blogOut(r, { withBody: false })); }

async function blogOrThrow(repo, id) {
  const row = /^[0-9a-f-]{36}$/i.test(String(id)) ? await repo.getBlog(id) : null;
  if (!row) throw new PortalError('That article no longer exists.', { code: 'not_found', status: 404 });
  return row;
}

export async function getBlog(store, id) { return blogOut(await blogOrThrow(socialRepo(store), id)); }

function clean(input = {}, current = null) {
  const out = {};
  if (input.title !== undefined) out.title = String(input.title).slice(0, 200).trim();
  if (input.description !== undefined) out.description = String(input.description).replace(/\s+/g, ' ').slice(0, 300).trim();
  if (input.body !== undefined) out.body_md = String(input.body).replace(/\r\n?/g, '\n').slice(0, 60_000);
  if (input.author !== undefined) out.author = AUTHORS[input.author] ? input.author : 'jp';
  if (input.bucket !== undefined) out.bucket = BUCKETS[input.bucket] ? input.bucket : 'lawsuit';
  if (input.relatedUrl !== undefined) {
    const u = String(input.relatedUrl).trim();
    if (u && !/^(\/(?!\/)|https?:\/\/)/.test(u)) throw new PortalError('The related link should be a page on the site (starting with /) or a full https:// address.', { code: 'bad_link', field: 'relatedUrl' });
    out.related_url = u.slice(0, 300);
  }
  if (input.slug !== undefined) {
    const slug = slugify(input.slug);
    if (!slug) throw new PortalError('Give the article an address (letters, numbers and dashes).', { code: 'bad_slug', field: 'slug' });
    if (current?.status === 'published' && slug !== current.slug) {
      throw new PortalError('This article is live, so its address can\u2019t change. Unpublish it first.', { code: 'slug_locked', field: 'slug' });
    }
    out.slug = slug;
  }
  return out;
}

const dupe = (err) => err?.code === '23505';

export async function createBlog(store, session, input = {}) {
  const repo = socialRepo(store);
  const fields = clean({ author: 'jp', bucket: 'lawsuit', ...input });
  if (!fields.title) throw new PortalError('Give the article a title.', { code: 'title_required', field: 'title' });
  fields.slug = fields.slug || slugify(fields.title);
  try {
    const row = await repo.insertBlog({ ...fields, status: 'draft', updated_by_name: String(session?.name || session?.email || '') });
    return blogOut(row);
  } catch (err) {
    if (dupe(err)) throw new PortalError('Another article already uses that address. Change the address.', { code: 'slug_taken', field: 'slug' });
    throw err;
  }
}

/** For the 2027 plan import: create a draft unless one with that address exists. */
export function blogDraftCreator(store, session) {
  return async (d) => {
    const repo = socialRepo(store);
    if (await repo.getBlogBySlug(d.slug)) return false;
    await createBlog(store, session, { title: d.title, slug: d.slug, description: d.description, body: d.body, author: d.author, relatedUrl: d.related, bucket: 'lawsuit' });
    return true;
  };
}

export async function updateBlog(store, session, id, input = {}) {
  const repo = socialRepo(store);
  const current = await blogOrThrow(repo, id);
  const fields = clean(input, current);
  if (fields.title === '') throw new PortalError('Give the article a title.', { code: 'title_required', field: 'title' });
  try {
    return blogOut(await repo.updateBlog(id, { ...fields, updated_by_name: String(session?.name || session?.email || '') }));
  } catch (err) {
    if (dupe(err)) throw new PortalError('Another article already uses that address. Change the address.', { code: 'slug_taken', field: 'slug' });
    throw err;
  }
}

export async function setBlogPublished(store, session, id, published) {
  const repo = socialRepo(store);
  const row = await blogOrThrow(repo, id);
  if (published) {
    const missing = [];
    if (!row.title) missing.push('a title');
    if (!row.description) missing.push('a description');
    if (markdownToText(row.body_md).split(' ').length < 120) missing.push('at least 120 words');
    if (missing.length) throw new PortalError(`Before publishing, add ${missing.join(', ')}.`, { code: 'not_ready', status: 409 });
  }
  return blogOut(await repo.updateBlog(id, {
    status: published ? 'published' : 'draft',
    published_at: published ? (row.published_at ?? new Date()) : row.published_at,
    updated_by_name: String(session?.name || session?.email || ''),
  }));
}

export async function deleteBlog(store, id) {
  const repo = socialRepo(store);
  const row = await blogOrThrow(repo, id);
  if (row.status === 'published') throw new PortalError('Unpublish the article before deleting it.', { code: 'published', status: 409 });
  await repo.deleteBlog(id);
}

export function previewHtml(body) { return renderMarkdown(body, { siteHost: new URL(config.siteUrl).host }).html; }

/* ------------------------------------------------------------- public --- */

let shell = null;
let shellMtime = 0;
function readShell() {
  const stat = fs.statSync(SHELL, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!shell || stat.mtimeMs !== shellMtime) { shell = fs.readFileSync(SHELL, 'utf8'); shellMtime = stat.mtimeMs; }
  return shell;
}

/** Fill the built /blog shell with one page's title, description, address, schema and body. */
function page({ title, description, url, schema, body, type = 'website' }) {
  const base = readShell();
  if (!base) return null;
  const site = config.siteUrl;
  const canonical = `${site}${url}`;
  const jsonLd = schema.map((b) => `<script type="application/ld+json">${JSON.stringify(b).replace(/</g, '\\u003c')}</script>`).join('\n  ');
  return base
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)}</title>`)
    .replace(/(<meta name="description" content=")[^"]*(")/, `$1${esc(description)}$2`)
    .replace(/(<link rel="canonical" href=")[^"]*(")/, `$1${esc(canonical)}$2`)
    .replace(/(<meta property="og:type" content=")[^"]*(")/, `$1${type}$2`)
    .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${esc(title)}$2`)
    .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${esc(description)}$2`)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${esc(canonical)}$2`)
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${esc(title)}$2`)
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${esc(description)}$2`)
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>\s*/g, '')
    .replace('</head>', `  ${jsonLd}\n</head>`)
    .replace(/<!--BLOG-->[\s\S]*?<!--\/BLOG-->/, body)
    .replace(/(<body class="site" data-page=")[^"]*(")/, `$1${esc(url)}$2`);
}

const org = () => ({ '@type': 'Organization', '@id': `${config.siteUrl}/#organization`, name: 'Accessrank', url: `${config.siteUrl}/` });

const sectionNav = `<nav class="doc-section-nav" aria-label="Page sections">
        <a class="eyebrow-pill eyebrow-link" href="/about">Why we exist</a>
        <a class="eyebrow-pill eyebrow-link" href="/guide/ada-website-compliance">ADA guide</a>
        <a class="eyebrow-pill eyebrow-link" href="/methodology">How we score</a>
        <a class="eyebrow-pill eyebrow-link" href="/wcag">WCAG 2.2</a>
        <a class="eyebrow-pill eyebrow-link" href="/human-testing">Human testing</a>
        <a class="eyebrow-pill eyebrow-link" href="/resources">Resources</a>
        <a class="eyebrow-pill eyebrow-link" href="/blog">Blog</a>
      </nav>`;

export async function blogIndexPage(store) {
  const posts = (await socialRepo(store).listBlog()).filter((p) => p.status === 'published');
  const list = posts.length
    ? `<ul class="blog-list">${posts.map((p) => `
        <li class="blog-item">
          <h2 class="blog-item-title"><a href="/blog/${esc(p.slug)}">${esc(p.title)}</a></h2>
          <p class="blog-item-meta">${esc(AUTHORS[p.author]?.name ?? 'Accessrank team')} · <time datetime="${iso(p.published_at)}">${esc(longDate(p.published_at))}</time></p>
          <p class="blog-item-desc">${esc(p.description)}</p>
        </li>`).join('')}
      </ul>`
    : '<p class="blog-empty">The first articles are on their way. Meanwhile, our <a href="/resources">guides</a> cover the essentials.</p>';
  const body = `<section class="doc-main">
  <article class="doc">
    <header class="doc-head">
      ${sectionNav.replace('<a class="eyebrow-pill eyebrow-link" href="/blog">Blog</a>', '<span class="eyebrow-pill" aria-current="page">Blog</span>')}
      <h1>The Accessrank blog</h1>
      <p class="updated">Website accessibility lawsuits, overlays and getting found by Google and AI, in plain English</p>
    </header>
    ${list}
    <p class="blog-feed"><a href="/blog/feed.xml">Subscribe by RSS</a></p>
  </article>
</section>`;
  const schema = [{
    '@context': 'https://schema.org', '@type': 'Blog', name: 'The Accessrank blog', url: `${config.siteUrl}/blog`, publisher: org(),
    blogPost: posts.slice(0, 20).map((p) => ({ '@type': 'BlogPosting', headline: p.title, url: `${config.siteUrl}/blog/${p.slug}`, datePublished: iso(p.published_at) })),
  }];
  return page({ title: 'Blog | Accessrank', description: 'Plain-English articles on website accessibility lawsuits, accessibility widgets, and getting your store found by Google and AI shopping assistants.', url: '/blog', schema, body });
}

export async function blogPostPage(store, slug, { preview = false } = {}) {
  const row = await socialRepo(store).getBlogBySlug(slugify(slug));
  if (!row || (row.status !== 'published' && !preview)) return null;
  const author = AUTHORS[row.author] ?? AUTHORS.team;
  const { html } = renderMarkdown(row.body_md, { siteHost: new URL(config.siteUrl).host });
  const published = row.published_at ?? row.updated_at;
  const related = row.related_url ? `<p class="blog-related">Related guide: <a href="${esc(row.related_url)}">${esc(row.related_url.replace(/^\//, 'accessrank.ai/'))}</a></p>` : '';
  const body = `<section class="doc-main">
  <article class="doc blog-post">
    <a class="back-link" href="/blog">
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M8.5 3 L4 7 L8.5 11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      All articles
    </a>
    <header class="doc-head">
      ${sectionNav}
      <h1>${esc(row.title)}</h1>
      <p class="updated">By ${esc(author.name)}, ${esc(author.role)} · <time datetime="${iso(published)}">${esc(longDate(published))}</time>${row.status !== 'published' ? ' · <strong>Draft preview</strong>' : ''}</p>
    </header>
    <div class="blog-body">
${html}
    </div>
    ${related}
    <aside class="blog-cta" aria-label="Free accessibility check">
      <p><strong>See what a scan sees on your store.</strong> Our free check tests your store against the WCAG 2.2 checks demand letters cite, and scores how readable it is for Google and AI assistants. It takes under a minute.</p>
      <p><a class="btn btn-primary" href="/home#audit">Run the free check</a></p>
    </aside>
  </article>
</section>`;
  const url = `/blog/${row.slug}`;
  const schema = [{
    '@context': 'https://schema.org', '@type': 'BlogPosting', headline: row.title, description: row.description, url: `${config.siteUrl}${url}`,
    mainEntityOfPage: `${config.siteUrl}${url}`, inLanguage: 'en-US', image: `${config.siteUrl}/assets/img/og-image.png`,
    datePublished: iso(published), dateModified: iso(row.updated_at),
    author: { '@type': 'Person', name: author.name, jobTitle: author.role.split(',')[0], worksFor: org() }, publisher: org(),
  }, {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${config.siteUrl}/` },
      { '@type': 'ListItem', position: 2, name: 'Blog', item: `${config.siteUrl}/blog` },
      { '@type': 'ListItem', position: 3, name: row.title, item: `${config.siteUrl}${url}` },
    ],
  }];
  let out = page({ title: `${row.title} | Accessrank`, description: row.description, url, schema, body, type: 'article' });
  if (out && row.status !== 'published') out = out.replace('</head>', '<meta name="robots" content="noindex, nofollow">\n</head>');
  return out;
}

export async function blogFeed(store) {
  const posts = (await socialRepo(store).listBlog()).filter((p) => p.status === 'published').slice(0, 30);
  const site = config.siteUrl;
  const items = posts.map((p) => `  <item>
    <title>${esc(p.title)}</title>
    <link>${site}/blog/${esc(p.slug)}</link>
    <guid isPermaLink="true">${site}/blog/${esc(p.slug)}</guid>
    <pubDate>${new Date(p.published_at).toUTCString()}</pubDate>
    <description>${esc(p.description)}</description>
  </item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>The Accessrank blog</title>
  <link>${site}/blog</link>
  <atom:link href="${site}/blog/feed.xml" rel="self" type="application/rss+xml"/>
  <description>Website accessibility lawsuits, overlays and getting found by Google and AI.</description>
  <language>en-us</language>
${items}
</channel>
</rss>
`;
}

export async function blogSitemap(store) {
  const posts = (await socialRepo(store).listBlog()).filter((p) => p.status === 'published');
  const site = config.siteUrl;
  const urls = [`  <url><loc>${site}/blog</loc><changefreq>weekly</changefreq><priority>0.6</priority></url>`,
    ...posts.map((p) => `  <url><loc>${site}/blog/${esc(p.slug)}</loc><lastmod>${new Date(p.updated_at).toISOString().slice(0, 10)}</lastmod><changefreq>monthly</changefreq><priority>0.6</priority></url>`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}
