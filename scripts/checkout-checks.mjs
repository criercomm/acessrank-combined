// Checkout Lab only. These checks use browser accessibility semantics, not speech output.
export const paymentError = /issue processing your payment|payment (?:was |has been )?declined|card (?:was |has been )?declined|payment failed/i;

export function testInstructions(text, retry) {
  const t = text.replace(/\s+/g, ' ');
  return /test payment gateway|bogus gateway/i.test(t) &&
    /\b1 to simulate an approved transaction/i.test(t) &&
    (!retry || /\b2 to simulate a declined transaction/i.test(t));
}

export function confirmation(text) {
  if (!/your order is confirmed|order confirmed/i.test(text)) return null;
  return text.match(/(?:confirmation|order)\s*#\s*([A-Z0-9-]+)/i)?.[1] || null;
}

// Match the browser's computed name. textContent includes hidden "sold out" hints on Dawn.
export async function selectedOption(page) {
  const radio = page.getByRole('radio', { checked: true }).and(page.locator(':focus'));
  if (await radio.count()) {
    const value = await radio.inputValue();
    const name = await radio.ariaSnapshot();
    if (!value || !(await radio.isEnabled()) || /sold out|unavailable|out of stock/i.test(name)) return null;
    return { value, name };
  }
  const option = page.locator('select:focus option:checked');
  if (await option.count() && await option.isEnabled()) {
    const value = (await option.innerText()).trim();
    if (value && !/sold out|unavailable|out of stock/i.test(value)) return { value, name: value };
  }
  return null;
}

// Only keep the messages relevant to checkout. Never export the entire DOM or field values.
export async function watchPayment(page) {
  await page.evaluate((pattern) => {
    const decline = new RegExp(pattern, 'i');
    const start = performance.now();
    const events = [];
    let previous = '';
    const record = () => {
      const focus = document.activeElement;
      const target = focus?.closest('[role=alert]') ? 'alert' : focus?.tagName;
      const messages = [...document.querySelectorAll('[role=alert],[role=status],[aria-live]')]
        .map(el => [el.getAttribute('role') || el.getAttribute('aria-live'), el.innerText?.trim()])
        .filter(([, text]) => text && (decline.test(text) || /processing|being processed/i.test(text)))
        .map(([role, text]) => ({ role, text: text.slice(0, 220) }));
      const current = JSON.stringify([target, messages]);
      if (current === previous || events.length >= 100) return;
      previous = current;
      events.push({ ms: Math.round(performance.now() - start), focus: target, messages });
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    document.addEventListener('focusin', record);
    window.checkoutEvidence = () => {
      observer.disconnect();
      document.removeEventListener('focusin', record);
      return events;
    };
    record();
  }, paymentError.source);
}

export async function declineEvidence(page) {
  const alert = page.getByRole('alert').filter({ hasText: paymentError }).first();
  await alert.waitFor({ state: 'visible', timeout: 45000 });
  // Shopify first renders the error and moves focus a little later.
  await alert.evaluate(el => new Promise(resolve => {
    if (el.contains(document.activeElement)) return resolve();
    el.addEventListener('focusin', () => resolve(), { once: true });
    setTimeout(resolve, 3000);
  }));
  return {
    message: (await alert.innerText()).trim().slice(0, 220),
    focusOnAlert: await alert.evaluate(el => el.contains(document.activeElement)),
    timeline: await page.evaluate(() => window.checkoutEvidence?.() || []),
  };
}

export async function shipping(page) {
  const standard = page.getByRole('radio', { name: /^Standard\b/i, checked: true });
  if (!(await standard.count())) return null;
  return page.evaluate(() => {
    const fields = ['email', 'firstName', 'lastName', 'address1', 'city', 'zone', 'postalCode'];
    const values = fields.map(k => document.querySelector('[name="' + k + '"][autocomplete^="shipping"]')?.value || '');
    return values.every(Boolean) ? values : null;
  });
}
