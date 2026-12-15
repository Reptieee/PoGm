import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const ROOT = join(import.meta.dirname, '../..');
const PROGRAM = join(ROOT, 'runtime', `${process.platform}-${process.arch}`, 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
export const BEST = 'qwen3.5-2b', FAST = 'qwen3.5-0.8b';
const file = (model, name) => join(ROOT, 'models', model, name);

/** The models on this stick that can run on this kind of computer. */
export const models = () => existsSync(PROGRAM) ? [BEST, FAST].filter(m => existsSync(file(m, 'model.gguf')) && existsSync(file(m, 'mmproj.gguf'))) : [];

/** True if there is a graphics card, or chip, that can do the work. */
export async function hasGpu() {
  const { stdout, stderr } = await promisify(execFile)(PROGRAM, ['--list-devices'], { windowsHide: true, timeout: 30_000 }).catch(() => ({ stdout: '', stderr: '' }));
  return /^\s+\w+\d+: /m.test(stdout + '\n' + stderr);
}

const text = maxLength => ({ type: 'string', maxLength });
const ANSWER = {
  type: 'object', required: ['description', 'people', 'things', 'text'],
  properties: {
    description: text(350), people: { type: 'array', maxItems: 5, items: text(130) },
    things: { type: 'array', minItems: 1, maxItems: 14, items: text(30) }, text: text(400),
  },
};
const QUESTION = `for a photo search. Answer in English as JSON.
"description": one or two sentences: who or what is there, what happens, and the place. Say if it is a video game, comic, drawing, meme or screenshot. Name the kind and colour of each animal and vehicle.
"people": for each visible person or human-like character: hair colour, face, clothes with colours, what they hold. An empty list if there is nobody.
"things": up to 14 different things you see, one or two words each. Never repeat one.
"text": words written inside the picture, copied exactly. Leave it empty if nothing is written.`;

const ACTIONS = ['jump', 'select', 'delete', 'tag', 'collect', 'search', 'unknown'], KINDS = ['all', 'photos', 'videos', 'screenshots'];
const ORDER = {
  type: 'object', required: ['action', 'kind', 'month', 'year', 'place', 'showing', 'name'],
  properties: { action: { enum: ACTIONS }, kind: { enum: KINDS }, month: { type: 'integer', minimum: 0, maximum: 12 }, year: { type: 'integer', minimum: 0, maximum: 2100 }, place: text(60), showing: text(80), name: text(60) },
};
const RULES = `You turn a request to a photo gallery into JSON. You never do anything yourself.
"action": jump = scroll or go to a date. select = mark photos. delete = delete, remove or erase photos. tag = put a hashtag, tag, label or mark on photos. collect = put or move photos into a collection, album or folder. search = show, find or open photos. unknown = anything else, such as a question, a greeting, or changing a setting.
"kind": screenshots, videos or photos if the request says so. "all" for pictures, images, everything.
"month": 1 to 12, or 0 if no month is named. "year": four digits, or 0 if no year is named. Never guess one.
"place": the country, state or city, else "".
"showing": what must be visible in the photos, such as "dog" or "red car", else "". Fill it in for tag and collect too: it says which photos get the tag. Never a date, a place, or the words photo, image and screenshot.
"name": the hashtag or the collection, only for tag and collect, else "".`;
const order = (action, kind, month, year, place = '', showing = '', name = '') => JSON.stringify({ action, kind, month, year, place, showing, name });
const EXAMPLES = [
  ['take me to march 2021', order('jump', 'all', 3, 2021)], ['select every picture from june', order('select', 'all', 6, 0)],
  ['get rid of all screenshots from august 2020', order('delete', 'screenshots', 8, 2020)], ['show me cats in Japan', order('search', 'all', 0, 0, 'Japan', 'cat')],
  ['put the videos of may 2019 into Holiday', order('collect', 'videos', 5, 2019, '', '', 'Holiday')], ['tag photos with a boat as sailing', order('tag', 'photos', 0, 0, '', 'boat', 'sailing')],
  ['delete the pictures of horses', order('delete', 'all', 0, 0, '', 'horse')], ['put all images of flowers in an album named Garden', order('collect', 'all', 0, 0, '', 'flower', 'Garden')],
  ['select all from 2018', order('select', 'all', 0, 2018)], ['open the screenshots from november 2017', order('search', 'screenshots', 11, 2017)],
  ['mark all images with a person playing piano with a new tag called concert', order('tag', 'all', 0, 0, '', 'person playing piano', 'concert')], ['add #farm to every picture that has a horse in it', order('tag', 'all', 0, 0, '', 'horse', 'farm')],
  ['make a new tag called reading and put it on all images of newspapers', order('tag', 'all', 0, 0, '', 'newspaper', 'reading')], ['tag every picture from 2016 as old', order('tag', 'all', 0, 2016, '', '', 'old')],
  ['what is the weather', order('unknown', 'all', 0, 0)],
].flatMap(([ask, answer]) => [{ role: 'user', content: ask }, { role: 'assistant', content: answer }]);

const MONTHS = Array.from({ length: 12 }, (_, m) => ['en', 'ar', 'bg', 'cs', 'da', 'de', 'el', 'es', 'et', 'fi', 'fr', 'he', 'hr', 'hu', 'id', 'it', 'lt', 'lv', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv', 'tr', 'uk', 'vi'].flatMap(language => [{ month: 'long' }, { month: 'long', day: 'numeric' }, { month: 'short' }].map(form => // some languages spell a month differently in a date
  new Intl.DateTimeFormat(language, { ...form, timeZone: 'UTC' }).formatToParts(Date.UTC(2020, m)).find(p => p.type === 'month').value.toLowerCase().replace('.', ''))).filter(n => n.length > 2));
