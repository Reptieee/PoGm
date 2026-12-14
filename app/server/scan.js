import { readdir, stat } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { palette } from './color.js';
import { hideCopies } from './copies.js';
import { openDb, transaction } from './db.js';
import { readGoogle } from './google.js';
import { fallbackTaken, isScreenshot, kindOf, readMedia, ToolMissing } from './media.js';
import { placeOf } from './places.js';
import { folderPrefix, relPath, volumeId, volumeOf } from './volume.js';

export const APP_ROOT = resolve(import.meta.dirname, '../..');
const OWN = new Set(['app', 'data', 'models', 'node_modules', 'runtime'].map(d => join(APP_ROOT, d)));
const BATCH_FILES = 200;
const BATCH_MS = 2000; // a killed scan loses at most this much work

/** Yields files, and calls onJson(dir, names) for a folder with JSON files. Skips links (loops), system folders, and hidden files such as macOS "._photo.jpg" stubs. */
async function* walk(dir, onUnreadable, onJson) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (e) { return onUnreadable(dir, e); }
  const jsons = entries.filter(e => e.isFile() && /^[^.].*\.json$/i.test(e.name)).map(e => e.name);
  if (jsons.length) onJson(dir, jsons);
  for (const e of entries) {
    if (/^[.$]/.test(e.name) || e.name === 'System Volume Information') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) { if (!OWN.has(full)) yield* walk(full, onUnreadable, onJson); }
    else if (e.isFile()) yield full;
  }
}

/** FAT drives store local time, so times shift by whole quarter hours between computers. They also round to 2 s. */
export function sameTime(a, b) {
  const diff = Math.abs(a - b), quarter = 900_000, rest = diff % quarter;
  return diff <= 26 * 3600_000 && Math.min(rest, quarter - rest) <= 2000;
}

/**
 * Indexes a folder. Safe to stop at any time: the next scan continues where this one ended.
 * Original files are only read. Returns counts, and calls onProgress(counts) after each batch.
 */
