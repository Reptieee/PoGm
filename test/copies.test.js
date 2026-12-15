import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { duplicates, exact, GROUPS, keepCopies } from '../app/server/copies.js';
import { openDb } from '../app/server/db.js';
import { movedHere, moveHere } from '../app/server/move.js';
import { organizer } from '../app/server/organize.js';
import { removeCopies, removeFiles } from '../app/server/remove.js';
import { scan } from '../app/server/scan.js';
import { volumeOf } from '../app/server/volume.js';
import { words } from '../app/server/words.js';

const tmp = mkdtempSync(join(tmpdir(), 'gallery-copies-')), open = [];
after(() => { for (const db of open) db.close(); rmSync(tmp, { recursive: true, force: true }); });

/** A picture with soft shapes, like a photo. */
const picture = (width = 800, height = 600) => sharp({ create: { width: 12, height: 9, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 }, background: 'red' } }).png().toBuffer()
  .then(b => sharp(b).resize(width, height, { kernel: 'cubic', fit: 'fill' }).jpeg({ quality: 96 }).toBuffer());
const day = 1.7e9;
function put(file, bytes, at = day) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); utimesSync(file, at, at); }

function library() {
  const dir = mkdtempSync(join(tmp, 'l-')), pics = join(dir, 'pics'), db = openDb(join(dir, 'data')), o = organizer(db);
  open.push(db); mkdirSync(pics);
  const shown = (f = {}) => { const { where, values } = o.filter({ tags: [], colors: [], ...f }); return db.prepare(`SELECT path FROM media WHERE ${where} ORDER BY path`).all(...values).map(r => r.path.split('/').slice(-2).join('/')); };
  const id = end => db.prepare('SELECT id FROM media WHERE path LIKE ?').get('%' + end)?.id;
  const files = () => readdirSync(pics, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(pics.length + 1).replaceAll('\\', '/')).sort();
  return { dir, pics, db, o, shown, id, files, on: () => volumeOf(pics).mount };
}

test('exact copies are shown once in any folder, and deleting them keeps one of each', async () => {
  const { pics, db, o, shown, id, files, on } = library(), [a, b] = [await picture(), await picture()];
  put(join(pics, 'Camera/a.jpg'), a); put(join(pics, 'Camera/b.jpg'), b);
  await scan(db, join(pics, 'Camera'));
  o.tag([id('Camera/a.jpg')], ['mine']);
  put(join(pics, 'Phone/a.jpg'), a, day + 999); put(join(pics, 'Phone/a again.jpg'), a); put(join(pics, 'Phone/c.jpg'), await picture());
  await scan(db, join(pics, 'Phone'));
  assert.deepEqual(shown(), ['Camera/a.jpg', 'Camera/b.jpg', 'Phone/c.jpg']);
  assert.deepEqual({ ...duplicates(db) }, { files: 2, bytes: 2 * a.length });
  assert.deepEqual(shown({ copies: true }), ['Camera/a.jpg', 'Phone/a again.jpg', 'Phone/a.jpg'], 'with the one that stays');
  const folders = db.prepare('SELECT id, prefix FROM folder').all(), phone = folders.find(f => f.prefix.endsWith('Phone/')).id, camera = folders.find(f => f.prefix.endsWith('Camera/')).id;
  assert.deepEqual(shown({ folder: phone }), ['Camera/a.jpg', 'Phone/c.jpg'], 'a folder still shows everything that is in it');
  db.prepare('UPDATE folder SET hidden=1 WHERE id=?').run(camera);
  assert.deepEqual(shown(), ['Camera/a.jpg', 'Phone/c.jpg'], 'the photo is also in a folder that is not hidden');
  db.prepare('UPDATE folder SET hidden=0').run();
  o.tag([id('Phone/a.jpg')], ['from-a-copy']);
  assert.deepEqual(o.tagsOf([id('Camera/a.jpg')]).map(t => t.name), ['from-a-copy', 'mine']);

  assert.equal((await removeCopies(db, [id('Camera/a.jpg'), id('Camera/b.jpg')], on)).files, 0, 'only copies can go');
  assert.equal((await removeCopies(db, [id('Phone/a.jpg')], on)).files, 1);
  const r = await removeCopies(db, null, on);
  assert.deepEqual([r.files, r.bytes, r.kept, r.failed], [1, a.length, 0, 0]);
  assert.deepEqual(files(), ['Camera/a.jpg', 'Camera/b.jpg', 'Phone/c.jpg']);
  assert.deepEqual([duplicates(db).files, shown().length, o.list().tags.map(t => t.count)], [0, 3, [1, 1]]);
});

