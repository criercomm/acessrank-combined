/**
 * Claude as a reader of label photos, through the Claude API.
 *
 * Two jobs, both optional: telling which product photos show a nutrition facts panel or an ingredient list,
 * and transcribing one label photo into fields. Neither is a source of truth. A person compares every value
 * with the photo before it is approved, exactly as with the free reader.
 *
 * Off unless ANTHROPIC_API_KEY is set (a Fly secret, never in the repo). NUTRITION_AI=off turns it off again.
 * The key is sent only to api.anthropic.com and is never logged or returned.
 */

const API = 'https://api.anthropic.com/v1/messages';
const defaultFetch = (...args) => fetch(...args);
let doFetch = defaultFetch;
/** Tests answer in Claude's place, so nothing leaves the machine. */
export function _setAiFetchForTests(fn) { doFetch = fn || defaultFetch; authStyle = 'key'; unforced.clear(); }

/** The key as stored, minus the stray spaces or quotes a paste into a terminal can leave around it. */
const apiKey = () => String(process.env.ANTHROPIC_API_KEY || '').trim().replace(/^['"“”‘’]+|['"“”‘’]+$/g, '').trim();
export const aiEnabled = () => !!apiKey() && process.env.NUTRITION_AI !== 'off';
/**
 * How the key is sent. Console keys normally go in x-api-key; if the service refuses that with 401, the same
 * key is tried once as "Authorization: Bearer" and whichever works is kept for the rest of the run.
 */
let authStyle = 'key';
const authHeaders = (style = authStyle) => ({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(style === 'bearer' ? { authorization: `Bearer ${apiKey()}` } : { 'x-api-key': apiKey() }) });
/** What the stored key looks like, without showing it: its kind (the part before the secret), its length, and whether it needed tidying. */
function keyShape() {
  const raw = String(process.env.ANTHROPIC_API_KEY || ''); const k = apiKey();
  return { kind: (k.match(/^sk-ant-[a-z]+\d*/) || [k ? 'not a Claude key (it does not start with sk-ant-)' : 'empty'])[0], length: k.length, tidied: raw !== k, spaces: /\s/.test(k) };
}
const findModel = () => process.env.NUTRITION_AI_FIND_MODEL || 'claude-haiku-5-5';
const readModel = () => process.env.NUTRITION_AI_READ_MODEL || 'claude-sonnet-5-5';
export const aiModels = () => ({ find: findModel(), read: readModel() });

/** What Claude accepts as a photo. Anything else (AVIF, BMP) is converted by the caller first. */
export const AI_IMAGE_TYPES = /^image\/(jpeg|png|webp|gif)$/;
export const AI_IMAGE_MAX_BYTES = 7 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Models that refuse a forced tool ("tool_choice: tool" answers 400 on some). For those the tool is offered
 * with "auto" and the instructions say to answer through it; remembered for the rest of the run.
 */
const unforced = new Set();

/** One question, answered through a tool so the reply is always the fields asked for. */
async function ask({ model, system, content, tool, maxTokens = 1500, timeoutMs = 60000 }) {
  if (!aiEnabled()) throw new Error('Claude is not set up on this server.');
  const make = () => (unforced.has(model)
    ? JSON.stringify({ model, max_tokens: maxTokens + 1500, system: `${system} Always answer by calling the ${tool.name} tool, once, with every field filled in. Do not answer in plain text.`, tools: [tool], tool_choice: { type: 'auto' }, messages: [{ role: 'user', content }] })
    : JSON.stringify({ model, max_tokens: maxTokens, system, tools: [tool], tool_choice: { type: 'tool', name: tool.name }, messages: [{ role: 'user', content }] }));
  let body = make();
  let last = 'no answer';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1500 * attempt * attempt);
    let res;
    try {
      res = await doFetch(API, { method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: authHeaders(), body });
      if (res.status === 401 && authStyle === 'key') {
        const again = await doFetch(API, { method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: authHeaders('bearer'), body });
        if (again.status !== 401) { authStyle = 'bearer'; res = again; }
      }
    } catch (err) { last = /timeout|aborted/i.test(String(err.name + err.message)) ? 'it took too long to answer' : 'it could not be reached'; continue; }
    if (res.status === 429 || res.status >= 500) { last = res.status === 429 ? 'it is busy (rate limit)' : `it answered with an error (${res.status})`; continue; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const type = String(data?.error?.type || '');
      const said = String(data?.error?.message || '').replace(/\s+/g, ' ').slice(0, 160);
      if (res.status === 400 && /tool_choice/i.test(said) && !unforced.has(model)) { unforced.add(model); body = make(); last = 'it would not take a forced tool'; attempt--; continue; }
      const why = res.status === 401 ? 'the API key was refused' : res.status === 404 ? `the model "${model}" was not found` : /credit|billing/i.test(said) ? 'the account is out of credit' : `${type || 'error'} ${res.status}${said ? ` (${said})` : ''}`;
      throw new Error(`Claude could not be used: ${why}.`);
    }
    const use = (data.content || []).find((b) => b.type === 'tool_use' && b.name === tool.name);
    if (!use || typeof use.input !== 'object' || use.input === null) { last = data.stop_reason === 'max_tokens' ? 'its answer was cut short' : 'it answered in an unexpected form'; continue; }
    return use.input;
  }
  throw new Error(`Claude could not be used: ${last}.`);
}

