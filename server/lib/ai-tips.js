/**
 * Suggestions about what Google and AI shopping assistants can use, shown under the AI assistants section of the
 * free check. They NEVER change a score: a store that passes every check still scores 100 with suggestions listed.
 *
 *   productData  a product page we opened has no product data (schema.org Product), or it leaves out the price or
 *                whether the item is in stock
 *   llmsTxt      the store has no /llms.txt, an optional plain-text guide to the site's main pages for AI tools
 */

/** Is this address a single product's page? */
export const isProductPage = (url) => { try { return /\/products?\/[^/]+/i.test(new URL(url).pathname); } catch { return false; } };

/**
 * @param {{ url: string, seoRaw?: { productData?: { present: boolean, price: boolean, stock: boolean } } }[]} pages
 * @param {{ status: number, html?: boolean } | null} llms  what /llms.txt answered; null when it couldn't be asked
 */
export function aiTips(pages, llms = null) {
  const tips = [];
  const products = pages.filter((p) => isProductPage(p.url) && p.seoRaw?.productData).map((p) => ({ url: p.url, ...p.seoRaw.productData }));
  if (products.length) {
    const none = products.find((p) => !p.present);
    const part = products.find((p) => p.present && (!p.price || !p.stock));
    if (none) {
      tips.push({ id: 'productData', title: 'Add product data to your product pages', detail: 'We found no structured product data on a product page we opened. It states the name, price and stock in a form Google and AI assistants can read without guessing.', url: none.url });
    } else if (part) {
      const missing = [!part.price && 'the price', !part.stock && 'whether it’s in stock'].filter(Boolean).join(' or ');
      tips.push({ id: 'productData', title: 'Fill in your product data', detail: `A product page we opened has structured product data, but it doesn’t say ${missing}. Google and AI assistants use it to show and compare products.`, url: part.url });
    }
  }
  // Only a plain "not there" counts. A block, an error or a timeout tells us nothing.
  if (llms && (llms.status === 404 || llms.status === 410 || (llms.status === 200 && llms.html))) {
    tips.push({ id: 'llmsTxt', title: 'Consider an llms.txt file', detail: 'This short text file lists your main pages for AI tools. It’s optional, and not every AI tool reads it.' });
  }
  return tips;
}

export default { aiTips, isProductPage };
