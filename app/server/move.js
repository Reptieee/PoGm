// For a library that was copied to another drive together with its photos: finds out, and then uses the photos on the new drive.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { giver } from './copies.js';
import { transaction } from './db.js';

/** Ids of the drives whose photos are also here, at the same place. here: { mount, key }. old: the key of the drive this library came from, if it is a copy. */
export async function movedHere(db, here, old, isConnected) {
  const found = [], mine = db.prepare('SELECT volume_id id FROM volume_key WHERE key=?').get(here.key)?.id;
  const known = db.prepare('SELECT 1 FROM media WHERE volume_id=? AND path=? AND missing=0');
  for (const { id } of db.prepare('SELECT id FROM volume').all()) {
    if (id === mine) continue;
    const home = old && db.prepare('SELECT 1 FROM volume_key WHERE volume_id=? AND key=?').get(id, old);
    if (!home && await isConnected(id)) continue;
    const sample = db.prepare('SELECT path, size FROM media WHERE volume_id=? AND missing=0 ORDER BY random() LIMIT 20').all(id);
    if (!home && mine != null && sample.some(m => known.get(mine, m.path))) continue; // two drives with the same photos: that is a backup
    let hits = 0;
    for (const m of sample) hits += (await stat(join(here.mount, m.path)).catch(() => null))?.size === m.size;
    if (hits >= Math.max(1, sample.length * 0.8)) found.push(id);
  }
  return found;
}

/** From now on, drive `id` of the library is the one that is here. Tags, collections and what Qwen read stay. */
export function moveHere(db, id, here) {
  transaction(db, () => {
    const mine = db.prepare('SELECT volume_id id FROM volume_key WHERE key=?').get(here.key)?.id;
    if (mine === id) return;
    if (mine != null) { // some folders of this drive were already scanned: put the two together
      const give = giver(db), follow = ['UPDATE media SET copy_of=:to WHERE copy_of=:from', 'UPDATE media SET missing=0 WHERE id=:to AND EXISTS (SELECT 1 FROM media WHERE id=:from AND missing=0)']
        .map(sql => db.prepare(sql)), gone = ['DELETE FROM media WHERE id=?', 'DELETE FROM thumbs.thumb WHERE media_id=?', 'DELETE FROM seen_text WHERE rowid=?'].map(sql => db.prepare(sql));
      for (const s of gone) s.setReadBigInts(true); // see words.js
      for (const pair of db.prepare('SELECT b.id AS "from", a.id AS "to" FROM media b JOIN media a ON a.volume_id=? AND a.path=b.path WHERE b.volume_id=?').all(id, mine)) {
        give(pair);
        for (const s of follow) s.run(pair);
        for (const s of gone) s.run(pair.from);
      }
      for (const sql of ['UPDATE media SET volume_id=? WHERE volume_id=?', 'UPDATE OR IGNORE folder SET volume_id=? WHERE volume_id=?']) db.prepare(sql).run(id, mine);
      for (const sql of ['DELETE FROM folder WHERE volume_id=?', 'DELETE FROM volume_key WHERE volume_id=?', 'DELETE FROM volume WHERE id=?']) db.prepare(sql).run(mine);
      db.prepare('DELETE FROM folder AS f WHERE volume_id=? AND EXISTS (SELECT 1 FROM folder o WHERE o.volume_id=f.volume_id AND o.id<>f.id AND substr(f.prefix, 1, length(o.prefix)) = o.prefix)').run(id); // another one covers it
    }
    db.prepare('DELETE FROM volume_key WHERE volume_id=?').run(id); // the old drive is a different one now
    db.prepare('INSERT INTO volume_key(key, volume_id) VALUES(?, ?)').run(here.key, id);
    db.prepare('UPDATE volume SET mount=? WHERE id=?').run(here.mount, id);
  });
}