const CHECK_TOOL = { name: 'report_ok', description: 'Report that the check worked.', input_schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } };

const imageBlock = ({ buffer, type }) => ({ type: 'image', source: { type: 'base64', media_type: type, data: buffer.toString('base64') } });

const FIND_TOOL = {
  name: 'report_photos',
  description: 'Report, for every photo, whether it shows a nutrition facts panel and whether it shows an ingredient list.',
  input_schema: {
    type: 'object', required: ['photos'],
    properties: { photos: { type: 'array', items: { type: 'object', required: ['photo', 'nutrition_facts', 'ingredients'], properties: {
      photo: { type: 'integer', description: 'The photo number given before the image.' },
      nutrition_facts: { type: 'boolean', description: 'True if a Nutrition Facts or Supplement Facts panel is printed or shown in the photo, even small or at an angle.' },
      ingredients: { type: 'boolean', description: 'True if a printed ingredient list (usually starting "Ingredients:") is in the photo.' },
    } } } },
  },
};

/**
 * Which of these photos show a label. images: [{ buffer, type }] (small copies are enough).
 * Returns one { facts, ingredients } per image, in order.
 */
export async function classifyPhotos(images) {
  const content = [{ type: 'text', text: `There are ${images.length} product photos from an online store below, each with its number before it. For each one, say whether it shows a nutrition facts panel and whether it shows a printed ingredient list. A photo of the back of a pack usually has both. A photo of the front of a pack, of food, or of people has neither. Marketing text such as "organic" or "gluten free" is not an ingredient list. Answer for every photo.` }];
  images.forEach((img, i) => { content.push({ type: 'text', text: `Photo ${i + 1}:` }); content.push(imageBlock(img)); });
  const out = await ask({ model: findModel(), system: 'You sort product photos for a team that turns food label photos into text. Be accurate; when a label is too small to be sure, answer true so a person looks at it.', content, tool: FIND_TOOL, maxTokens: 60 * images.length + 200 });
  const byNumber = new Map((Array.isArray(out.photos) ? out.photos : []).map((p) => [Number(p.photo), p]));
  return images.map((_, i) => { const p = byNumber.get(i + 1); return { facts: !!p?.nutrition_facts, ingredients: !!p?.ingredients, answered: !!p }; });
}

