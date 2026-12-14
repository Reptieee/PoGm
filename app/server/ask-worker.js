// Holds Qwen for the "Ask Qwen" button, in its own process. Disconnect to stop it, like read-worker.js. It leaves by itself after a while without a question.
import { BEST, FAST, hasGpu, models, startQwen } from './qwen.js';

const IDLE = 5 * 60_000;
let qwen, idle;
const leave = async () => { await (await qwen?.catch(() => null))?.stop(); process.exit(); };
process.on('disconnect', leave);

async function start() {
  const have = models(), gpu = await hasGpu();
  return startQwen(gpu && have.includes(BEST) ? BEST : have.includes(FAST) ? FAST : have[0], { gpu, blind: true });
}
process.on('message', async text => {
  clearTimeout(idle);
  let reply;
  try { reply = { order: await (await (qwen ??= start())).order(text) }; } catch (e) { qwen = null; reply = { error: e.message }; }
  if (!process.connected) return;
  process.send(reply);
  idle = setTimeout(leave, IDLE);
});
