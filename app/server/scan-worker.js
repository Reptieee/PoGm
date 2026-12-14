// Runs one scan in its own process, so the gallery stays responsive and a file that crashes a decoder cannot take it down.
import { openDb } from './db.js';
import { scan } from './scan.js';

process.on('disconnect', () => process.exit()); // the gallery closed
const [dataDir, folder] = process.argv.slice(2);
try {
  const counts = await scan(openDb(dataDir), folder, counts => process.send({ counts }));
  process.send({ counts, done: true }, () => process.exit());
} catch (e) {
  process.send({ error: e.code === 'ENOENT' ? 'The folder is no longer there' : e.message }, () => process.exit(1));
}