const readTool = (nutrients) => ({
  name: 'record_label',
  description: 'Record exactly what is printed on the label in the photo.',
  input_schema: {
    type: 'object', required: ['has_nutrition_facts', 'has_ingredients'],
    properties: {
      has_nutrition_facts: { type: 'boolean' },
      has_ingredients: { type: 'boolean' },
      name_on_label: { type: 'string', description: 'The product or flavour name printed on the pack or label in this photo, for example "Sea Salt Seed Crackers". Copy it as printed. Empty if no name is visible.' },
      serving_size: { type: 'string', description: 'As printed, for example "1 oz (28g)". Empty if not printed or not legible.' },
      servings_per_container: { type: 'string', description: 'As printed, for example "About 6". Empty if not printed or not legible.' },
      calories: { type: ['number', 'null'], description: 'Calories per serving. null if not legible.' },
      nutrients: { type: 'array', items: { type: 'object', required: ['nutrient'], properties: {
        nutrient: { type: 'string', enum: nutrients.map((n) => n.key) },
        amount: { type: ['number', 'null'], description: 'The number printed before the unit. null if the label gives only a percentage or the number is not legible.' },
        unit: { type: 'string', enum: ['g', 'mg', 'mcg'] },
        less_than: { type: 'boolean', description: 'True only if the label prints "less than" or "<" before the amount.' },
        daily_value: { type: ['number', 'null'], description: 'The % Daily Value printed for this line. null if none is printed or it is not legible.' },
      } } },
      other_lines: { type: 'array', items: { type: 'string' }, description: 'Every other line of the nutrition facts panel that gives an amount or a percentage for something not in the nutrient list, copied as printed, for example "Omega-3 Fatty Acids 320mg". Empty if there are none.' },
      ingredients: { type: 'string', description: 'The ingredient list word for word, without the leading "Ingredients:". Keep brackets, asterisks and footnotes such as "*Organic". Empty if none.' },
      contains: { type: 'string', description: 'The text after "Contains:" in an allergen statement, for example "Sesame". Empty if the label has no "Contains:" line.' },
      may_contain: { type: 'string', description: 'The text after "May contain" if the label has such a line. Empty if not.' },
      hard_to_read: { type: 'array', items: { type: 'string' }, description: 'Each value or word you could not read with confidence, named plainly (for example "Sodium amount", "third ingredient").' },
    },
  },
});

/**
 * Transcribe one label photo. nutrients: the list of { key, label, unit } the review form knows.
 * Returns { facts, ingredientsFound, servingSize, servingsPerContainer, calories, nutrients[], ingredients, contains, mayContain, hardToRead[] }.
 */
export async function readLabel(image, nutrients) {
  const names = nutrients.map((n) => `${n.key} = ${n.label}`).join('; ');
  const out = await ask({
    model: readModel(),
    system: 'You transcribe food labels from photos for a team that publishes them as text. A person checks every value against the photo afterwards, so accuracy matters more than completeness: copy only what is printed, never work a number out, never fill a gap from what labels usually say, and leave a value empty (null) when you cannot read it with confidence, naming it in hard_to_read.',
    content: [imageBlock(image), { type: 'text', text: `Record the nutrition facts and the ingredient list printed on the label in this photo. If the photo shows more than one label, record the largest. Nutrient names to use: ${names}. Go through the panel line by line to its last line, including vitamins and minerals printed side by side or below potassium, and leave none out. A line whose nutrient is not in that list goes in other_lines as printed.` }],
    tool: readTool(nutrients), maxTokens: 4000,
  });
  const clean = (v, max = 4000) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  // A number may come back as text ("11", "11g", "<1"); take the figure and leave the rest.
  const number = (v, max) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /\d/.test(v) ? Number((v.match(/\d+(?:\.\d+)?/) || [])[0]) : NaN;
    return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 1000) / 1000 : null;
  };
  const plain = (t) => String(t ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const seen = new Set(); const strange = [];
  const rows = (Array.isArray(out.nutrients) ? out.nutrients : []).map((r) => {
    const n = nutrients.find((x) => x.key === r?.nutrient) || nutrients.find((x) => plain(x.key) === plain(r?.nutrient) || plain(x.label) === plain(r?.nutrient));
    if (!n) { const said = clean(r?.nutrient, 50); if (said) strange.push(`${said}${number(r.amount, 100000) === null ? '' : ` ${number(r.amount, 100000)}${clean(r.unit, 4)}`}`); return null; }
    if (seen.has(n.key)) return null;
    seen.add(n.key);
    const row = { key: n.key, amount: number(r.amount, 100000), unit: ['g', 'mg', 'mcg'].includes(r.unit) ? r.unit : n.unit, lessThan: r.less_than === true || (typeof r.amount === 'string' && /^\s*(<|less)/i.test(r.amount)), dailyValue: number(r.daily_value, 2000) };
    return row.amount === null && row.dailyValue === null ? null : row;
  }).filter(Boolean);
  return {
    facts: out.has_nutrition_facts === true, ingredientsFound: out.has_ingredients === true,
    labelName: clean(out.name_on_label, 80),
    servingSize: clean(out.serving_size, 80), servingsPerContainer: clean(out.servings_per_container, 40), calories: number(out.calories, 5000),
    nutrients: rows, ingredients: clean(out.ingredients).replace(/^ingredients\s*[:.]\s*/i, ''), contains: clean(out.contains, 300).replace(/^contains\s*[:.]\s*/i, ''),
    mayContain: clean(out.may_contain, 300).replace(/^may\s+contain\s*[:.]?\s*/i, ''),
    // A nutrient Claude named that the form doesn't know is kept here too, never dropped.
    otherLines: [...new Set([...(Array.isArray(out.other_lines) ? out.other_lines : []).map((t) => clean(t, 80)), ...strange])].filter((t) => /[a-z]{3}/i.test(t)).slice(0, 12),
    hardToRead: (Array.isArray(out.hard_to_read) ? out.hard_to_read : []).map((t) => clean(t, 80)).filter(Boolean).slice(0, 12),
  };
}