test('never deletes the last file of a photo', async () => {
  const { pics, db, files, id, on } = library(), a = await picture();
  for (const f of ['1/a.jpg', '2/a.jpg', '3/a.jpg']) { put(join(pics, f), a); await scan(db, pics); } // the first one is shown
  assert.equal(duplicates(db).files, 2);
  // Not the same bytes after all, with the same size and time.
  const changed = Buffer.from(a); changed[changed.length - 40] ^= 1;
  put(join(pics, '2/a.jpg'), changed);
  let r = await removeCopies(db, [id('2/a.jpg')], on);
  assert.deepEqual([r.files, r.kept], [0, 1]);
  // The file that should stay was deleted outside PoGm.
  unlinkSync(join(pics, '1/a.jpg'));
  r = await removeCopies(db, null, on);
  assert.deepEqual([r.files, r.kept, files()], [0, 2, ['2/a.jpg', '3/a.jpg']]);
  assert.equal((await removeCopies(db, null, () => undefined)).away, 2);
});

test('the user picks which file stays', async () => {
  const { pics, db, o, shown, id, files, on } = library(), a = await picture(), b = await picture();
  for (const f of ['Google/a.jpg', 'Phone/a.jpg', 'Backup/a.jpg']) { put(join(pics, f), a); await scan(db, pics); } // Google's is shown
  put(join(pics, 'Google/b.jpg'), b); await scan(db, pics); put(join(pics, 'Phone/b.jpg'), b); await scan(db, pics);
  o.tag([id('Google/a.jpg')], ['mine']);
  const group = () => db.prepare(`SELECT path, ${exact('media')} extra FROM media WHERE ${GROUPS} ORDER BY path`).all().map(r => `${r.path.split('/').slice(-2).join('/')} ${r.extra}`);
  keepCopies(db, [id('Phone/a.jpg')]);
  assert.deepEqual(shown(), ['Google/b.jpg', 'Phone/a.jpg']);
  assert.deepEqual(shown({ tags: ['mine'] }), ['Phone/a.jpg'], 'the tag goes along');
  assert.deepEqual(group(), ['Backup/a.jpg 1', 'Google/a.jpg 1', 'Google/b.jpg 0', 'Phone/a.jpg 0', 'Phone/b.jpg 1']);
  keepCopies(db, [id('Phone/b.jpg'), id('Google/b.jpg')]);
  assert.deepEqual(group(), ['Backup/a.jpg 1', 'Google/a.jpg 1', 'Phone/a.jpg 0'], 'both kept: no longer a duplicate');
  await scan(db, pics);
  assert.deepEqual(shown(), ['Google/b.jpg', 'Phone/a.jpg', 'Phone/b.jpg'], 'a scan respects the choice');
  assert.equal((await removeCopies(db, null, on)).files, 2);
  assert.deepEqual(files(), ['Google/b.jpg', 'Phone/a.jpg', 'Phone/b.jpg']);
});

test('where the copies are on screen, Delete takes exactly the chosen files', async () => {
  const { pics, db, o, shown, id, files, on } = library(), a = await picture(1600, 1200), b = await picture();
  put(join(pics, 'Google/a.jpg'), a); await scan(db, pics);
  for (const f of ['Album/a.jpg', 'Trip/a.jpg']) { put(join(pics, f), a); await scan(db, pics); }
  put(join(pics, 'Small/a.jpg'), await sharp(a).resize(1000).jpeg({ quality: 70 }).toBuffer()); // a hidden smaller version
  put(join(pics, 'Google/b.jpg'), b); put(join(pics, 'Album/b.jpg'), b); await scan(db, pics);
  o.tag([id('Google/a.jpg')], ['mine']);
  const mount = () => on(), b1 = id('Album/b.jpg') ?? id('Google/b.jpg');
  assert.deepEqual(await removeFiles(db, [id('Trip/a.jpg')], mount, { dry: true, only: true }).then(r => [r.files, r.copies]), [1, 0], 'one copy, nothing else');
  await removeFiles(db, [id('Trip/a.jpg')], mount, { only: true });
  assert.deepEqual(files().filter(f => f.endsWith('a.jpg')), ['Album/a.jpg', 'Google/a.jpg', 'Small/a.jpg']);
  assert.equal((await removeFiles(db, [id('Google/a.jpg')], mount, { dry: true, only: true })).copies, 1, 'the smaller version goes along');
  await removeFiles(db, [id('Google/a.jpg')], mount, { only: true });
  assert.deepEqual(files().filter(f => f.endsWith('a.jpg')), ['Album/a.jpg'], 'the copy stays');
  assert.deepEqual(shown({ tags: ['mine'] }), ['Album/a.jpg'], 'and takes the place of the photo, tag and all');
  await removeFiles(db, [b1], mount); // elsewhere, a photo goes with all its files
  assert.deepEqual(files().filter(f => f.endsWith('b.jpg')), []);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE copy_of IS NOT NULL').get().n, 0);
});

test('one file under two names is not a copy', async () => {
  const { pics, db, files, on } = library();
  put(join(pics, 'Trip/a.jpg'), await picture());
  await scan(db, join(pics, 'Trip'));
  linkSync(join(pics, 'Trip/a.jpg'), join(pics, 'Trip/link.jpg'));
  renameSync(join(pics, 'Trip'), join(pics, 'x')); renameSync(join(pics, 'x'), join(pics, 'trip')); // same folder for Windows and macOS, not for the library
  await scan(db, join(pics, 'trip'));
  const before = files();
  const r = await removeCopies(db, null, on);
  assert.equal(r.files, 0);
  assert.equal(r.kept, process.platform === 'linux' ? 1 : 2);
  assert.deepEqual(files(), before);
});

