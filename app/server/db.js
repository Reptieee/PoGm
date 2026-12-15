import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isScreenshot } from './media.js';

/**
 * Opens the library. Thumbnails sit in their own attached file so it can be
 * deleted to free space: the next scan rebuilds it.
 */
export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'library.db'));
  db.exec('PRAGMA busy_timeout=5000');
  db.prepare('ATTACH ? AS thumbs').run(join(dir, 'thumbs.db'));
  // Rollback journal, not WAL: both files commit together, and a pulled stick rolls back to the last batch.
  db.exec(`
    PRAGMA main.journal_mode=TRUNCATE;
    PRAGMA thumbs.journal_mode=TRUNCATE;
    PRAGMA temp_store=MEMORY;
    PRAGMA thumbs.cache_size=-65536; -- 64 MB of thumbnails in RAM, so scrolling back does not read the stick again

    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS library(uid TEXT NOT NULL);
    INSERT INTO library SELECT lower(hex(randomblob(16))) WHERE NOT EXISTS (SELECT 1 FROM library);

    -- The drive this library belongs to. On another one it is a copy. One drive has a different key on macOS, so one row for each kind.
    CREATE TABLE IF NOT EXISTS home(kind TEXT PRIMARY KEY, key TEXT NOT NULL) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS volume(
      id INTEGER PRIMARY KEY,
      mount TEXT                          -- where it was last seen, for example D:\\
    );
    -- One drive has a different key on macOS than on Windows and Linux.
    CREATE TABLE IF NOT EXISTS volume_key(
      key TEXT PRIMARY KEY,
      volume_id INTEGER NOT NULL REFERENCES volume(id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS folder(    -- what the user asked to scan
      id INTEGER PRIMARY KEY,
      volume_id INTEGER NOT NULL REFERENCES volume(id),
      prefix TEXT NOT NULL,               -- '' for the whole drive, else 'photos/2024/'
      hidden INTEGER NOT NULL DEFAULT 0,  -- its photos only show when this folder is opened
      UNIQUE(volume_id, prefix)
    );

    -- AUTOINCREMENT: an id is never reused, so a thumbnail or tag can never attach to the wrong file.
    CREATE TABLE IF NOT EXISTS media(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      volume_id INTEGER NOT NULL REFERENCES volume(id),
      path TEXT NOT NULL,                 -- relative to the volume, '/' separated
      kind TEXT NOT NULL,                 -- image | video
      size INTEGER NOT NULL,
      mtime INTEGER NOT NULL,             -- ms
      taken INTEGER NOT NULL,             -- ms, local wall-clock time stored as if UTC
      width INTEGER, height INTEGER,      -- as displayed, after rotation
      duration REAL,                      -- seconds, video only
      exif TEXT,                          -- JSON
      colors BLOB,                        -- up to 16 main colours, 4 bytes each: red, green, blue, percent
      error TEXT,                         -- why the file cannot be decoded
      thumbed INTEGER NOT NULL DEFAULT 0,
      missing INTEGER NOT NULL DEFAULT 0, -- gone at last scan. The row stays, so tags survive.
      google INTEGER,                     -- in a Google backup: 1 = Google's date was used, 0 = it has none
      copy_of INTEGER,                    -- the media id that is shown instead, for a photo the drive holds twice, see copies.js
      copy_size INTEGER,                  -- how large that one was then. Another size now means it was edited.
      keep INTEGER NOT NULL DEFAULT 0,    -- 1 = the user wants this file, so it is never offered as a duplicate
      shot INTEGER NOT NULL DEFAULT 0,    -- 1 = a screenshot
      place TEXT,                         -- 'US|Alaska|Anchorage', '' = unknown, null = not looked up yet
      UNIQUE(volume_id, path)
    );
    CREATE INDEX IF NOT EXISTS media_size ON media(size); -- finds moved files

    CREATE TABLE IF NOT EXISTS tag(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS media_tag(
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
      PRIMARY KEY(media_id, tag_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS media_tag_tag ON media_tag(tag_id, media_id);

    CREATE TABLE IF NOT EXISTS album(     -- virtual folders, shown as "collections"
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER REFERENCES album(id) ON DELETE CASCADE,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS album_media(
      album_id INTEGER NOT NULL REFERENCES album(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      PRIMARY KEY(album_id, media_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS google_album( -- albums of a Google backup that became a collection. Deleted ones stay here, so they do not come back.
      folder TEXT PRIMARY KEY,
      album_id INTEGER REFERENCES album(id) ON DELETE SET NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS seen(      -- what Qwen saw. size and mtime tell which version of the file it looked at.
      media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
      size INTEGER NOT NULL, mtime INTEGER NOT NULL, model TEXT NOT NULL,
      about TEXT, things TEXT, words TEXT, error TEXT,
      tagged INTEGER                      -- the version of the lists in found.js that its tags come from
    );
    CREATE TABLE IF NOT EXISTS found(     -- tags that PoGm made from it, see found.js
      name TEXT NOT NULL,
      media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
      off INTEGER NOT NULL DEFAULT 0,     -- 1 = wrong, the user removed it. The row stays, so it does not come back.
      PRIMARY KEY(name, media_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS found_media ON found(media_id);
    -- The search index over it. porter: "dogs" also finds "dog".
    CREATE VIRTUAL TABLE IF NOT EXISTS seen_text USING fts5(body, content='', contentless_delete=1, tokenize='porter unicode61');

    CREATE TABLE IF NOT EXISTS thumbs.owner(uid TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS thumbs.thumb(media_id INTEGER PRIMARY KEY, webp BLOB NOT NULL);
    COMMIT;
  `);

  // Libraries made by older versions lack these columns.
  for (const [table, column, type] of [['volume', 'mount', 'TEXT'], ['media', 'colors', 'BLOB'], ['media', 'google', 'INTEGER'], ['media', 'copy_of', 'INTEGER'], ['folder', 'hidden', 'INTEGER NOT NULL DEFAULT 0'],
    ['media', 'shot', 'INTEGER NOT NULL DEFAULT 0'], ['media', 'place', 'TEXT'], ['seen', 'tagged', 'INTEGER'], ['media', 'copy_size', 'INTEGER'], ['media', 'keep', 'INTEGER NOT NULL DEFAULT 0']]) {
    if (!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  // Holds every column the timeline needs, so listing the library reads the stick in order instead of jumping around.
  db.exec(`DROP INDEX IF EXISTS media_timeline; DROP INDEX IF EXISTS media_list; DROP INDEX IF EXISTS media_shown;
    CREATE INDEX IF NOT EXISTS media_view ON media(taken DESC, id DESC, width, height, kind, duration, thumbed, size, copy_of, shot) WHERE missing=0 AND copy_of IS NULL;
    CREATE INDEX IF NOT EXISTS media_place ON media(place) WHERE place>'';
    CREATE INDEX IF NOT EXISTS media_copy ON media(copy_of) WHERE copy_of IS NOT NULL`);
  // Version 1 finds colours in a better way. Dropping the old ones makes fillColors read them again.
  if (db.prepare('PRAGMA user_version').get().user_version < 1) db.exec('BEGIN IMMEDIATE; UPDATE media SET colors=NULL WHERE colors IS NOT NULL; PRAGMA user_version=1; COMMIT');
  // Version 2 knows screenshots, and puts Google albums with the same name into one collection.
  if (db.prepare('PRAGMA user_version').get().user_version < 2) {
    transaction(db, () => {
      const mark = db.prepare('UPDATE media SET shot=1 WHERE id=?');
      for (const r of db.prepare(`SELECT id, path, exif FROM media WHERE kind='image'`).all()) if (isScreenshot(r.path, r.exif)) mark.run(r.id);
      groupAlbums(db);
      db.exec('PRAGMA user_version=2');
    });
  }
  // Tiny: holds only files that still need their colours read.
  db.exec('CREATE INDEX IF NOT EXISTS media_uncolored ON media(id) WHERE colors IS NULL AND thumbed=1');

  // Either file may be new or from another library. Their ids would not match, so start thumbnails over.
  const { uid } = db.prepare('SELECT uid FROM library').get();
  if (db.prepare('SELECT uid FROM thumbs.owner').get()?.uid !== uid) {
    db.exec(`BEGIN IMMEDIATE;
      DELETE FROM thumbs.thumb; DELETE FROM thumbs.owner;
      INSERT INTO thumbs.owner SELECT uid FROM library;
      UPDATE media SET thumbed=0 WHERE thumbed=1;
      COMMIT;`);
  }
  return db;
}

/** Google names every album without a title "Untitled". Puts Google albums that share a name into one collection of that name. */
export function groupAlbums(db) {
  const google = 'a.id IN (SELECT album_id FROM google_album)';
  for (const { name, n } of db.prepare(`SELECT name, count(*) n FROM album a WHERE parent_id IS NULL AND ${google} GROUP BY name`).all()) {
    // The group of an earlier scan: same name, and it holds a Google album of that name.
    const group = db.prepare(`SELECT g.id FROM album g WHERE g.parent_id IS NULL AND g.name=? AND EXISTS (SELECT 1 FROM album a WHERE a.parent_id=g.id AND a.name=g.name AND ${google})`).get(name)?.id;
    if (n < 2 && group == null) continue;
    const id = group ?? db.prepare('INSERT INTO album(name) VALUES(?)').run(name).lastInsertRowid;
    db.prepare(`UPDATE album AS a SET parent_id=:id WHERE parent_id IS NULL AND name=:name AND id<>:id AND ${google}`).run({ id, name });
  }
}

/** Makes the library as empty as a new one, so nothing of the old one can be read from the files. */
export function emptyDb(db) {
  transaction(db, () => {
    db.exec('PRAGMA defer_foreign_keys=ON'); // any order will do, because everything goes
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'seen_text%' AND name<>'library'`).all();
    for (const { name } of tables) db.exec(`DELETE FROM main.${name}`);
    db.exec(`INSERT INTO seen_text(seen_text) VALUES('delete-all'); DELETE FROM sqlite_sequence;
      DELETE FROM thumbs.thumb; UPDATE library SET uid=lower(hex(randomblob(16))); UPDATE thumbs.owner SET uid=(SELECT uid FROM library)`);
  });
  db.exec('VACUUM main; VACUUM thumbs'); // deleted rows stay in the file until this
}

/** Runs fn in one transaction. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}