/**
 * A small test call to each model, so a person can see why Claude isn't answering (wrong key, unknown model,
 * no credit, rate limit, no route out). Returns what happened and how long it took; never the key.
 */
export async function checkAi() {
  if (!apiKey()) return { enabled: false, off: false, models: [] };
  const models = [];
  for (const [use, model] of [['finding labels', findModel()], ['reading labels', readModel()]]) {
    const started = Date.now(); const out = { use, model, ok: false, status: 0, ms: 0, error: '' };
    try {
      const body = JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word ok.' }] });
      let res = await doFetch(API, { method: 'POST', signal: AbortSignal.timeout(30000), headers: authHeaders(), body });
      if (res.status === 401 && authStyle === 'key') {
        const again = await doFetch(API, { method: 'POST', signal: AbortSignal.timeout(30000), headers: authHeaders('bearer'), body });
        if (again.status !== 401) { authStyle = 'bearer'; res = again; }
      }
      out.status = res.status; out.ok = res.ok;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) out.error = `${String(data?.error?.type || 'error')}: ${String(data?.error?.message || '').slice(0, 240)}`;
      else {
        // The plain reply only proves the key and the model. Labels are read through a tool, so try that too.
        try { await ask({ model, system: 'This is a connection check.', content: [{ type: 'text', text: 'Report ok as true.' }], tool: CHECK_TOOL, maxTokens: 100, timeoutMs: 30000 }); out.tool = unforced.has(model) ? 'auto' : 'forced'; }
        catch (err) { out.ok = false; out.error = `it answers, but not in the form labels are read in. ${String(err.message).slice(0, 240)}`; }
      }
      if (res.ok) out.limits = { requestsLeft: res.headers?.get?.('anthropic-ratelimit-requests-remaining') ?? null, inputTokensLeft: res.headers?.get?.('anthropic-ratelimit-input-tokens-remaining') ?? null };
    } catch (err) { out.error = /timeout|aborted/i.test(String(err.name + err.message)) ? 'no answer within 30 seconds' : `could not connect (${String(err.cause?.code || err.message).slice(0, 80)})`; }
    out.ms = Date.now() - started;
    models.push(out);
  }
  return { enabled: aiEnabled(), off: process.env.NUTRITION_AI === 'off', models, key: keyShape(), sentAs: authStyle === 'bearer' ? 'Authorization: Bearer' : 'x-api-key' };
}
