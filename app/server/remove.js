// The only code in PoGm that changes the user's files. It deletes them for good: USB sticks have no recycle bin.
import { lstat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
  if (!dry) {
    const forget = ['DELETE FROM media WHERE id=?', 'DELETE FROM thumbs.thumb WHERE media_id=?', 'DELETE FROM seen_text WHERE rowid=?',
      'UPDATE media SET copy_of=NULL WHERE copy_of=?'].map(sql => db.prepare(sql)); // the last one: a copy that could not be deleted must not stay hidden
    for (const f of forget) f.setReadBigInts(true); // see words.js
    transaction(db, () => {
      for (const id of gone) for (const f of forget) f.run(id);
      db.exec('DELETE FROM tag WHERE id NOT IN (SELECT tag_id FROM media_tag)');
    });
  }
  return result;
}
