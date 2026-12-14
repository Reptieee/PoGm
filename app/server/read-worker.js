// Lets Qwen look at every new picture, in its own process. Each answer is saved at once, so it can stop at any moment.
// To stop it, disconnect. Do not kill it: that would leave Qwen running and the stick locked.
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { openDb } from './db.js';
import { pictures } from './media.js';
import { BEST, FAST, hasGpu, models, startQwen } from './qwen.js';
import { words } from './words.js';

const [dataDir, mode, mounts] = process.argv.slice(2), mountOf = JSON.parse(mounts);
const SLOW = 15_000; // ms for one picture. Above this, automatic mode switches to the smaller model.
let qwen;
const leave = async () => { await qwen?.stop(); process.exit(); };
process.on('disconnect', leave);

const state = { done: 0, failed: 0, offline: 0, total: 0, model: null };
const tell = more => process.connected && process.send({ ...state, ...more });

try {
  const seen = words(openDb(dataDir)), have = models(), gpu = await hasGpu();
  const start = async model => { state.model = model; tell(); qwen = await startQwen(model, { gpu }); };
  const roomy = gpu && totalmem() > 7e9;
  const list = seen.pending(mode === 'best' ? BEST : '');
  state.total = list.length;
  await start(have.find(m => m === (mode === 'fast' || (mode !== 'best' && !roomy) ? FAST : BEST)) ?? have[0]);

  let took = [];
  for (const item of list) {
    const mount = mountOf[item.volume_id];
    let shots;
    try {
      if (!mount) throw null;
      shots = await pictures(join(mount, item.path), item.kind, item.duration, gpu ? 1024 : 768);
    } catch { state.offline++; tell(); continue; } // the drive is away or the file is busy: try again next time
    const began = Date.now();
    let answer;
    try { answer = await qwen.look(shots); } catch (e) {
      if (await Promise.race([qwen.ended.then(() => true), new Promise(r => setTimeout(r, 500, false))])) throw new Error('Qwen stopped unexpectedly. This computer may be out of memory.');
      answer = { error: e.message };
      state.failed++;
    }
    seen.save(item, state.model, answer);
    state.done++;
    tell();
    if (item.kind === 'image') took.push(Date.now() - began);
    if (mode === 'auto' && state.model === BEST && took.length === 3 && Math.min(...took) > SLOW && have.includes(FAST)) { await qwen.stop(); await start(FAST); }
  }
  if (process.connected) process.send({ ...state, finished: true }, leave); else await leave();
} catch (e) {
  if (process.connected) process.send({ ...state, error: e.message }, leave); else await leave();
}
