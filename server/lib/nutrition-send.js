import { log } from './logger.js';

/**
 * Sends approved nutrition panels to a Shopify store as the product field custom.nutrition_panel, which the
 * store's product page shows as text, and for a pack the list of products in it (custom.pack_contents).
 * It writes nothing else: no theme, no description, no other field.
 *
 * A store can only be written to when its access is set in the NUTRITION_SHOPIFY setting, a JSON object keyed
 * by the storefront host:
 *   { "freshemeals.com": { "shop": "d27aba-26.myshopify.com", "token": "shpat_..." } }
 * The token needs the write_products scope and nothing more. Without an entry, a batch can only be downloaded.
 */

const API = '2025-01';
const SHOP = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const hostOf = (store) => { try { return new URL(store).hostname.replace(/^www\./, '').toLowerCase(); } catch { return String(store).toLowerCase(); } };

export function storeAccess(store) {
  let map = {};
  try { map = JSON.parse(process.env.NUTRITION_SHOPIFY || '{}'); } catch { log.warn('NUTRITION_SHOPIFY is not valid JSON'); }
  const entry = map[hostOf(store)];
  if (!entry || typeof entry.token !== 'string' || !entry.token || !SHOP.test(String(entry.shop))) return null;
  return { shop: entry.shop, token: entry.token };
}

async function gql(access, query, variables) {
  // Tests point this at a stand-in server; in production it is always the store's own myshopify.com address.
  const origin = process.env.NODE_ENV !== 'production' && process.env.NUTRITION_SHOPIFY_TEST_ORIGIN ? process.env.NUTRITION_SHOPIFY_TEST_ORIGIN : `https://${access.shop}`;
  const res = await fetch(`${origin}/admin/api/${API}/graphql.json`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': access.token },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20000),
  });
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error('The store refused our access. Its token may have been removed or lacks permission to edit products.'), { code: 'store_refused' });
  if (!res.ok) throw Object.assign(new Error(`The store answered with an error (HTTP ${res.status}).`), { code: 'store_error' });
  const body = await res.json();
  if (body.errors?.length) throw Object.assign(new Error(`The store rejected the request: ${String(body.errors[0].message).slice(0, 200)}`), { code: 'store_error' });
  return body.data;
}

/**
 * Send each product's panel. One product failing doesn't stop the others.
 * @returns {Promise<Array<{ handle, ok, error? }>>}
 */
export async function sendToShopify(access, products) {
  const results = [];
  const idOf = async (handle) => {
    const found = await gql(access, 'query($q: String!) { products(first: 2, query: $q) { nodes { id handle } } }', { q: `handle:${handle}` });
    return found.products.nodes.find((n) => n.handle === handle)?.id ?? null;
  };
  const SET = 'mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { metafields { id } userErrors { field message } } }';
  for (const p of products) {
    try {
      const owner = await idOf(p.handle);
      if (!owner) { results.push({ handle: p.handle, ok: false, error: 'No product with this handle was found on the store.' }); continue; }
      let field;
      if (p.pack) {
        // A pack names the products whose panels its page shows (custom.pack_contents, a list of products).
        const ids = [];
        let missing = '';
        for (const it of p.items) { const id = await idOf(it.handle); if (!id) { missing = it.product; break; } ids.push(id); }
        if (missing) { results.push({ handle: p.handle, ok: false, error: `${missing}, one of the products in this pack, was not found on the store.` }); continue; }
        field = { ownerId: owner, namespace: 'custom', key: 'pack_contents', type: 'list.product_reference', value: JSON.stringify(ids) };
      } else field = { ownerId: owner, namespace: 'custom', key: 'nutrition_panel', type: 'json', value: JSON.stringify(p.value) };
      const set = await gql(access, SET, { m: [field] });
      const errs = set.metafieldsSet.userErrors;
      if (errs.length) results.push({ handle: p.handle, ok: false, error: String(errs[0].message).slice(0, 200) });
      else results.push({ handle: p.handle, ok: true });
    } catch (err) {
      results.push({ handle: p.handle, ok: false, error: err.message });
      if (err.code === 'store_refused') break; // every other product would fail the same way
    }
  }
  return results;
}