export async function scan(db, folder, onProgress = () => {}) {
  const volume = volumeOf(folder);
  if (!(await stat(volume.real)).isDirectory()) throw new Error(`Not a folder: ${folder}`);
  const prefix = folderPrefix(volume.mount, volume.real).normalize('NFC');
  const vol = transaction(db, () => {
    const id = volumeId(db, volume);
    db.prepare('UPDATE volume SET mount=? WHERE id=?').run(volume.mount, id);
    const within = (outer, inner) => `substr(${inner}, 1, length(${outer})) = ${outer}`;
    if (!db.prepare(`SELECT 1 FROM folder WHERE volume_id=?1 AND ${within('prefix', '?2')}`).get(id, prefix)) {
      db.prepare(`DELETE FROM folder WHERE volume_id=?1 AND ${within('?2', 'prefix')}`).run(id, prefix); // the new folder covers these
      db.prepare('INSERT INTO folder(volume_id, prefix) VALUES(?, ?)').run(id, prefix);
    }
    return id;
  });

  // shortcut: whole index of the drive in RAM, about 200 bytes a file, stream it past a few million files.
  const gone = new Map(); // indexed files not met yet in this scan
  for (const r of db.prepare('SELECT id, path, size, mtime, thumbed, missing, error FROM media WHERE volume_id=?').iterate(vol)) {
    const key = r.path.normalize('NFC'); // macOS may spell é as two characters
    if (key.startsWith(prefix)) gone.set(key, r);
  }

  const counts = { found: 0, indexed: 0, moved: 0, unchanged: 0, failed: 0, retryLater: 0, missing: 0, albums: 0, copies: 0, unreadable: [] };
  const upsert = db.prepare(`INSERT INTO media(id, volume_id, path, kind, size, mtime, taken, width, height, duration, exif, colors, error, thumbed, google, copy_of, shot, place)
    VALUES(:id, :vol, :path, :kind, :size, :mtime, :taken, :width, :height, :duration, :exif, :colors, :error, :thumbed, :google, :copy_of, :shot, :place)
    ON CONFLICT DO UPDATE SET volume_id=excluded.volume_id, path=excluded.path, size=excluded.size, mtime=excluded.mtime, taken=excluded.taken, width=excluded.width,
      height=excluded.height, duration=excluded.duration, exif=excluded.exif, colors=excluded.colors, error=excluded.error, thumbed=excluded.thumbed, google=excluded.google, copy_of=excluded.copy_of, shot=excluded.shot, place=excluded.place, missing=0
    RETURNING id`);
  const putThumb = db.prepare('INSERT OR REPLACE INTO thumbs.thumb VALUES(?, ?)');
  const dropThumb = db.prepare('DELETE FROM thumbs.thumb WHERE media_id=?');
  const setMissing = db.prepare('UPDATE media SET missing=? WHERE id=?');

  let batch = [], found = [], flushed = Date.now();
  function flush() {
    transaction(db, () => {
      for (const { thumb, ...row } of batch) {
        const { id } = upsert.get(row);
        if (thumb) putThumb.run(id, thumb); else dropThumb.run(id);
      }
      for (const id of found) setMissing.run(0, id);
    });
    batch = []; found = []; flushed = Date.now();
    onProgress(counts);
  }

  const sameSize = db.prepare('SELECT id, volume_id, path, mtime, missing, taken, google, copy_of, place FROM media WHERE size=?');
  const claimed = new Set();
  /** Finds the entry of a file that was moved or renamed, so its tags and collections follow it. */
  async function movedFrom(file, st, mtime) {
    const alike = sameSize.all(st.size).filter(r => Math.abs(r.mtime - mtime) <= 2000);
    alike.sort((a, b) => (basename(b.path) === basename(file)) - (basename(a.path) === basename(file)));
    for (const r of alike) {
      // If the old file still exists, the new one is a copy. Files on other drives count only if a scan found them missing.
      const left = r.volume_id === vol ? await stat(join(volume.mount, r.path)).then(() => false, e => e.code === 'ENOENT') : r.missing;
      if (left && !claimed.has(r.id)) { claimed.add(r.id); return r; }
    }
  }

  async function handle(file, kind) {
    const path = relPath(volume.mount, file), key = path.normalize('NFC');
    const old = gone.get(key);
    gone.delete(key); // listed by the folder, so it exists even if reading fails below
    counts.found++;

    let st;
    try { st = await stat(file); } catch { counts.retryLater++; return; }
    const mtime = Math.round(st.mtimeMs);
    if (old && old.size === st.size && sameTime(old.mtime, mtime) && (old.thumbed || old.error)) {
      counts.unchanged++;
      if (old.missing) found.push(old.id);
      return;
    }

    const moved = old ? null : await movedFrom(file, st, mtime);
    if (moved) { gone.delete(moved.path.normalize('NFC')); counts.moved++; }
    const row = { id: (old ?? moved)?.id ?? null, vol, path, kind, size: st.size, mtime, taken: fallbackTaken(st.mtimeMs),
      width: null, height: null, duration: null, exif: null, colors: null, error: null, thumbed: 0,
      google: moved?.google ?? null, copy_of: moved?.copy_of ?? null, shot: 0, place: moved?.place ?? null };
    // Online-only OneDrive files take no disk space. Reading one would start a download.
    if (process.platform === 'win32' && st.blocks === 0 && st.size > 4096 && !file.startsWith('\\\\')) {
      counts.retryLater++;
    } else {
      try {
        const info = await readMedia(file, kind);
        for (const k in info) row[k] = info[k] ?? row[k];
        if (moved?.google) row.taken = moved.taken; // the JSON with its date may not have moved along
        row.thumbed = 1;
        row.colors = await palette(info.thumb);
        counts.indexed++;
      } catch (e) {
        // Blame the file only if it is still readable. Otherwise the drive went away.
        const still = await stat(file).catch(() => null);
        if (!still) { counts.retryLater++; return; }
        if (e instanceof ToolMissing) counts.retryLater++;
        else { row.error = e.message; counts.failed++; }
      }
    }
    row.shot = Number(isScreenshot(path, row.exif));
    const { latitude, longitude } = JSON.parse(row.exif ?? '{}');
    if (latitude != null) row.place = placeOf(latitude, longitude);
    batch.push(row);
  }

  const jsons = new Map();
  const files = walk(volume.real, (dir, e) => counts.unreadable.push({ dir, reason: e.code }), (dir, names) => jsons.set(relPath(volume.mount, dir), names));
  async function worker() {
    for await (const file of { [Symbol.asyncIterator]: () => ({ next: () => files.next() }) }) {
      const kind = kindOf(file);
      if (kind) await handle(file, kind);
      if (batch.length >= BATCH_FILES || Date.now() - flushed > BATCH_MS) flush();
    }
  }
  // Four readers at most: more makes an external hard disk seek back and forth.
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
  flush();

  // An unplugged drive can look like an empty folder. Make sure it is still there before marking files missing.
  if (volumeOf(folder).key !== volume.key) throw new Error('The drive changed during the scan');
  const unread = counts.unreadable.map(u => folderPrefix(volume.mount, u.dir).normalize('NFC'));
  const lost = [...gone].filter(([path, r]) => !r.missing && !unread.some(u => path.startsWith(u)));
  transaction(db, () => { for (const [, r] of lost) setMissing.run(1, r.id); });
  counts.missing = lost.length;

  Object.assign(counts, await readGoogle(db, vol, volume.mount, jsons));
  counts.copies = await hideCopies(db, vol);

  await fillColors(db, () => onProgress(counts));
  return counts;
}

/** Libraries from an older version: reads the colours from the saved thumbnails. Safe to stop at any moment. */
export async function fillColors(db, onBatch = () => {}) {
  const plain = db.prepare(`SELECT m.id, t.webp FROM media m JOIN thumbs.thumb t ON t.media_id=m.id WHERE m.colors IS NULL AND m.thumbed=1 LIMIT ${BATCH_FILES}`);
  const setColors = db.prepare('UPDATE media SET colors=? WHERE id=?');
  for (let todo; (todo = plain.all()).length;) {
    const done = [];
    for (const r of todo) done.push([await palette(r.webp), r.id]); // one at a time, so the gallery stays quick meanwhile
    transaction(db, () => { for (const d of done) setColors.run(...d); });
    onBatch();
  }
}

if (import.meta.main) {
  const folders = process.argv.slice(2);
  if (!folders.length) {
    console.error('Usage: npm run scan -- <folder> [<folder> ...]');
    process.exit(1);
  }
  const db = openDb(join(APP_ROOT, 'data'));
  for (const folder of folders) {
    const start = Date.now();
    try {
      const c = await scan(db, folder, c => process.stdout.write(`\r${c.found} files, ${c.indexed} indexed, ${c.failed} failed `));
      console.log(`\n${folder}: ${c.indexed} indexed, ${c.unchanged} unchanged, ${c.missing} missing, ${c.failed} failed, ` +
        `${c.retryLater} to retry, ${((Date.now() - start) / 1000).toFixed(1)} s`);
      for (const u of c.unreadable) console.log(`  could not open ${u.dir} (${u.reason})`);
    } catch (e) {
      console.error(`\n${folder}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  db.close();
}
