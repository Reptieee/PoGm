import { fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream';
import { colorTest, readPalette } from './color.js';
import { duplicates, exact, keepCopies } from './copies.js';
import { emptyDb, openDb } from './db.js';
import { fillFound } from './found.js';
import { needsPreview, preview, transcode } from './media.js';
import { movedHere, moveHere } from './move.js';
import { organizer, tagName } from './organize.js';
import { fillPlaces } from './places.js';
import { removeCopies, removeFiles } from './remove.js';
import { APP_ROOT, fillColors } from './scan.js';
import { BEST, models } from './qwen.js';
import { drives, volumeOf } from './volume.js';
import { words } from './words.js';

const UI = join(APP_ROOT, 'app/ui'), THEMES = join(APP_ROOT, 'app/themes');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
};
const HEADERS = {
  // Nothing may load from the internet, and no other site may embed the library.
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store', // leave no copies of photos in the browser cache of a borrowed computer
};

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

/** Themes are the CSS files in app/themes. The first line names them: a comment with "name: Nature". */
export const themes = () => readdirSync(THEMES).filter(f => /^[\w-]+\.css$/.test(f)).map(f => ({
  id: f.slice(0, -4),
  name: readFileSync(join(THEMES, f), 'utf8').match(/name:\s*(.+?)\s*\*\//)?.[1] ?? f.slice(0, -4),
}));

/** Starts the gallery for this computer only. Returns { url, close }. The url holds a one-time secret. */
export async function startServer({ dataDir, port = 0, onQuit = () => {} }) {
  const db = openDb(dataDir);
  const organize = organizer(db);
  let test = { hex: '', run: null };
  db.function('has_color', (blob, hex) => {
    if (test.hex !== hex) test = { hex, run: colorTest(hex) };
    return test.run(blob);
  });
  const token = randomBytes(16).toString('hex');
  const settingsFile = join(dataDir, 'settings.json');
  let job = null; // { child, folder, counts, error, running }
  const seenWords = words(db), canRead = models().length > 0;
  let reader = null; // { child, running, stopped, done, total, offline, failed, model, error }
  let asker = null; // { child, gone, busy }
  /** Frees the memory, and the stick: Qwen's files stay open until it has stopped. */
  const stopAsker = async () => { if (!asker) return; if (asker.child.connected) asker.child.disconnect(); await asker.gone; };
  const readMode = () => { const { reader } = readSettings(); return ['best', 'fast'].includes(reader) ? reader : 'auto'; };
  let left = { at: 0, n: 0 };
  let deleting = false, copies = null; // what duplicates() found, until something changes
  const idle = () => { if (job?.running || reader?.running || deleting) throw new HttpError(409, 'PoGm is still busy with your photos. Wait until it is done, or stop it first.'); };
  /** How many pictures Qwen has not seen yet. Counting a large library takes a moment, so not on every request. */
  function unread() {
    if (Date.now() - left.at > (reader?.running || job?.running ? 5000 : 30_000)) left = { at: Date.now(), n: canRead ? seenWords.left(readMode() === 'best' ? BEST : '') : 0 };
    return left.n;
  }

  const readSettings = () => { try { return JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { return {}; } };

  // The library remembers its drive. On another one it is a copy, and the user may not want to hand over their library.
  let here = null;
  try { here = volumeOf(dataDir); } catch {} // a strange drive: then never ask
  const place = here?.key;
  const kind = place?.split(':')[0], home = place && db.prepare('SELECT key FROM home WHERE kind=?').get(kind)?.key;
  const settle = () => { if (place) db.prepare('INSERT OR REPLACE INTO home(kind, key) VALUES(?, ?)').run(kind, place); };
  let copied = !!home && home !== place && !!db.prepare('SELECT 1 FROM folder UNION SELECT 1 FROM tag UNION SELECT 1 FROM album').get();
  if (!copied && home !== place) settle();

  let seen = { at: 0, list: [] };
  async function connected(fresh) {
    if (fresh || Date.now() - seen.at > 5000) seen = { at: Date.now(), list: await drives() };
    return seen.list;
  }
  /** Where a drive is mounted now, or undefined. */
  async function mountOf(volumeId, fresh) {
    const keys = new Set(db.prepare('SELECT key FROM volume_key WHERE volume_id=?').all(volumeId).map(r => r.key));
    const found = (await connected(fresh)).filter(d => keys.has(d.key)).map(d => d.mount);
    // Network shares have no drive letter, and Macs show one disk under two mounts. Prefer the place that worked last.
    const { mount } = db.prepare('SELECT mount FROM volume WHERE id=?').get(volumeId);
    return found.includes(mount) ? mount : found[0] ?? (mount?.startsWith('\\\\') ? mount : undefined);
  }

  // Were the photos copied here too? Then the library can use these from now on.
  let moved = here ? movedHere(db, here, copied ? home : null, id => mountOf(id)).catch(() => []) : [];

  const mediaRow = db.prepare('SELECT * FROM media WHERE id=?');
  async function locate(id) {
    const row = mediaRow.get(id);
    if (!row) throw new HttpError(404, 'Not in the library');
    for (const fresh of [false, true]) {
      const mount = await mountOf(row.volume_id, fresh);
      const file = mount && join(mount, row.path);
      const st = file && await stat(file).catch(() => null);
      if (st) return { row, file, size: st.size };
    }
    throw new HttpError(410, 'The drive with this file is not connected');
  }

  function send(res, status, body, type = 'application/json') {
    res.writeHead(status, { 'Content-Type': type });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  }

  function sendFile(req, res, file, size) {
    const headers = { 'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let start = 0, end = size - 1;
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
      else start = Math.max(0, size - Number(m[2]));
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    } else res.writeHead(200, { ...headers, 'Content-Length': size });
    if (!size) return res.end();
    pipeline(createReadStream(file, { start, end }), res, () => {}); // an error here means the drive or the browser went away
  }

  async function readJson(req, limit = 65536) {
    let text = '';
    for await (const chunk of req) if ((text += chunk).length > limit) throw new HttpError(413, 'Too large');
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {}
    throw new HttpError(400, 'Expected a JSON object');
  }

  /** A request about many files: { ids, ... }. */
  async function readIds(req) {
    const body = await readJson(req, 8e6);
    if (!Array.isArray(body.ids) || !body.ids.every(Number.isInteger)) throw new HttpError(400, 'Expected a list of ids');
    return body;
  }
  const texts = v => v === undefined || (Array.isArray(v) && v.every(x => typeof x === 'string'));

  const routes = {
    'GET /': async (req, res) => {
      const list = themes(), wanted = readSettings().theme;
      const theme = list.find(t => t.id === wanted) ?? list.find(t => t.id === 'rainy') ?? list[0];
      send(res, 200, readFileSync(join(UI, 'index.html'), 'utf8').replaceAll('{{theme}}', theme.id), TYPES['.html']);
    },

    // The whole timeline as columns. The browser can then lay out and scrub any library size without more requests.
    'GET /api/library': async (req, res, url) => {
      const q = url.searchParams, colors = q.getAll('color');
      if (!colors.every(c => /^#[0-9a-f]{6}$/i.test(c))) throw new HttpError(400, 'Expected colours like #1a2b3c');
      const dupes = q.has('copies');
      const { where, values, withCopies } = organize.filter({ copies: dupes, folder: Number(q.get('folder')), album: Number(q.get('album')), tags: q.getAll('tag'), found: q.getAll('found'), colors, name: q.get('name'), shows: q.get('shows'), place: q.get('place') });
      const out = { id: [], taken: [], ratio: [], video: [], duration: [], thumbed: [], shot: [], bytes: 0, ...(dupes && { extra: [], folder: [] }), ...(withCopies && { copyIn: [] }) };
      // Among duplicates, the files of one photo stand together, at the date of the one that is shown. extra: 1 for a file that can go. folder: where the file is.
      const sql = dupes ? `SELECT id, (SELECT taken FROM media s WHERE s.id=coalesce(media.copy_of, media.id)) AS taken, width, height, kind, duration, thumbed, size, shot, ${exact('media')} AS extra, path FROM media
          WHERE ${where} ORDER BY taken DESC, coalesce(copy_of, id) DESC, copy_of IS NOT NULL, id` : `SELECT id, taken, width, height, kind, duration, thumbed, size, shot FROM media
          WHERE ${where} ORDER BY taken DESC, id DESC`;
      // A copy stands right after the photo it copies, at its date. copyIn: the folder of a copy, '' for the rest. Read apart, so the timeline keeps its index.
      const copiesOf = new Map();
      if (withCopies) for (const c of db.prepare(`SELECT id, copy_of, width, height, kind, duration, thumbed, size, shot, path FROM media WHERE ${organize.copiesWhere()} ORDER BY id`).iterate()) {
        copiesOf.get(c.copy_of)?.push(c) ?? copiesOf.set(c.copy_of, [c]);
      }
      const push = (r, copyIn) => {
        if (dupes) { out.extra.push(r.extra); out.folder.push(r.path.split('/').at(-2) ?? ''); }
        if (withCopies) out.copyIn.push(copyIn);
        out.id.push(r.id);
        out.taken.push(r.taken);
        out.ratio.push(r.width && r.height ? Math.round(r.width / r.height * 1000) / 1000 : 1);
        out.video.push(r.kind === 'video' ? 1 : 0);
        out.duration.push(Math.round(r.duration ?? 0));
        out.thumbed.push(r.thumbed);
        out.shot.push(r.shot);
        out.bytes += r.size;
      };
      for (const r of db.prepare(sql).iterate(...values)) {
        push(r, '');
        for (const c of copiesOf.get(r.id) ?? []) push({ ...c, taken: r.taken }, c.path.split('/').at(-2) ?? '/');
      }
      send(res, 200, out);
    },

    'GET /api/status': async (req, res) => {
      const folders = [];
      for (const f of db.prepare(`SELECT f.id, f.prefix, f.hidden, f.volume_id, v.mount FROM folder f JOIN volume v ON v.id=f.volume_id ORDER BY f.id`).all()) {
        const mount = await mountOf(f.volume_id);
        folders.push({ id: f.id, name: basename(f.prefix) || mount || f.mount, path: join(mount ?? f.mount, f.prefix), online: !!mount, hidden: !!f.hidden });
      }
      const scan = job && { folder: job.folder, counts: job.counts, error: job.error, running: job.running, stopped: !!job.stopped };
      const { child, ...progress } = reader ?? {};
      if (!job?.running) copies ??= duplicates(db);
      send(res, 200, { copied, moved: (await moved).length > 0, copies: copies ?? { files: 0, bytes: 0 }, folders, scan, reader: canRead ? { ...progress, left: unread() } : null });
    },

    'POST /api/folder': async (req, res) => {
      const { id, hidden } = await readJson(req);
      if (!Number.isInteger(id) || typeof hidden !== 'boolean') throw new HttpError(400, 'Expected a folder and true or false');
      db.prepare('UPDATE folder SET hidden=? WHERE id=?').run(Number(hidden), id);
      send(res, 200, {});
    },

    'GET /api/media': async (req, res, url) => {
      const id = Number(url.searchParams.get('id'));
      const r = mediaRow.get(id);
      if (!r) throw new HttpError(404, 'Not in the library');
      const mount = await mountOf(r.volume_id);
      const last = db.prepare('SELECT mount FROM volume WHERE id=?').get(r.volume_id).mount, shown = r.copy_of && mediaRow.get(r.copy_of);
      send(res, 200, { id, name: basename(r.path), folder: dirname(join(mount ?? last, r.path)), online: !!mount, kind: r.kind,
        size: r.size, taken: r.taken, width: r.width, height: r.height, duration: r.duration, error: r.error, place: r.place, copyOf: shown ? join(mount ?? last, shown.path) : null, exif: JSON.parse(r.exif ?? '{}'),
        colors: readPalette(r.colors), seen: seenWords.of(id), tags: organize.tagsOf([id]).map(t => t.name), found: organize.foundOf([id]).map(t => t.name) });
    },

    'GET /thumb': async (req, res, url) => {
      const t = db.prepare('SELECT webp FROM thumbs.thumb WHERE media_id=?').get(Number(url.searchParams.get('id')));
      if (!t) throw new HttpError(404, 'No thumbnail');
      send(res, 200, t.webp, 'image/webp');
    },

    'GET /original': async (req, res, url) => {
      const { file, size } = await locate(Number(url.searchParams.get('id')));
      if (needsPreview(file)) send(res, 200, await preview(file), 'image/webp');
      else sendFile(req, res, file, size);
    },

    'GET /converted': async (req, res, url) => {
      const { row, file } = await locate(Number(url.searchParams.get('id')));
      if (row.kind !== 'video') throw new HttpError(400, 'Not a video');
      const child = transcode(file);
      child.on('error', () => { if (res.headersSent) res.destroy(); else send(res, 501, { error: 'ffmpeg not found' }); });
      child.on('spawn', () => { res.writeHead(200, { 'Content-Type': 'video/mp4' }); child.stdout.pipe(res); });
      res.on('close', () => child.kill());
    },

    // dry: says what would go, so the page can ask first.
    'POST /api/delete': async (req, res) => {
      const { ids, dry, only = false } = await readIds(req);
      if (typeof dry !== 'boolean' || typeof only !== 'boolean') throw new HttpError(400, 'Expected dry and only to be true or false');
      idle();
      deleting = !dry;
      try { send(res, 200, await removeFiles(db, ids, id => mountOf(id, true), { dry, only })); } finally { if (!dry) { deleting = false; copies = null; left.at = 0; } }
    },
    // Only exact copies, and only after comparing each with the file that stays. all: true means every copy, else ids.
    'POST /api/copies/delete': async (req, res) => {
      const { ids, all } = await readJson(req, 8e6);
      if (all !== true && !(Array.isArray(ids) && ids.every(Number.isInteger))) throw new HttpError(400, 'Expected a list of ids');
      idle();
      deleting = true;
      try { send(res, 200, await removeCopies(db, all === true ? null : ids, id => mountOf(id, true))); } finally { deleting = false; copies = null; }
    },

    'GET /api/organize': async (req, res) => send(res, 200, organize.list()),
    'POST /api/tags/of': async (req, res) => { const { ids } = await readIds(req); send(res, 200, { tags: organize.tagsOf(ids), found: organize.foundOf(ids) }); },
    'POST /api/found/remove': async (req, res) => {
      const { ids, name } = await readIds(req);
      if (typeof name !== 'string') throw new HttpError(400, 'Expected a tag name');
      organize.notFound(ids, name);
      send(res, 200, {});
    },
    'POST /api/tags': async (req, res) => {
      const { ids, add, remove } = await readIds(req);
      if (!texts(add) || !texts(remove)) throw new HttpError(400, 'Expected tag names');
      organize.tag(ids, add, remove);
      send(res, 200, {});
    },
    'POST /api/tag': async (req, res) => {
      const { name, to } = await readJson(req), clean = to === undefined ? '' : tagName(to);
      if (typeof name !== 'string' || (to !== undefined && !clean)) throw new HttpError(400, 'A tag needs a name');
      organize.changeTag(name, clean);
      send(res, 200, { name: clean });
    },
    'POST /api/album': async (req, res) => {
      const { id, name, parent } = await readJson(req), clean = typeof name === 'string' ? name.trim().slice(0, 100) : '';
      if (!clean) throw new HttpError(400, 'A collection needs a name');
      const saved = organize.saveAlbum({ id, name: clean, parent });
      if (saved == null) throw new HttpError(400, 'That collection cannot go there');
      send(res, 200, { id: saved });
    },
    'POST /api/album/delete': async (req, res) => { organize.deleteAlbum(Number((await readJson(req)).id)); send(res, 200, {}); },
    'POST /api/album/merge': async (req, res) => {
      const { ids, to } = await readIds(req);
      if (!Number.isInteger(to) || !organize.mergeAlbums(ids, to)) throw new HttpError(400, 'These collections cannot go there');
      send(res, 200, {});
    },
    'POST /api/album/items': async (req, res) => {
      const { id, ids, remove } = await readIds(req);
      organize.albumItems(Number(id), ids, remove === true);
      send(res, 200, {});
    },

    'GET /api/themes': async (req, res) => send(res, 200, themes()),
    'GET /api/settings': async (req, res) => send(res, 200, readSettings()),
    'POST /api/settings': async (req, res) => {
      const body = JSON.stringify(await readJson(req), null, 2);
      writeFileSync(settingsFile + '.tmp', body); // a pulled stick must not leave half a file
      renameSync(settingsFile + '.tmp', settingsFile);
      send(res, 200, {});
    },

    // Browsers do not reveal folder paths, so the page shows its own folder picker.
    'GET /api/browse': async (req, res, url) => {
      const path = url.searchParams.get('path');
      if (!path) {
        const list = (await connected(true)).map(d => ({ name: d.mount, path: d.mount }));
        return send(res, 200, { path: '', parent: null, folders: [{ name: 'Home', path: homedir() }, ...list] });
      }
      let entries;
      try { entries = await readdir(path, { withFileTypes: true }); } catch { throw new HttpError(400, 'This folder cannot be opened'); }
      const folders = entries.filter(e => e.isDirectory() && !/^[.$]/.test(e.name) && e.name !== 'System Volume Information')
        .map(e => ({ name: e.name, path: join(path, e.name) })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      const parent = dirname(path);
      send(res, 200, { path, parent: parent === path ? '' : parent, folders });
    },

    'POST /api/scan': async (req, res) => {
      const { folder } = await readJson(req);
      if (job?.running) throw new HttpError(409, 'A scan is already running');
      if (deleting) idle();
      if (typeof folder !== 'string' || !(await stat(folder).catch(() => null))?.isDirectory()) throw new HttpError(400, 'This folder cannot be opened');
      const child = fork(join(import.meta.dirname, 'scan-worker.js'), [dataDir, folder]);
      const mine = job = { child, folder, counts: null, error: null, running: true };
      child.on('message', m => { mine.counts = m.counts ?? mine.counts; mine.error = m.error ?? null; mine.finished = m.done; });
      child.on('exit', () => {
        mine.running = false;
        left.at = 0;
        copies = null;
        if (!mine.finished && !mine.stopped) mine.error ??= 'The scan stopped unexpectedly. Scan again to continue.';
      });
      send(res, 200, {});
    },
    'POST /api/scan/stop': async (req, res) => {
      if (job?.running) { job.stopped = true; job.child.kill(); } // safe at any moment: the next scan continues
      send(res, 200, {});
    },
    // Only says what Qwen understood. The page asks the user, and then uses the same requests as its buttons.
    'POST /api/ask': async (req, res) => {
      const { text } = await readJson(req);
      if (typeof text !== 'string' || !text.trim() || text.length > 300) throw new HttpError(400, 'Ask in one or two short sentences');
      if (!canRead) throw new HttpError(501, 'Qwen is not on this stick');
      if (reader?.running) throw new HttpError(409, 'Qwen is still reading your photos. Stop that first, or ask again later.');
      if (asker?.busy) throw new HttpError(409, 'Qwen is still thinking about your last question.');
      if (!asker) {
        const child = fork(join(import.meta.dirname, 'ask-worker.js')), mine = asker = { child };
        mine.gone = new Promise(r => child.once('exit', () => { if (asker === mine) asker = null; r(); }));
      }
      const mine = asker;
      mine.busy = true;
      mine.child.send(text);
      const reply = await Promise.race([new Promise(r => mine.child.once('message', r)), mine.gone.then(() => ({ error: 'Qwen stopped. Ask again to start it.' }))]);
      mine.busy = false;
      if (reply.error) throw new HttpError(500, reply.error);
      send(res, 200, reply.order);
    },
    'POST /api/read': async (req, res) => {
      if (!canRead) throw new HttpError(501, 'Qwen is not on this stick');
      if (reader?.running) throw new HttpError(409, 'PoGm is already reading photos');
      if (deleting) idle();
      await stopAsker(); // both at once may not fit in memory
      const mounts = {};
      for (const { id } of db.prepare('SELECT id FROM volume').all()) mounts[id] = await mountOf(id, true);
      const child = fork(join(import.meta.dirname, 'read-worker.js'), [dataDir, readMode(), JSON.stringify(mounts)]);
      const mine = reader = { child, running: true, done: 0, total: 0 };
      child.on('message', m => Object.assign(mine, m));
      child.on('exit', () => {
        mine.running = false;
        left.at = 0;
        if (!mine.finished && !mine.stopped) mine.error ??= 'Reading stopped unexpectedly. Start it again to continue.';
      });
      send(res, 200, {});
    },
    'POST /api/read/stop': async (req, res) => {
      if (reader?.running) { reader.stopped = true; reader.child.disconnect(); }
      send(res, 200, {});
    },
    'POST /api/keep': async (req, res) => { settle(); copied = false; send(res, 200, {}); },
    'POST /api/copies/keep': async (req, res) => {
      const { ids } = await readIds(req);
      idle();
      keepCopies(db, ids);
      copies = null;
      send(res, 200, {});
    },
    'POST /api/moved': async (req, res) => {
      idle();
      for (const id of await moved) moveHere(db, id, here);
      settle();
      copied = false; moved = []; copies = null; left.at = 0;
      send(res, 200, {});
    },
    'POST /api/reset': async (req, res) => {
      idle();
      emptyDb(db);
      rmSync(settingsFile, { force: true });
      settle();
      copied = false; moved = []; copies = null; job = reader = null; left.at = 0;
      send(res, 200, {});
    },
    'POST /api/quit': async (req, res) => { res.on('finish', onQuit); send(res, 200, {}); },
  };

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    try {
      const { port } = server.address(), hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      // A fixed host list stops other sites from reaching this server through a DNS trick.
      if (!hosts.includes(req.headers.host)) throw new HttpError(403, 'Wrong host');
      const url = new URL(req.url, `http://${req.headers.host}`), cookie = `gallery${port}=${token}`;
      if (url.pathname === '/' && url.searchParams.get('t') === token) {
        res.writeHead(302, { 'Set-Cookie': `${cookie}; HttpOnly; SameSite=Strict; Path=/`, Location: '/' });
        return res.end();
      }
      if (!req.headers.cookie?.split('; ').includes(cookie)) throw new HttpError(403, 'Open the gallery from its start file');
      // Cookies are shared between local ports, so a page on another port could otherwise send commands here.
      if (req.method !== 'GET' && !hosts.some(h => req.headers.origin === `http://${h}`)) throw new HttpError(403, 'Wrong origin');

      const route = routes[`${req.method} ${url.pathname}`];
      if (route) return await route(req, res, url);
      const asset = /^\/(ui|themes)\/([\w-]+\.(js|css|woff2|svg))$/.exec(url.pathname); // plain names only, so no path can climb out
      if (req.method === 'GET' && asset) {
        const file = join(asset[1] === 'ui' ? UI : THEMES, asset[2]);
        const st = await stat(file).catch(() => null);
        if (st) return sendFile(req, res, file, st.size);
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e.errcode === 5) e = new HttpError(503, 'The scan is saving. Try again in a moment.'); // SQLite: busy
      if (!(e instanceof HttpError)) console.error(e);
      if (res.headersSent) res.destroy();
      else send(res, e.status ?? 500, { error: e.status ? e.message : 'Something went wrong. See the gallery window for details.' });
    }
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  fillPlaces(db).catch(() => {});
  fillFound(db).catch(() => {});
  fillColors(db).catch(() => {}); // closing the gallery stops it, the next start continues
  return {
    url: `http://127.0.0.1:${server.address().port}/?t=${token}`,
    async close() {
      job?.child.kill();
      if (reader?.running) { // it must close Qwen first, or the stick cannot be ejected
        const gone = new Promise(r => reader.child.once('exit', r));
        if (reader.child.connected) reader.child.disconnect();
        await gone;
      }
      await stopAsker();
      server.closeAllConnections();
      await new Promise(r => server.close(r));
      db.close();
    },
  };
}

if (import.meta.main) {
  const app = await startServer({
    dataDir: join(APP_ROOT, 'data'),
    port: Number(process.env.PORT) || 0,
    onQuit: async () => { await app.close(); process.exit(); },
  });
  console.log(`PoGm is running.\n\n  ${app.url}\n\nClose this window before you unplug the stick.`);
  if (!process.argv.includes('--no-open')) {
    const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', app.url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [app.url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
}
