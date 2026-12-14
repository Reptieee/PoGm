// Google Takeout, the backup of Google Photos. It puts the date of "IMG_1.jpg" in "IMG_1.jpg.supplemental-metadata.json" next to it,
// cuts long names, turns "IMG_1(2).jpg" into "IMG_1.jpg.supplemental-metadata(2).json", and copies a photo into each album it is in.
// Google does not document this. The rules come from tools that read many backups.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { groupAlbums, transaction } from './db.js';
import { fallbackTaken } from './media.js';
import { placeOf } from './places.js';

const DAY = 86_400_000;
/** Google puts every photo in a folder per year. Those are no albums. */
// shortcut: the languages that are known, add the others if an unwanted collection such as "Photos from 2019" shows up.
const YEAR = /^((photos from|fotos (de|del|von|aus)|foto (da|del)|foto.s (van|uit)|photos de|תמונות משנת) \d{4}|\d{4}-\d\d-\d\d.*)$/i;
const clean = name => name.normalize('NFC').toLowerCase();

/** The path of the JSON that belongs to a photo, or undefined. files: Map of lower-case JSON names to paths. */
export function sidecar(name, files) {
  const [, stem, n = '', ext] = /^(.*?)(\(\d+\))?(\.[^.]*)$/.exec(clean(name)) ?? [];
  if (stem === undefined) return;
  const tries = [[clean(name), ''], [stem + ext, n],
    [stem.replace(/-[\p{L}\p{M}]+$/u, '') + ext, n], // "IMG_1-edited.jpg", in any language
    [stem, n], // uploaded without an extension
    ...['.heic', '.jpg', '.jpeg'].map(e => [stem + e, n])]; // the video half of a live photo
  for (const [base, number] of tries) {
    const full = base + '.supplemental-metadata';
    for (let length = full.length; length >= Math.min(base.length, 44); length--) { // cut somewhere near 46 characters
      const found = files.get(full.slice(0, length) + number + '.json');
      if (found) return found;
    }
  }
}

