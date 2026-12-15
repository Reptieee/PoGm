// The only code in PoGm that changes the user's files. It deletes them for good: USB sticks have no recycle bin.
import { realpathSync } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { EXACT } from './copies.js';
import { transaction } from './db.js';
import { sameTime } from './scan.js';

/**
 * Deletes photos and the hidden copies of them, which a later scan would otherwise show again.
 * mountOf(volumeId): where that drive is now, or undefined. dry: only count, to ask the user first.
 * Returns { files, copies, bytes, name, away, changed, failed }. The last three were left alone.
 */
export async function removeFiles(db, ids, mountOf, { dry = false } = {}) {
  const rows = new Map(), mounts = new Map(), gone = [];
  const one = db.prepare('SELECT id, copy_of FROM media WHERE id=?'), family = db.prepare('SELECT id, volume_id, path, size, mtime, copy_of FROM media WHERE id=:id OR copy_of=:id');
  for (const id of ids) {
    const r = one.get(id);
    if (r) for (const m of family.all({ id: r.copy_of ?? r.id })) rows.set(m.id, m);
  }
  const result = { files: 0, copies: 0, bytes: 0, name: null, away: 0, changed: 0, failed: 0 };
  for (const r of rows.values()) {
    if (!mounts.has(r.volume_id)) mounts.set(r.volume_id, await mountOf(r.volume_id));
    const mount = mounts.get(r.volume_id);
    if (!mount) { result.away++; continue; }
    const file = join(mount, r.path);
    try {
      const st = await lstat(file);
      // Another file may have taken this name since the last scan. The user has not seen that one.
      if (!st.isFile() || st.size !== r.size || !sameTime(st.mtimeMs, r.mtime)) { result.changed++; continue; }
      if (!dry) await unlink(file);
    } catch (e) {
      if (e.code !== 'ENOENT') { result.failed++; continue; }
      gone.push(r.id); // it was deleted outside PoGm
      continue;
    }
    gone.push(r.id);
    result.files++;
    result.bytes += r.size;
    result.name ??= basename(r.path);
    if (r.copy_of != null) result.copies++;
  }
  if (!dry) forget(db, gone);
  return result;
}

/** Removes files that are gone from the library. */
function forget(db, gone) {
  const all = ['DELETE FROM media WHERE id=?', 'DELETE FROM thumbs.thumb WHERE media_id=?', 'DELETE FROM seen_text WHERE rowid=?',
    'UPDATE media SET copy_of=NULL WHERE copy_of=?'].map(sql => db.prepare(sql)); // the last one: a copy that could not be deleted must not stay hidden
  for (const f of all) f.setReadBigInts(true); // see words.js
  transaction(db, () => {
    for (const id of gone) for (const f of all) f.run(id);
    db.exec('DELETE FROM tag WHERE id NOT IN (SELECT tag_id FROM media_tag)');
  });
}

/** True if two files hold the same bytes. */
async function sameBytes(one, two) {
  const a = await open(one);
  try {
    const b = await open(two);
    try {
      const x = Buffer.alloc(2 ** 20), y = Buffer.alloc(2 ** 20);
      const fill = async (file, buffer, at) => { // a read may return less than there is
        let n = 0;
        for (let got; n < buffer.length && (got = (await file.read(buffer, n, buffer.length - n, at + n)).bytesRead); n += got);
        return n;
      };
      for (let at = 0; ; at += x.length) {
        const n = await fill(a, x, at), m = await fill(b, y, at);
        if (n !== m || x.compare(y, 0, n, 0, n)) return false;
        if (n < x.length) return true;
      }
    } finally { await b.close(); }
  } finally { await a.close(); }
}

/**
 * Deletes exact copies, and never the last file of a photo: each one is first compared with the one that stays. ids: only these, or all.
 * Returns { files, bytes, kept, away, failed }. kept: was not the same after all, or changed since the last scan.
 */
export async function removeCopies(db, ids, mountOf) {
  const result = { files: 0, bytes: 0, kept: 0, away: 0, failed: 0 }, gone = [], mounts = new Map();
  const todo = db.prepare(`SELECT id, volume_id, path, size, mtime, copy_of FROM media WHERE ${EXACT}${ids ? ' AND id IN (SELECT value FROM json_each(?))' : ''}`).all(...(ids ? [JSON.stringify(ids)] : []));
  // The file that stays is never in todo: see exact() in copies.js.
  const stays = db.prepare('SELECT volume_id, path, size, mtime FROM media WHERE (id=:to OR (copy_of=:to AND (id<:id OR keep=1))) AND id<>:id AND size=:size AND missing=0 ORDER BY id=:to DESC, keep DESC, id LIMIT 1');
  const check = async (r, mount) => {
    const file = join(mount, r.path), st = await lstat(file, { bigint: true });
    return st.isFile() && Number(st.size) === r.size && sameTime(Number(st.mtimeMs), r.mtime) && { real: realpathSync.native(file), disk: `${st.dev}:${st.ino}` };
  };
  try {
    for (const r of todo) {
      const other = stays.get({ to: r.copy_of, id: r.id, size: r.size });
      for (const { volume_id: v } of [r, other]) if (!mounts.has(v)) mounts.set(v, await mountOf(v));
      const [from, to] = [r, other].map(m => mounts.get(m.volume_id));
      if (!from || !to) { result.away++; continue; }
      try {
        const a = await check(r, from), b = a && await check(other, to);
        // One file can have two names, after a folder was renamed from "Photos" to "photos". Deleting it would lose the photo.
        if (!a || !b || a.real === b.real || a.disk === b.disk || !await sameBytes(a.real, b.real)) { result.kept++; continue; }
        await unlink(a.real);
        gone.push(r.id);
        result.files++;
        result.bytes += r.size;
      } catch (e) { if (e.code === 'ENOENT') result.kept++; else result.failed++; }
    }
  } finally { forget(db, gone); }
  return result;
}
