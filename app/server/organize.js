import { EXACT, GROUPS } from './copies.js';
import { transaction } from './db.js';
import { wordQuery } from './words.js';

/** 'Summer Trip!' becomes 'summer-trip'. Returns '' if nothing usable is left. */
export const tagName = text => String(text).normalize('NFC').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}_-]/gu, '').replace(/^-+|-+$/g, '').slice(0, 50);

/** A collection and everything nested in it. */
const TREE = 'WITH RECURSIVE tree(id) AS (SELECT id FROM album WHERE id=? UNION SELECT a.id FROM album a JOIN tree ON a.parent_id=tree.id)';

/** SQL: this folder holds this photo. */
const holds = (folder, media) => `${folder}.volume_id=${media}.volume_id AND substr(${media}.path, 1, length(${folder}.prefix)) = ${folder}.prefix`;

/** SQL that leaves out photos in hidden folders. Empty if nothing is hidden, so the timeline can still be read from its index alone. */
const visible = (db, media) => {
  const hidden = m => `EXISTS (SELECT 1 FROM folder h WHERE h.hidden=1 AND ${holds('h', m)})`;
  // A photo that is also in another folder, as a copy, still shows.
  return db.prepare('SELECT 1 FROM folder WHERE hidden=1').get() ? ` AND (NOT ${hidden(media)} OR EXISTS (SELECT 1 FROM media c WHERE c.copy_of=${media}.id AND c.missing=0 AND NOT ${hidden('c')}))` : '';
};

