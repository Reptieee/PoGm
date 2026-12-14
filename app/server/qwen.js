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

/** Starts Qwen on this computer only, behind a random key. Nothing is sent to the internet. */
export async function startQwen(model, { gpu }) {
  const port = await new Promise((ok, fail) => { const s = createServer().once('error', fail).listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const key = randomBytes(16).toString('hex'), base = `http://127.0.0.1:${port}`;
  const args = ['-m', file(model, 'model.gguf'), '--mmproj', file(model, 'mmproj.gguf'), '--host', '127.0.0.1', '--port', String(port), '-c', '8192', '-np', '1', '--no-webui', '--offline'];
  if (!gpu) args.push('--device', 'none', '--no-mmproj-offload');
  const child = spawn(PROGRAM, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LLAMA_API_KEY: key } });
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
  return {
    stop, ended,
    /** pictures: JPEG buffers of one photo, or a few moments of one video. */
    async look(pictures) {
      const r = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(600_000),
        body: JSON.stringify({
          temperature: 0, max_tokens: 800, repeat_penalty: 1.1, repeat_last_n: 96, chat_template_kwargs: { enable_thinking: false },
          response_format: { type: 'json_schema', json_schema: { name: 'picture', schema: ANSWER } },
          messages: [{ role: 'user', content: [...pictures.map(p => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + p.toString('base64') } })),
            { type: 'text', text: (pictures.length > 1 ? 'These are moments from one video. Describe the video ' : 'Describe this picture ') + QUESTION }] }],
        }),
      });
      if (!r.ok) throw new Error(`Qwen refused this picture (${r.status})`);
      return JSON.parse((await r.json()).choices[0].message.content);
    },
  };
}