async function readJson(file) {
  try {
    if ((await stat(file)).size > 1e6) return null;
    const value = JSON.parse(await readFile(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

/** When the photo was taken, as local clock time like media.taken, or null. */
function googleTaken(json) {
  const ms = Number(json?.photoTakenTime?.timestamp) * 1000;
  return ms && Math.abs(ms) < 8e15 ? fallbackTaken(ms) : null;
}

/** Where it was taken: Google's own guess or the user's correction first, then what the camera wrote. */
function googlePlace(json) {
  for (const g of [json?.geoData, json?.geoDataExif]) { const place = placeOf(g?.latitude, g?.longitude); if (place) return place; }
  return '';
}

/**
 * Uses Google's dates, makes a collection of each album, and hides the extra copies. folders: Map of path on the drive to names of JSON files in it.
 * Runs after a scan, so it also works when a ZIP was unpacked into a folder of its own, or when the JSON files came later.
 */
export async function readGoogle(db, vol, mount, folders) {
  const groups = new Map(), result = { albums: 0, copies: 0 };
  // "Takeout-1/Google Photos/Trip" and "Takeout-2/Google Photos/Trip" are two halves of one folder.
  const keyOf = dir => clean(dir.split('/').slice(-2).join('/'));
  for (const [dir, names] of folders) {
    const key = keyOf(dir), group = groups.get(key) ?? groups.set(key, { files: new Map(), media: [] }).get(key);
    for (const name of names) group.files.set(clean(name), join(mount, dir, name));
  }
  if (groups.size) {
    for (const r of db.prepare('SELECT id, path, mtime, taken, google, place FROM media WHERE volume_id=? AND missing=0').iterate(vol)) {
      const at = r.path.lastIndexOf('/');
      groups.get(keyOf(r.path.slice(0, Math.max(at, 0))))?.media.push({ ...r, name: r.path.slice(at + 1) });
    }
  }

  const dated = [], albums = [];
  for (const [key, { files, media }] of groups) {
    const todo = media.filter(m => m.google !== 1 || m.place === null); // 1: done. 0: had no JSON last time. null: new.
    let google = media.some(m => m.google === 1);
    const found = todo.map(m => ({ ...m, json: sidecar(m.name, files) })).sort((a, b) => !a.json - !b.json);
    for (let i = 0; i < found.length; i += 16) {
      const part = found.slice(i, i + 16);
      await Promise.all(part.map(async m => {
        const json = m.json ? await readJson(m.json) : null;
        m.date = googleTaken(json);
        m.place ??= json && googlePlace(json); // without a JSON it stays open, a later ZIP may hold it
      }));
      google ||= part.some(m => m.date !== null);
      if (!google) break; // JSON files of something else
    }
    if (!google) continue;
    for (const m of found) {
      // A camera knows the local time, Google only UTC. But a day apart means the user corrected the date in Google Photos.
      const own = m.taken !== fallbackTaken(m.mtime) && Math.abs(m.taken - m.date) <= DAY;
      dated.push({ id: m.id, google: m.date === null && m.google !== 1 ? 0 : 1, place: m.place, taken: m.date === null || own ? m.taken : m.date });
    }
    if (!found.some(m => m.google === null)) continue;
    for (const [name, file] of files) {
      if (name.replace(/\.json$/, '').includes('.')) continue; // the JSON of a photo. Albums have "metadata.json", in the user's language.
      const json = await readJson(file), title = typeof json?.title === 'string' && !json.photoTakenTime ? json.title.trim().slice(0, 100) : '';
      if (title && !YEAR.test(title)) { albums.push({ key, title, all: media.map(m => m.id), fresh: found.filter(m => m.google === null).map(m => m.id) }); break; }
    }
  }

  transaction(db, () => {
    const setDate = db.prepare('UPDATE media SET taken=:taken, google=:google, place=:place WHERE id=:id');
    for (const d of dated) setDate.run(d);
    result.copies = hideCopies(db, vol);

    const known = db.prepare('SELECT album_id FROM google_album WHERE folder=?');
    const put = db.prepare('INSERT OR IGNORE INTO album_media(album_id, media_id) SELECT ?, coalesce(copy_of, id) FROM media WHERE id=?');
    for (const { key, title, all, fresh } of albums) {
      let id = known.get(key)?.album_id;
      const first = id === undefined;
      if (first) {
        id = Number(db.prepare('INSERT INTO album(name) VALUES(?)').run(title).lastInsertRowid);
        db.prepare('INSERT INTO google_album(folder, album_id) VALUES(?, ?)').run(key, id);
        result.albums++;
      }
      if (id !== null) for (const m of first ? all : fresh) put.run(id, m); // null: the user deleted this collection
    }
    if (result.albums) groupAlbums(db);
  });
  return result;
}

/** Shows one of each photo that a backup holds several times. The others stay in the library with copy_of set. Returns how many are hidden now. */
function hideCopies(db, vol) {
  const give = [
    'INSERT OR IGNORE INTO media_tag(media_id, tag_id) SELECT :to, tag_id FROM media_tag WHERE media_id=:from',
    'INSERT OR IGNORE INTO album_media(album_id, media_id) SELECT album_id, :to FROM album_media WHERE media_id=:from',
  ].map(sql => db.prepare(sql));
  // The shown one was deleted or edited: show the others again, with its tags and collections. The search below then hides all but one.
  const alone = db.prepare(`SELECT m.id AS "to", o.id AS "from" FROM media m JOIN media o ON o.id=m.copy_of WHERE m.volume_id=? AND (o.missing=1 OR o.size<>m.size)`).all(vol);
  const show = db.prepare('UPDATE media SET copy_of=NULL WHERE id=?');
  for (const pair of alone) { for (const s of give) s.run(pair); show.run(pair.to); }

  // Same size and same thumbnail means the same file. This reads no originals, which matters on a USB stick.
  const mine = 'volume_id=:vol AND google IS NOT NULL AND copy_of IS NULL AND missing=0 AND thumbed=1';
  const first = new Map(), pairs = [];
  for (const r of db.prepare(`SELECT m.id, m.size, t.webp FROM media m JOIN thumbs.thumb t ON t.media_id=m.id
      WHERE ${mine} AND m.size IN (SELECT size FROM media WHERE ${mine} GROUP BY size HAVING count(*)>1) ORDER BY m.google DESC, m.id`).iterate({ vol })) {
    const key = r.size + createHash('sha1').update(r.webp).digest('base64');
    if (first.has(key)) pairs.push({ from: r.id, to: first.get(key) }); else first.set(key, r.id);
  }
  const hide = db.prepare('UPDATE media SET copy_of=:to WHERE id=:from OR copy_of=:from');
  const drop = ['media_tag', 'album_media'].map(t => db.prepare(`DELETE FROM ${t} WHERE media_id=?`));
  for (const pair of pairs) { for (const s of give) s.run(pair); hide.run(pair); for (const s of drop) s.run(pair.from); }
  return db.prepare('SELECT count(*) n FROM media WHERE volume_id=? AND copy_of IS NOT NULL AND missing=0').get(vol).n;
}
