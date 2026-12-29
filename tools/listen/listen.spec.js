// One-off QA on public product pages in fresh browser contexts. No checkout.
import { screenReaderTest as test } from '@guidepup/playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { checkUrl } from './listen.mjs';
import { hearCart, CART_WINDOW_MS } from './cart-speech.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
test('focused screen reader checks', async ({page, screenReader: reader}) => {
  test.setTimeout(19 * 60_000);
  const url = checkUrl(process.env.LISTEN_URL);
  const out = {reader: reader.name, version: reader.version, path: url.pathname};
  const key = /voiceover/i.test(reader.name) ? 'Option+Tab' : 'Tab';
  async function hear(k) {
    const start = (await reader.spokenPhraseLog()).length;
    await reader.press(k, {capture:true, captureOptions:{initialTimeout:5000}});
    await wait(k === 'Enter' ? 5500 : 900);
    return (await reader.spokenPhraseLog()).slice(start).join(' ').slice(0,900);
  }
  async function open() {
    await page.route(/\/checkouts?(?:\/|\?|$)|\/payments?(?:\/|\?|$)/i, route=>route.abort());
    const res = await page.goto(url.href, {waitUntil:'domcontentloaded', timeout:50000});
    out.status = res.status();
    if (!res.ok() || new URL(page.url()).origin !== url.origin) throw Error('Unexpected page or status');
    await wait(4200);
    await reader.navigateToWebContent();
  }
  async function field(label) {
    await page.locator('#audit-url').focus();
    await wait(1600);
    const said = await hear(key);
    const state = await page.locator('#audit-email').evaluate(e=>({
      focused: document.activeElement === e, required:e.required,
      ariaRequired:e.getAttribute('aria-required'), ariaInvalid:e.getAttribute('aria-invalid'),
      missing:e.validity.valueMissing, mismatch:e.validity.typeMismatch, valid:e.validity.valid,
    }));
    out[label]={said,...state};
  }
  async function formCheck() {
    await open();
    await field('untouched');
    // Only use synthetic values on an offline copy. No script or form action.
    await page.goto('about:blank');
    await page.setContent('<html lang="en"><title>Offline form</title><main><form novalidate><label>Store address<input id="audit-url" type="url"></label><label>Your work email<input id="audit-email" type="email" required placeholder="you@yourstore.com"></label></form></main></html>');
    await wait(1300);
    await reader.navigateToWebContent();
    await field('nativeRequired');
    await page.locator('#audit-email').evaluate(e=>{e.required=false; e.setAttribute('aria-required','true');});
    await field('ariaRequiredOnly');
    await page.locator('#audit-email').evaluate(e=>{e.setAttribute('aria-invalid','true');});
    await field('markedInvalid');
    await page.locator('#audit-email').evaluate(e=>{e.removeAttribute('aria-invalid'); e.removeAttribute('aria-required'); e.required=true; e.value='qa@example.org';});
    await field('validNative');
  }
  async function cart() {
    const r = await page.request.get(new URL('/cart.js',url).href,{maxRedirects:0,timeout:12000});
    if (!r.ok()) throw Error('Could not verify cart state: '+r.status());
    const data=await r.json();
    return {count:data.item_count, items:data.items.map(i=>({name:i.product_title,qty:i.quantity,subscription:!!i.selling_plan_allocation}))};
  }
  async function productCheck() {
    await open();
    out.before=await cart();
    if(out.before.count!==0) throw Error('Isolated cart was not empty');
    const buttons=page.getByRole('button',{name:/^add to cart\b/i}).and(page.locator('button:visible:enabled, input[type=submit]:visible:enabled'));
    out.title = (await page.locator('h1:visible').first().innerText({timeout:4000}).catch(()=>'' )).slice(0,120);
    out.buttons=await buttons.count();
    if (!out.buttons) {
      out.labels=await page.locator('main button:visible').evaluateAll(bs=>bs.slice(0,20).map(b=>(b.innerText||b.getAttribute('aria-label')||'').trim().slice(0,50)));
      return;
    }
    const add=buttons.first();
    out.button=await add.evaluate(e=>({text:(e.innerText||e.value).trim().slice(0,70),action:e.form?.getAttribute('action')?.split('?')[0],disabled:e.getAttribute('aria-disabled'),subscription:!!e.form?.querySelector('[name=selling_plan]')?.value}));
    if (out.button.disabled==='true' ||out.button.subscription || (out.button.action && !/\/cart\/add/.test(out.button.action))) return;
    const focused=()=>add.evaluate(e=>e===document.activeElement).catch(()=>false);
    // Use the reader for the entire traversal. Never activate from the browser toolbar.
    const seen=new Set();
    out.dialogsClosed=0;
    for(let i=1;i<=110;i++){
      const start=(await reader.spokenPhraseLog()).length;
      await reader.press(key,{capture:true});
      const said=(await reader.spokenPhraseLog()).slice(start).join(' ').slice(0,450);
      const state=await page.evaluate(()=>{
        const e=document.activeElement;
        window.focusOrder ||= new Map();
        if(!window.focusOrder.has(e))window.focusOrder.set(e,window.focusOrder.size+1);
        return {pos:window.focusOrder.get(e),modal:!!e.closest('[role=dialog],dialog,[aria-modal=true]'),tag:e.tagName,doc:document.hasFocus()};
      });
      out.last={i,said,...state};
      if(await focused() && state.doc){
        out.tabIndex=i;
        out.approach=said;
        out.readerReached=/add to cart/i.test(said);
        break;
      }
      if(state.modal && seen.has(state.pos) && out.dialogsClosed<2){
        await reader.press('Escape');
        out.dialogsClosed++;
        await wait(900);
      }
      seen.add(state.pos);
    }
    if(!out.readerReached || !await focused() || !await page.evaluate(()=>document.hasFocus())) return;
    await page.evaluate(()=>{
      window.cartMessages=[];
      new MutationObserver(ms=>ms.forEach(m=>{
        const el=(m.target.nodeType===1?m.target:m.target.parentElement)?.closest('[role=status],[role=alert],[aria-live=polite],[aria-live=assertive]');
        const s=el?.textContent.trim().replace(/\s+/g,' ').slice(0,170);
        if(s && !window.cartMessages.includes(s))window.cartMessages.push(s);
      })).observe(document.body,{childList:true,subtree:true,characterData:true});
    });
    if(!await focused()) return;
    try {
      out.windowMs=CART_WINDOW_MS;
      out.enter=await hearCart(page, reader, add);
      out.visible=await page.evaluate(()=>({path:location.pathname,heading:[...document.querySelectorAll('h1,h2,[role=dialog]')].filter(e=>e.getClientRects().length).map(e=>e.getAttribute('aria-label')||e.innerText.trim().slice(0,65)).filter(s=>/cart|bag|added/i.test(s)).slice(0,4)})).catch(()=>null);
      out.messages=await page.evaluate(()=>window.cartMessages?.slice(-8)).catch(()=>[]);
      out.focus=await page.evaluate(()=>[document.activeElement.tagName,document.activeElement.getAttribute('aria-label'),document.activeElement.id]).catch(()=>null);
    } finally {
      out.after=await cart();
      if(out.after.count===1 && out.after.items.length===1){
        const removed=await page.request.post(new URL('/cart/change.js',url).href,{data:{line:1,quantity:0},maxRedirects:0,timeout:12000});
        out.removeStatus=removed.status();
        out.final=await cart();
      }
    }
  }
  async function delayedControl() {
    await page.goto('about:blank');
    await page.setContent('<html lang="en"><title>Local test</title><main><button>Add to cart</button><div role="status" aria-live="polite" aria-atomic="true"></div></main></html>');
    await page.evaluate(()=>{
      const status=document.querySelector('[role=status]');
      document.querySelector('button').onclick=()=>{
        status.textContent='Working';
        setTimeout(()=>{status.textContent='Apricots added to your basket';},6500);
      };
    });
    await wait(1400);
    await reader.navigateToWebContent();
    const button=page.getByRole('button',{name:'Add to cart'});
    await button.focus();
    await wait(1800);
    out.control=await hearCart(page,reader,button);
    out.controlPassed=out.control.some(s=>/apricots/i.test(s));
  }
  try {
    if(url.href==='https://accessrank.ai/food') await formCheck();
    else if(url.protocol==='https:' && /^\/products\/[\w-]+$/.test(url.pathname)) {
      await productCheck();
      await delayedControl();
    }
    else throw Error('Expected a public product page or the Food form');
  } finally {
    await mkdir('results',{recursive:true});
    await writeFile('results/check.json',JSON.stringify(out,null,2));
  }
});