const PLAIN = new Set(`a an the and or of in on at to into from for with as by about like it its them they their there that this these those which who where when what is are was were be been has have had do does
  i me my mine we our you your please can could would should will want need let lets just only also now all any every each everything everyone anything some specific certain following whole entire other
  photo photos photograph photographs picture pictures pic pics image images video videos clip clips movie movies screenshot screenshots screen shot shots file files thing things one ones item items gallery library
  tag tags tagged tagging hashtag hashtags label labels mark marks put add adds give gives set create make new called call named name names album albums collection collections folder folders move collect group
  select selected selection choose pick highlighted ticked checked delete remove erase trash get rid show shows showing shown find search open display see view look contain contains containing include includes including
  taken made month year last qwen hey hi`.split(/\s+/));
/** Small models sometimes forget what must be in the photos, and "tag my cat" becomes "tag everything". These are the words that nothing else in the order explains. */
function forgotten(order, text) {
  if (order.showing || ['jump', 'unknown'].includes(order.action)) return order.showing;
  const split = t => t.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [], words = split(text), place = split(order.place);
  if (place.length && !place.some(p => words.includes(p))) return ''; // "the States" became "United States"
  for (const n of split(order.name).reverse()) { const at = words.lastIndexOf(n); if (at >= 0) words.splice(at, 1); } // once: "tag cats as cats"
  return words.filter(w => w.length > 1 && !PLAIN.has(w) && !place.includes(w) && !MONTHS.some(names => names.includes(w))).join(' ').slice(0, 80);
}
/** Keeps a month and a year only if the user wrote them, because small models invent dates, and works out "last month", which Qwen cannot know. */
export function onlyWritten(order, request, now = new Date()) {
  if (order.action === 'tag') order = { ...order, name: /#([\p{L}\p{M}\p{N}_-]+)/u.exec(request)?.[1] ?? (order.name || /\b(?:as|called|named) ([\p{L}\p{M}\p{N}_-]+)\W*$/iu.exec(request)?.[1] || '') };
  order = { ...order, showing: forgotten(order, request), selected: /\b(selected|selection|highlighted|ticked)\b/i.test(request) };
  const text = request.toLowerCase(), words = text.match(/[\p{L}\p{M}]+/gu) ?? [], numbers = (text.match(/\d+/g) ?? []).map(Number);
  const [, which, unit] = /\b(this|last) (month|year)\b/.exec(text) ?? [];
  if (unit) {
    const day = new Date(now.getFullYear() - (unit === 'year' && which === 'last'), unit === 'year' ? 0 : now.getMonth() - (which === 'last'));
    return { ...order, year: day.getFullYear(), month: unit === 'year' ? 0 : day.getMonth() + 1 };
  }
  const named = MONTHS.findIndex(names => words.some(w => names.some(n => w === n || (n.length > 4 && w.startsWith(n.slice(0, -1))))));
  const kind = order.kind === 'all' && /screen ?shot/.test(text) ? 'screenshots' : order.kind;
  return { ...order, kind, year: numbers.find(n => n >= 1900 && n <= 2100) ?? 0, month: named >= 0 ? named + 1 : numbers.includes(order.month) ? order.month : 0 };
}

/** Starts Qwen on this computer only, behind a random key. Nothing is sent to the internet. blind: it only has to read text, which starts quicker. */
export async function startQwen(model, { gpu, blind = false }) {
  const port = await new Promise((ok, fail) => { const s = createServer().once('error', fail).listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const key = randomBytes(16).toString('hex'), base = `http://127.0.0.1:${port}`;
  const args = ['-m', file(model, 'model.gguf'), ...(blind ? [] : ['--mmproj', file(model, 'mmproj.gguf')]), '--host', '127.0.0.1', '--port', String(port), '-c', '8192', '-np', '1', '--no-webui', '--offline'];
  if (!gpu) args.push('--device', 'none', ...(blind ? [] : ['--no-mmproj-offload']));
  const child = spawn(PROGRAM, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LLAMA_API_KEY: key } });
  process.once('exit', () => child.kill()); // also when PoGm is closed while Qwen still starts
  let log = '';
  child.stderr.on('data', d => { log = (log + d).slice(-4000); });
  const ended = new Promise(r => { child.once('exit', r); child.once('error', r); });
  const stop = () => { child.kill(); return ended; };
  try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch {} // other programs go first

  for (const start = Date.now(); ; await new Promise(r => setTimeout(r, 250))) {
    if (child.exitCode != null || !child.pid) throw new Error(/memory|alloc/i.test(log) ? 'Not enough free memory to read photos. Close some programs and try again.' : 'Qwen could not start on this computer.');
    if ((await fetch(base + '/health').catch(() => null))?.ok) break;
    if (Date.now() - start > 300_000) { stop(); throw new Error('Qwen took too long to start.'); } // a slow stick needs a while for 2 GB
  }
  async function chat(messages, name, schema, more) {
    const r = await fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(600_000),
      body: JSON.stringify({ temperature: 0, chat_template_kwargs: { enable_thinking: false }, response_format: { type: 'json_schema', json_schema: { name, schema } }, messages, ...more }),
    });
    if (!r.ok) throw new Error(`Qwen refused this (${r.status})`);
    return JSON.parse((await r.json()).choices[0].message.content);
  }
  return {
    stop, ended,
    /** What the user wants, as { action, kind, month, year, place, showing, name, selected }. The page shows it, and the user decides. */
    order: async request => onlyWritten(await chat([{ role: 'system', content: RULES }, ...EXAMPLES, { role: 'user', content: request }], 'order', ORDER, { max_tokens: 200 }), request),
    /** pictures: JPEG buffers of one photo, or a few moments of one video. */
    look: pictures => chat([{ role: 'user', content: [...pictures.map(p => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + p.toString('base64') } })),
      { type: 'text', text: (pictures.length > 1 ? 'These are moments from one video. Describe the video ' : 'Describe this picture ') + QUESTION }] }], 'picture', ANSWER, { max_tokens: 800, repeat_penalty: 1.1, repeat_last_n: 96 }),
  };
}
