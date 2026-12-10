/**
 * A small, safe Markdown renderer for blog posts.
 *
 * Supports what the blog needs and nothing more: ## and ### headings, paragraphs, bulleted and
 * numbered lists, > quotes, --- rules, **bold**, *italic*, `code` and [links](url). Everything is
 * escaped first, so a post can never carry its own markup or script; links are limited to http(s),
 * mailto and same-site paths. # is promoted to ## because the page title is the only h1.
 */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function safeHref(raw) {
  const href = raw.trim();
  if (/^(https?:\/\/|mailto:)/i.test(href)) return href;
  if (/^\/(?!\/)/.test(href) || href.startsWith('#')) return href;
  return null;
}

/** Inline formatting on one already-escaped line of text. */
function inline(escaped, { siteHost = 'accessrank.ai' } = {}) {
  const codes = [];
  let s = escaped.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, text, url) => {
    const href = safeHref(url.replace(/&amp;/g, '&'));
    if (!href) return text;
    const external = /^https?:\/\//i.test(href) && !href.includes(siteHost);
    return `<a href="${esc(href)}"${external ? ' rel="noopener"' : ''}>${text}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

export function renderMarkdown(md, options = {}) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null; // { type: 'ul'|'ol', items: [] }
  let quote = [];
  const headings = [];

  const flushPara = () => { if (para.length) { out.push(`<p>${inline(esc(para.join(' ')), options)}</p>`); para = []; } };
  const flushList = () => {
    if (list) { out.push(`<${list.type}>${list.items.map((i) => `<li>${inline(esc(i), options)}</li>`).join('')}</${list.type}>`); list = null; }
  };
  const flushQuote = () => { if (quote.length) { out.push(`<blockquote><p>${inline(esc(quote.join(' ')), options)}</p></blockquote>`); quote = []; } };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (const raw of lines) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flushAll(); continue; }
    if ((m = /^(#{1,3})\s+(.+)$/.exec(line))) {
      flushAll();
      const level = Math.max(2, m[1].length);
      const text = m[2].trim();
      const id = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
      headings.push({ level, text, id });
      out.push(`<h${level} id="${esc(id)}">${inline(esc(text), options)}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) { flushAll(); out.push('<hr>'); continue; }
    if ((m = /^>\s?(.*)$/.exec(line))) { flushPara(); flushList(); quote.push(m[1]); continue; }
    if ((m = /^\s*[-*]\s+(.+)$/.exec(line))) {
      flushPara(); flushQuote();
      if (!list || list.type !== 'ul') { flushList(); list = { type: 'ul', items: [] }; }
      list.items.push(m[1]); continue;
    }
    if ((m = /^\s*\d+[.)]\s+(.+)$/.exec(line))) {
      flushPara(); flushQuote();
      if (!list || list.type !== 'ol') { flushList(); list = { type: 'ol', items: [] }; }
      list.items.push(m[1]); continue;
    }
    if (list && /^\s{2,}\S/.test(raw)) { list.items[list.items.length - 1] += ` ${line.trim()}`; continue; }
    flushList(); flushQuote();
    para.push(line.trim());
  }
  flushAll();
  return { html: out.join('\n'), headings };
}

/** Plain text, for descriptions, feeds and word counts. */
export function markdownToText(md) {
  return String(md ?? '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export default { renderMarkdown, markdownToText };