test('a smaller version of a photo is hidden, but never counted as a duplicate', async () => {
  const { pics, db, o, shown, id } = library(), full = await picture(1600, 1200), small = await sharp(full).resize(1000).jpeg({ quality: 70 }).toBuffer();
  put(join(pics, 'Google/IMG_1.jpg'), small);
  await scan(db, pics);
  put(join(pics, 'Google/album/IMG_1.jpg'), small);
  await scan(db, pics);
  o.tag([id('Google/IMG_1.jpg')], ['trip']);
  words(db).save({ id: id('Google/IMG_1.jpg'), size: small.length, mtime: day * 1000 }, 'm', { description: 'A lighthouse.', people: ['a man'], things: ['cat'], text: '' });
  put(join(pics, 'Phone/IMG_1.jpg'), full, day + 7200); // another time zone
  // Not the same photo: a burst with another name, an edit, another day, another picture.
  put(join(pics, 'Phone/IMG_2.jpg'), await sharp(full).resize(1500).jpeg().toBuffer(), day + 1);
  const edit = await sharp(full).composite([{ input: { create: { width: 200, height: 200, channels: 3, background: 'white' } }, left: 300, top: 300 }]).jpeg().toBuffer();
  put(join(pics, 'Edited/IMG_1.jpg'), edit);
  put(join(pics, 'Old/IMG_1.jpg'), await sharp(full).resize(900).jpeg().toBuffer(), day - 9e6);
  put(join(pics, 'Other/IMG_1.jpg'), await picture());
  const want = ['Edited/IMG_1.jpg', 'Old/IMG_1.jpg', 'Other/IMG_1.jpg', 'Phone/IMG_1.jpg', 'Phone/IMG_2.jpg'];
  for (let i = 0; i < 2; i++) { await scan(db, pics); assert.deepEqual(shown(), want); } // and it stays that way
  assert.deepEqual(shown({ tags: ['trip'] }), ['Phone/IMG_1.jpg'], 'the larger one has the tag now');
  assert.deepEqual([shown({ shows: 'lighthouse' }), shown({ shows: 'human' }), shown({ found: ['cat'] })], Array(3).fill(['Phone/IMG_1.jpg']), 'and needs no second reading');
  assert.deepEqual(shown({ copies: true }), ['Google/IMG_1.jpg', 'album/IMG_1.jpg'], 'only the two small ones are the same file, so the larger one is not offered');
  unlinkSync(join(pics, 'Phone/IMG_1.jpg'));
  await scan(db, pics);
  assert.ok(shown().includes('Google/IMG_1.jpg'), 'the small one is back');
  assert.deepEqual(shown({ tags: ['trip'] }), ['Google/IMG_1.jpg']);
});

test('a library that moved to another drive with its photos keeps everything', async () => {
  const { pics, db, o, shown, id } = library(), here = volumeOf(pics), away = () => undefined;
  for (const n of ['a', 'b', 'c']) put(join(pics, `one/${n}.jpg`), await picture());
  put(join(pics, 'two/d.jpg'), await picture());
  await scan(db, pics);
  o.tag([id('a.jpg')], ['mine']);
  const other = key => { db.prepare('UPDATE volume_key SET key=?').run(key); db.exec(`UPDATE volume SET mount='Q:\\'`); }; // as if it was made on another drive
  const family = here.key.split(':')[0];
  assert.deepEqual(await movedHere(db, here, null, away), [], 'it is this drive');
  other(family + ':old');
  assert.deepEqual(await movedHere(db, here, null, () => 'Q:\\'), [], 'the other drive is connected, so both exist');
  const [old] = await movedHere(db, here, family + ':old', () => 'Q:\\');
  assert.ok(old, 'but a copied library asks, also while the old stick is still connected');
  assert.deepEqual(await movedHere(db, { ...here, mount: join(tmp, 'nothing here') }, family + ':old', away), [], 'the photos are not on this drive');

  // The user did not answer, and scanned a folder here first.
  await scan(db, join(pics, 'one'));
  o.tag([db.prepare(`SELECT max(id) id FROM media WHERE path LIKE '%b.jpg'`).get().id], ['new']);
  assert.equal(shown().length, 7, 'everything twice');
  assert.deepEqual(await movedHere(db, here, null, away), [], 'two drives with the same photos look like a backup');
  moveHere(db, old, here);
  assert.deepEqual(shown(), ['one/a.jpg', 'one/b.jpg', 'one/c.jpg', 'two/d.jpg']);
  assert.deepEqual([shown({ tags: ['mine'] }), shown({ tags: ['new'] })], [['one/a.jpg'], ['one/b.jpg']]);
  const c = await scan(db, pics), n = t => db.prepare(`SELECT count(*) n FROM ${t}`).get().n;
  assert.deepEqual([c.unchanged, c.indexed, c.missing, n('volume'), n('volume_key'), n('folder'), n('thumbs.thumb')], [4, 0, 0, 1, 1, 1, 4]);
});