/** Tags and virtual folders ("collections"). They live only in the database. Files are never moved. */
export function organizer(db) {
  // A hidden copy has no tags and collections. They belong to the one that is shown.
  const known = '(SELECT DISTINCT coalesce(copy_of, id) value FROM media WHERE id IN (SELECT value FROM json_each(?)))';
  return {
    list: () => ({
      tags: db.prepare(`SELECT t.name, count(*) count FROM media_tag mt JOIN tag t ON t.id=mt.tag_id JOIN media m ON m.id=mt.media_id
        WHERE m.missing=0${visible(db, 'm')} GROUP BY t.id ORDER BY count DESC, t.name`).all(),
      albums: db.prepare(`WITH RECURSIVE tree(root, id) AS (SELECT id, id FROM album UNION SELECT tree.root, a.id FROM album a JOIN tree ON a.parent_id=tree.id)
        SELECT a.id, a.parent_id parent, a.name, s.count, s.first FROM album a JOIN (SELECT tree.root, count(DISTINCT m.id) count, min(m.taken) first FROM tree LEFT JOIN album_media am ON am.album_id=tree.id
          LEFT JOIN media m ON m.id=am.media_id AND m.missing=0${visible(db, 'm')} GROUP BY tree.root) s ON s.root=a.id ORDER BY a.name COLLATE NOCASE, s.first DESC`).all(),
      found: db.prepare(`SELECT f.name, count(*) count FROM found f JOIN media m ON m.id=f.media_id
        WHERE f.off=0 AND m.missing=0 AND m.copy_of IS NULL${visible(db, 'm')} GROUP BY f.name ORDER BY count DESC, f.name`).all(),
      places: db.prepare(`SELECT place, count(*) count FROM media WHERE place>'' AND missing=0 AND copy_of IS NULL${visible(db, 'media')} GROUP BY place`).all(),
    }),

    tagsOf: ids => db.prepare(`SELECT t.name, count(*) count FROM media_tag mt JOIN tag t ON t.id=mt.tag_id
      WHERE mt.media_id IN ${known} GROUP BY t.id ORDER BY t.name`).all(JSON.stringify(ids)),

    /** The same for the tags found by Qwen. */
    foundOf: ids => db.prepare(`SELECT name, count(*) count FROM found WHERE off=0 AND media_id IN ${known} GROUP BY name ORDER BY name`).all(JSON.stringify(ids)),
    notFound: (ids, name) => db.prepare(`UPDATE found SET off=1 WHERE name=? AND media_id IN ${known}`).run(name, JSON.stringify(ids)),

    tag: (ids, add = [], remove = []) => transaction(db, () => {
      const list = JSON.stringify(ids);
      for (const name of add.map(tagName).filter(Boolean)) {
        db.prepare('INSERT OR IGNORE INTO tag(name) VALUES(?)').run(name);
        db.prepare(`INSERT OR IGNORE INTO media_tag(media_id, tag_id) SELECT v.value, t.id FROM ${known} v, tag t WHERE t.name=?`).run(list, name);
      }
      for (const name of remove) {
        db.prepare(`DELETE FROM media_tag WHERE tag_id=(SELECT id FROM tag WHERE name=?) AND media_id IN ${known}`).run(name, list);
      }
      db.exec('DELETE FROM tag WHERE id NOT IN (SELECT tag_id FROM media_tag)'); // an unused tag is usually a typo
    }),

    /** Renames a tag everywhere, or deletes it if there is no new name. Renaming to an existing tag merges the two. */
    changeTag: (name, to) => transaction(db, () => {
      const old = db.prepare('SELECT id FROM tag WHERE name=?').get(name);
      if (!old || to === name) return;
      if (to) {
        db.prepare('INSERT OR IGNORE INTO tag(name) VALUES(?)').run(to);
        db.prepare('INSERT OR IGNORE INTO media_tag(media_id, tag_id) SELECT media_id, (SELECT id FROM tag WHERE name=?) FROM media_tag WHERE tag_id=?').run(to, old.id);
      }
      db.prepare('DELETE FROM media_tag WHERE tag_id=?').run(old.id);
      db.prepare('DELETE FROM tag WHERE id=?').run(old.id);
    }),

    /** Creates a collection, or renames or moves one if id is given. Returns its id, or null if the move makes no sense. */
    saveAlbum: ({ id, name, parent }) => transaction(db, () => {
      if (parent != null && !db.prepare('SELECT 1 FROM album WHERE id=?').get(parent)) return null;
      if (id == null) return Number(db.prepare('INSERT INTO album(name, parent_id) VALUES(?, ?)').run(name, parent ?? null).lastInsertRowid);
      if (parent != null && db.prepare(`${TREE} SELECT 1 FROM tree WHERE id=?`).get(id, parent)) return null; // into itself
      return db.prepare('UPDATE album SET name=?, parent_id=? WHERE id=?').run(name, parent ?? null, id).changes ? id : null;
    }),
    /** Moves everything from some collections, and from those inside them, into another one. The empty ones go away. Returns false if that makes no sense. */
    mergeAlbums: (from, to) => transaction(db, () => {
      if (!db.prepare('SELECT 1 FROM album WHERE id=?').get(to) || from.some(id => db.prepare(`${TREE} SELECT 1 FROM tree WHERE id=?`).get(id, to))) return false;
      for (const id of from) {
        db.prepare(`${TREE} INSERT OR IGNORE INTO album_media(album_id, media_id) SELECT ?, media_id FROM album_media WHERE album_id IN (SELECT id FROM tree)`).run(id, to);
        db.prepare(`${TREE} UPDATE google_album SET album_id=? WHERE album_id IN (SELECT id FROM tree)`).run(id, to); // later photos of this album follow
        db.prepare('DELETE FROM album WHERE id=?').run(id);
      }
      return true;
    }),
    deleteAlbum: id => db.prepare('DELETE FROM album WHERE id=?').run(id), // nested ones go with it, photos stay
    albumItems: (id, ids, remove) => transaction(db, () => remove
      ? db.prepare(`${TREE} DELETE FROM album_media WHERE album_id IN (SELECT id FROM tree) AND media_id IN ${known}`).run(id, JSON.stringify(ids))
      : db.prepare(`INSERT OR IGNORE INTO album_media(album_id, media_id) SELECT a.id, v.value FROM album a, ${known} v WHERE a.id=?`).run(JSON.stringify(ids), id)),

    /**
     * SQL for a set of filters, all of which must match: { where, values, withCopies }. copies: only the photos with exact copies, the hidden ones too.
     * withCopies: no filter, so the timeline also lists the exact copies that are not deleted yet. Nobody wonders where a file went. Filters show each photo once.
     */
    /** SQL for the exact copies the timeline lists, see withCopies. */
    copiesWhere: () => EXACT + visible(db, 'media'),

    filter({ copies, folder, album, tags, found = [], colors, name, shows, place }) {
      const withCopies = !copies && !folder && !album && !tags.length && !found.length && !colors.length && !name && !shows && !place;
      const where = [copies ? GROUPS : 'missing=0 AND copy_of IS NULL' + (folder ? '' : visible(db, 'media'))], values = [];
      const add = (sql, ...v) => { where.push(sql); values.push(...v); };
      if (folder) add(`EXISTS (SELECT 1 FROM folder f WHERE f.id=? AND (${holds('f', 'media')} OR EXISTS (SELECT 1 FROM media c WHERE c.copy_of=media.id AND c.missing=0 AND ${holds('f', 'c')})))`, folder);
      if (album) add(`id IN (${TREE} SELECT media_id FROM album_media WHERE album_id IN (SELECT id FROM tree))`, album);
      if (place) add(`place>'' AND substr(place || '|', 1, length(?)) = ?`, place + '|', place + '|');
      for (const t of tags) add('id IN (SELECT media_id FROM media_tag WHERE tag_id=(SELECT id FROM tag WHERE name=?))', t);
      for (const f of found) add('id IN (SELECT media_id FROM found WHERE name=? AND off=0)', f);
      for (const c of colors) add('has_color(colors, ?)', c);
      if (shows) {
        const query = wordQuery(shows);
        if (query) add('id IN (SELECT rowid FROM seen_text WHERE seen_text MATCH ?)', query); else add('0');
      }
      if (name) add(`path LIKE ? ESCAPE '\\'`, '%' + name.replace(/[\\%_]/g, '\\$&') + '%');
      return { where: where.join(' AND '), values, withCopies };
    },
  };
}
