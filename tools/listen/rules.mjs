/**
 * What counts as a problem in the words a screen reader said. No browser here, so it can be tested on its own.
 * A finding is something for a person to listen to and confirm. It is not a pass or fail.
 */
const ROLE = /\b(end of|clickable|visited|link|button|image|graphic|edit text|edit|text ?box|text field|search|check ?box|radio button|combo ?box|pop-?up|menu|collapsed|expanded|not checked|checked|not pressed|pressed|blank|main|navigation|banner|content ?info(rmation)?|complementary|region|landmark|list|with \d+ items?|out of|in|bullet|heading|level \d|group|dialog|web content|has auto ?complete|required|invalid entry|same page|submenu|toggle|unavailable|dimmed|selected|current page|\d+ of \d+|you are currently on an?)\b/gi;

/** The words left once the reader's own terms (link, button, list…) are taken out. */
export const nameIn = (phrase) => String(phrase || '').replace(ROLE, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const FILE = /\b[\w%-]+\.(?:png|jpe?g|webp|svg|gif|avif)\b/i;
const ADDRESS = /https?:|www\.|\/(?:products|collections|pages|cdn|files)\//i;

/**
 * @param {object} heard
 * @param {{stop:number, said:string, element:string, name:string, href?:string}[]} heard.tabs
 * @param {string[]} heard.headings
 * @param {{product:string, said:string[], pageSaid:string[], movedTo?:string|null}|null} heard.cart
 */
export function findings({ tabs = [], headings = [], cart = null }) {
  const out = [];
  const add = (id, title, items) => { if (items.length) out.push({ id, title, count: items.length, items }); };
  const show = (t) => `Stop ${t.stop}: "${t.said || '(nothing)'}" on ${t.element}`;

  add('L1', 'The reader said nothing when the shopper landed here', tabs.filter((t) => !t.said).map(show));
  add('L2', 'The reader gave no name, so the shopper can’t tell what this is',
    tabs.filter((t) => t.said && (/\bunlabell?ed\b/i.test(t.said) || !nameIn(t.said))
      // A name made only of a word like "Search" or "Menu" is a real name.
      && !(t.name && t.said.toLowerCase().includes(t.name.toLowerCase()))).map(show));
  add('L3', 'The reader read out a file name or web address',
    tabs.filter((t) => FILE.test(t.said) || ADDRESS.test(t.said)).map(show));

  const by = new Map();
  for (const t of tabs) {
    if (!t.href || !nameIn(t.said)) continue;
    const key = nameIn(t.said).toLowerCase();
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(t);
  }
  add('L4', 'Links that sound the same but go to different pages',
    [...by.values()].filter((g) => new Set(g.map((t) => t.href)).size > 1)
      .map((g) => `"${g[0].said}" at stops ${g.map((t) => t.stop).join(', ')}`));

  if (!headings.length) add('L5', 'No headings were heard, so the shopper can’t skip through the page', ['Page']);
  // Distinguish silence from speech that only describes the button or a busy state.
  // A cart opening or a spoken prompt alone does not prove an item was added.
  // VoiceOver's "web dialog with 12 items" describes controls, not the cart quantity.
  const update = /\b(added|removed|subtotal|cart total|cart is empty|out of stock|sold out|failed|error|items? in (your |the )?(cart|bag|basket))\b/i;
  if (cart?.said.length && !update.test(cart.said.join(' '))) {
    add('L8', 'Add to cart: check whether the shopper heard a clear update',
      [`${cart.product}: heard "${cart.said.join(' / ')}". Verify the result by ear.`]);
  }
  if (cart && !cart.said.length) {
    const did = [cart.pageSaid.length && `posted "${cart.pageSaid.join(' / ')}"`, cart.movedTo && `moved the shopper to "${cart.movedTo}"`].filter(Boolean);
    if (did.length) add('L7', 'Add to cart: the page did something, but it wasn’t heard in time. Listen by hand', [`${cart.product}: the page ${did.join(' and ')}.`]);
    else add('L6', 'Nothing was heard after Add to cart', [`${cart.product}: the page posted no message and didn’t move the shopper.`]);
  }
  return out;
}
