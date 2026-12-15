// Shows a photo once if a drive holds it several times. The others stay in the library with copy_of set. This file never deletes anything, remove.js does.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { transaction } from './db.js';
import { words } from './words.js';

/**
 * SQL, 1 for a file that can go: a hidden exact copy, and another file of the same size stays. That one is shown, or kept by the user, or the oldest.
 * The one that stays never passes this test itself, so deleting all that pass always leaves one.
 */
export const exact = m => `(${m}.missing=0 AND ${m}.copy_of IS NOT NULL AND ${m}.keep=0 AND EXISTS (SELECT 1 FROM media o WHERE (o.id=${m}.copy_of OR (o.copy_of=${m}.copy_of AND (o.id<${m}.id OR o.keep=1)))
  AND o.id<>${m}.id AND o.size=${m}.size AND o.missing=0))`;
export const EXACT = exact('media');
/** SQL for all files of the same photo that are the same, where some can go: the user picks which ones stay. */
export const GROUPS = `missing=0 AND EXISTS (SELECT 1 FROM media d WHERE (d.id=coalesce(media.copy_of, media.id) OR d.copy_of=coalesce(media.copy_of, media.id)) AND d.size=media.size AND ${exact('d')})`;

/** How many exact copies there are: { files, bytes }. */
export const duplicates = db => db.prepare(`SELECT count(*) files, coalesce(sum(size), 0) bytes FROM media WHERE ${EXACT}`).get();

/** Returns a function ({ from, to }) that gives a photo everything the user or Qwen added to another one. */
export function giver(db) {
  const { give } = words(db), all = [
    'INSERT OR IGNORE INTO media_tag(media_id, tag_id) SELECT :to, tag_id FROM media_tag WHERE media_id=:from',
    'INSERT OR IGNORE INTO album_media(album_id, media_id) SELECT album_id, :to FROM album_media WHERE media_id=:from',
    `UPDATE media SET place=(SELECT place FROM media WHERE id=:from) WHERE id=:to AND coalesce(place, '')='' AND (SELECT place FROM media WHERE id=:from)>''`,
  ].map(sql => db.prepare(sql));
  return pair => { for (const s of all) s.run(pair); give(pair); };
}

/** The user wants these files. A hidden one is shown from now on, instead of the one that was. */
export function keepCopies(db, ids) {
  const give = giver(db), row = db.prepare('SELECT m.id, m.copy_of, s.keep AS shown_kept FROM media m LEFT JOIN media s ON s.id=m.copy_of WHERE m.id=? AND m.missing=0');
  const swap = ['UPDATE media SET copy_of=:to, copy_size=(SELECT size FROM media WHERE id=:to) WHERE (copy_of=:from OR id=:from) AND id<>:to',
    'DELETE FROM media_tag WHERE media_id=:from', 'DELETE FROM album_media WHERE media_id=:from'].map(sql => { const s = db.prepare(sql); s.setAllowUnknownNamedParameters(true); return s; });
  const keep = db.prepare('UPDATE media SET copy_of=NULL, keep=1 WHERE id=?');
  transaction(db, () => {
    for (const id of ids) {
      const r = row.get(id);
      if (!r) continue;
      // The shown one was kept too: both are shown from now on. Else this one takes its place, tags and all.
      if (r.copy_of != null && !r.shown_kept) { const pair = { from: r.copy_of, to: id }; give(pair); for (const s of swap) s.run(pair); }
      keep.run(id);
    }
  });
}

const DAY = 26 * 3600_000; // Google writes UTC, a phone the local time
/** 'a/IMG_1(2).JPG' and 'b/img_1.heic' are both 'img_1'. */
const stem = path => path.slice(path.lastIndexOf('/') + 1).normalize('NFC').toLowerCase().replace(/\.[^.]*$/, '').replace(/ ?\(\d+\)$/, '');
const look = webp => sharp(webp).flatten({ background: '#fff' }).resize(24, 24, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
/** The same picture, saved smaller. An edit changes one part a lot, or everything a little. */
function sameLook(a, b) {
  if (a.length !== b.length) return false;
  let sum = 0, most = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); sum += d; if (d > most) most = d; }
  return sum / a.length < 3 && most < 30;
}

/** Runs after each scan of a drive. Returns how many files are hidden on it now. Copies on another drive are a backup, and are left alone. */
export async function hideCopies(db, vol) {
  const give = giver(db), hide = db.prepare('UPDATE media SET copy_of=:to, copy_size=(SELECT size FROM media WHERE id=:to) WHERE id=:from OR copy_of=:from');
  const drop = ['media_tag', 'album_media'].map(t => db.prepare(`DELETE FROM ${t} WHERE media_id=?`));
  const merge = pair => { give(pair); hide.run(pair); for (const s of drop) s.run(pair.from); };
  const shown = 'volume_id=:vol AND copy_of IS NULL AND missing=0 AND thumbed=1';

  transaction(db, () => {
    // The shown one was deleted or edited: show the others again, with its tags and collections. The search below then hides all but one.
    const show = db.prepare('UPDATE media SET copy_of=NULL WHERE id=?');
    for (const pair of db.prepare(`SELECT m.id AS "to", o.id AS "from" FROM media m JOIN media o ON o.id=m.copy_of WHERE m.volume_id=? AND (o.missing=1 OR o.size<>coalesce(m.copy_size, m.size))`).all(vol)) { give(pair); show.run(pair.to); }

    // Same size and same thumbnail. This reads no originals, which matters on a USB stick.
    const first = new Map(), pairs = [];
    // A file the user kept is never hidden, and two kept files stay apart.
    for (const r of db.prepare(`SELECT m.id, m.size, m.keep, t.webp FROM media m JOIN thumbs.thumb t ON t.media_id=m.id
        WHERE ${shown} AND m.size IN (SELECT size FROM media WHERE ${shown} GROUP BY size HAVING count(*)>1) ORDER BY m.keep DESC, m.google DESC, m.id`).iterate({ vol })) {
      const key = r.size + createHash('sha1').update(r.webp).digest('base64');
      if (!first.has(key)) first.set(key, r.id); else if (!r.keep) pairs.push({ from: r.id, to: first.get(key) });
    }
    pairs.forEach(merge);
  });

  // Google's "Storage saver" makes photos smaller: same name, same day, same look. The one with the most pixels is shown.
  const named = new Map();
  for (const r of db.prepare(`SELECT id, path, size, taken, width, height, keep FROM media WHERE ${shown} AND kind='image'`).iterate({ vol })) {
    const key = stem(r.path);
    named.get(key)?.push(r) ?? named.set(key, [r]);
  }
  const webp = db.prepare('SELECT webp FROM thumbs.thumb WHERE media_id=?'), pairs = [];
  for (const list of named.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => b.keep - a.keep || b.width * b.height - a.width * a.height || b.size - a.size || a.id - b.id);
    const kept = [];
    for (const r of list) {
      const near = kept.filter(k => k.size !== r.size && Math.abs(k.taken - r.taken) <= DAY && Math.abs(k.width / k.height / (r.width / r.height) - 1) < 0.02);
      if (near.length) r.look = await look(webp.get(r.id).webp);
      let same;
      for (const k of near) if (sameLook(k.look ??= await look(webp.get(k.id).webp), r.look)) { same = k; break; }
      if (same && !r.keep) pairs.push({ from: r.id, to: same.id }); else kept.push(r);
    }
  }
  if (pairs.length) transaction(db, () => pairs.forEach(merge));
  return db.prepare('SELECT count(*) n FROM media WHERE volume_id=? AND copy_of IS NOT NULL AND missing=0').get(vol).n;
}
