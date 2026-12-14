import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { openDb } from '../app/server/db.js';
import { sidecar } from '../app/server/google.js';
import { fallbackTaken } from '../app/server/media.js';
import { organizer } from '../app/server/organize.js';
import { scan } from '../app/server/scan.js';
import { words } from '../app/server/words.js';

const tmp = mkdtempSync(join(tmpdir(), 'gallery-google-')), open = [];
after(() => { for (const db of open) db.close(); rmSync(tmp, { recursive: true, force: true }); });

test('finds the JSON of a photo, also when Google changed the name', () => {
  const long = 'a-very-long-screenshot-name-2019-05-04-at-12.30.45.jpg';
  for (const [photo, json] of [
    ['IMG_1.jpg', 'IMG_1.jpg.supplemental-metadata.json'], ['IMG_1.jpg', 'IMG_1.jpg.json'], ['IMG_1.JPG', 'IMG_1.jpg.supplemental-me.json'],
    ['IMG_1(2).jpg', 'IMG_1.jpg(2).json'], ['IMG_1(2).jpg', 'IMG_1.jpg.supplemental-metadata(2).json'], ['photo (1).jpg', 'photo (1).jpg.supplemental-metadata.json'],
    ['IMG_1-edited.jpg', 'IMG_1.jpg.supplemental-metadata.json'], ['IMG_1-modifié(2).jpg', 'IMG_1.jpg.supplemental-metadata(2).json'],
    [long, long.slice(0, 46) + '.json'], ['IMG_1.MP4', 'IMG_1.HEIC.supplemental-metadata.json'], ['scan.jpg', 'scan.json'],
  ]) assert.equal(sidecar(photo, new Map([[json.toLowerCase(), json]])), json, photo);
  for (const [photo, json] of [['IMG_1.jpg', 'IMG_10.jpg.json'], ['IMG_1(2).jpg', 'IMG_1.jpg.supplemental-metadata.json'], ['IMG_1.jpg', 'IMG_1.jpg(2).json'], ['IMG_1.jpg', 'metadata.json'], ['noextension', 'x.json']]) {
    assert.equal(sidecar(photo, new Map([[json.toLowerCase(), json]])), undefined, `${photo} is not ${json}`);
  }
});

const noise = {};
/** Each name gets its own picture, and the same picture every time. */
async function photo(file, look = file, date) {
  mkdirSync(dirname(file), { recursive: true });
  noise[look] ??= await sharp({ create: { width: 90, height: 60, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 }, background: 'red' } }).png().toBuffer();
  const img = sharp(noise[look]);
  writeFileSync(file, await (date ? img.withExif({ IFD2: { DateTimeOriginal: date } }) : img).png().toBuffer());
  utimesSync(file, 1.79e9, 1.79e9); // the day the ZIP was unpacked
}
const json = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
const utc = text => Date.parse(text + 'Z') / 1000;
const took = text => ({ title: 'x', photoTakenTime: { timestamp: String(utc(text)) } });

async function backup() {
  const root = mkdtempSync(join(tmp, 'b-')), one = join(root, 'takeout-001/Takeout/Google Photos'), two = join(root, 'takeout-002/Takeout/Google Photos');
  const year = join(one, 'Photos from 2019');
  await photo(join(year, 'chat.png'), 'chat');
  await photo(join(year, 'beach.png'), 'beach', '2019:07:01 14:00:00');
  await photo(join(year, 'scanned.png'), 'scanned', '2024:01:01 09:00:00');
  await photo(join(year, 'lonely.png'), 'lonely');
  json(join(two, 'Photos from 2019/chat.png.supplemental-metadata.json'), took('2019-03-02T10:00:00')); // in the other ZIP
  json(join(year, 'beach.png.supplemental-metadata.json'), took('2019-07-01T12:00:00'));
  json(join(year, 'scanned.png.supplemental-metadata.json'), took('1994-08-20T12:00:00')); // the user corrected the date
  json(join(year, 'metadata.json'), { title: 'Photos from 2019' });
  await photo(join(one, 'Zomer/beach.png'), 'beach', '2019:07:01 14:00:00');
  json(join(one, 'Zomer/beach.png.supplemental-metadata.json'), took('2019-07-01T12:00:00'));
  json(join(two, 'Zomer/metagegevens.json'), { title: 'Zomer 2019!', description: '', access: 'protected' });
  const data = mkdtempSync(join(tmp, 'd-')), db = openDb(data), o = organizer(db);
  open.push(db);
  const all = () => db.prepare('SELECT * FROM media ORDER BY id').all(), one_ = end => all().find(r => r.path.endsWith(end));
  const shown = (f = {}) => { const { where, values } = o.filter({ tags: [], colors: [], ...f }); return db.prepare(`SELECT path FROM media WHERE ${where} ORDER BY path`).all(...values).map(r => r.path.split('/').slice(-2).join('/')); };
  return { root, year, one, two, db, o, at: one_, shown, data };
}

test('uses the dates, albums and copies of a backup in two ZIP folders', async () => {
  const { root, db, o, at, shown } = await backup();
  const c = await scan(db, root);
  assert.deepEqual([c.indexed, c.albums, c.copies], [5, 1, 1]);
  assert.equal(at('chat.png').taken, fallbackTaken(utc('2019-03-02T10:00:00') * 1000), 'no date of its own');
  assert.equal(new Date(at('2019/beach.png').taken).toISOString(), '2019-07-01T14:00:00.000Z', 'the camera knows the local time');
  assert.equal(at('scanned.png').taken, fallbackTaken(utc('1994-08-20T12:00:00') * 1000), 'corrected in Google Photos');
  assert.equal(at('lonely.png').taken, fallbackTaken(1.79e12), 'no JSON');
  assert.deepEqual(shown(), ['Photos from 2019/chat.png', 'Photos from 2019/lonely.png', 'Photos from 2019/scanned.png', at('2019/beach.png').copy_of ? 'Zomer/beach.png' : 'Photos from 2019/beach.png'].sort());
  assert.equal(words(db).left(), 4, 'Qwen reads a photo once');
  const { albums } = o.list();
  assert.deepEqual(albums.map(a => [a.name, a.count]), [['Zomer 2019!', 1]]);
  assert.equal(shown({ album: albums[0].id }).length, 1);
  const before = JSON.stringify(db.prepare('SELECT * FROM media').all());
  const again = await scan(db, root);
  assert.deepEqual([again.unchanged, again.albums, again.copies], [5, 0, 1]);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM media').all()), before, 'nothing changes the second time');
});

test('a later ZIP fills gaps, and changes by the user stay', async () => {
  const { root, year, one, two, db, o, at, shown } = await backup();
  await scan(db, root);
  const [album] = o.list().albums, beach = db.prepare('SELECT id FROM media WHERE path LIKE ? AND copy_of IS NULL').get('%beach.png').id;
  o.tag([beach], ['sea']);
  o.saveAlbum({ id: album.id, name: 'Summer', parent: null });
  json(join(two, 'Photos from 2019/lonely.png.json'), took('2019-11-11T11:00:00'));
  await photo(join(two, 'Zomer/new.png'), 'new');
  json(join(two, 'Zomer/new.png.json'), took('2019-07-03T11:00:00'));
  await scan(db, root);
  assert.equal(at('lonely.png').taken, fallbackTaken(utc('2019-11-11T11:00:00') * 1000));
  assert.deepEqual(o.list().albums.map(a => [a.name, a.count]), [['Summer', 2]]);

  // Deleting the photo that is shown brings back its copy, with the tags.
  const path = db.prepare('SELECT path FROM media WHERE id=?').get(beach).path, inAlbum = path.includes('Zomer');
  const file = join(inAlbum ? join(one, 'Zomer') : year, 'beach.png');
  renameSync(file, file + '.away');
  await scan(db, root);
  assert.equal(shown({ tags: ['sea'] }).length, 1);
  assert.notEqual(shown({ tags: ['sea'] })[0], path.split('/').slice(-2).join('/'));
  assert.equal(o.list().albums[0].count, 2);
  renameSync(file + '.away', file);
  assert.equal((await scan(db, root)).copies, 1);
  assert.deepEqual([shown({ tags: ['sea'] }).length, o.list().albums[0].count, o.list().tags[0].count], [1, 2, 1]);

  o.deleteAlbum(album.id);
  await photo(join(two, 'Zomer/late.png'), 'late');
  await scan(db, root);
  assert.deepEqual(o.list().albums, [], 'a deleted collection does not come back');
});

test('a photo moved out of the backup keeps its date', async () => {
  const { root, year, db, at } = await backup();
  await scan(db, root);
  mkdirSync(join(root, 'sorted'));
  renameSync(join(year, 'chat.png'), join(root, 'sorted/chat.png'));
  assert.equal((await scan(db, root)).moved, 1);
  assert.equal(at('sorted/chat.png').taken, fallbackTaken(utc('2019-03-02T10:00:00') * 1000));
});

test('leaves ordinary folders alone', async () => {
  const root = mkdtempSync(join(tmp, 'p-')), db = openDb(mkdtempSync(join(tmp, 'd-')));
  open.push(db);
  await photo(join(root, 'set/a.png'), 'a');
  copyFileSync(join(root, 'set/a.png'), join(root, 'set/b.png'));
  json(join(root, 'set/a.json'), { title: 'Labels', photoTakenTime: 'soon' });
  json(join(root, 'set/info.json'), { title: 'My data' });
  writeFileSync(join(root, 'set/b.json'), '{ broken');
  const c = await scan(db, root);
  assert.deepEqual([c.indexed, c.albums, c.copies], [2, 0, 0]);
  assert.equal(db.prepare('SELECT count(*) n FROM media WHERE google IS NULL AND copy_of IS NULL').get().n, 2);
});

test('the timeline is read from its index alone', () => {
  const db = openDb(mkdtempSync(join(tmp, 'd-'))); // else a stick must jump to every row
  open.push(db);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id, taken, width, height, kind, duration, thumbed, size FROM media WHERE ${organizer(db).filter({ tags: [], colors: [] }).where} ORDER BY taken DESC, id DESC`).all();
  assert.match(plan.map(p => p.detail).join(), /COVERING INDEX media_view/);
});

test('places come from the photo itself or from Google, also for a library from before that', async () => {
  const { root, year, db, o, at, data } = await backup();
  const where = (latitude, longitude) => ({ geoData: { latitude, longitude, altitude: 0 } });
  json(join(year, 'beach.png.supplemental-metadata.json'), { ...took('2019-07-01T12:00:00'), ...where(61.2, -149.9) });
  json(join(year, 'scanned.png.supplemental-metadata.json'), { ...took('1994-08-20T12:00:00'), geoData: 'broken', geoDataExif: { latitude: null } });
  await scan(db, root);
  assert.equal(at('2019/beach.png').place, 'US|Alaska|Anchorage');
  assert.deepEqual([at('scanned.png').place, at('lonely.png').place], ['', null], 'Google knows none, and no JSON yet');
  const taken = db.prepare('SELECT id, taken, google FROM media ORDER BY id').all();
  db.exec('UPDATE media SET place=NULL'); // as after an update of PoGm
  const again = await scan(db, root);
  assert.equal(again.indexed, 0);
  assert.equal(at('2019/beach.png').place, 'US|Alaska|Anchorage');
  assert.deepEqual(db.prepare('SELECT id, taken, google FROM media ORDER BY id').all(), taken, 'dates stay');
  const count = place => { const { where, values } = o.filter({ tags: [], colors: [], place }); return db.prepare(`SELECT count(*) n FROM media WHERE ${where}`).get(...values).n; };
  const beach = at('2019/beach.png').copy_of ? 0 : 1; // either copy may be the one that is shown
  assert.deepEqual(['US', 'US|Alaska', 'US|Alaska|Anchorage', 'US|Al', 'DE'].map(count), [beach, beach, beach, 0, 0]);
  assert.ok(data);
});

test('albums with the same name share one collection, also after an update and a later ZIP', async () => {
  const { root, one, db, o, data } = await backup();
  for (const n of [1, 2, 3]) { await photo(join(one, `Untitled(${n})/u${n}.png`), `u${n}`); json(join(one, `Untitled(${n})/u${n}.png.json`), took(`2020-0${n}-01T10:00:00`)); json(join(one, `Untitled(${n})/metadata.json`), { title: 'Untitled' }); }
  await scan(db, root);
  const tree = (o_ = o) => o_.list().albums.map(a => [a.name, a.parent === null ? 'top' : 'inside', a.count]);
  const want = [['Untitled', 'top', 3], ['Untitled', 'inside', 1], ['Untitled', 'inside', 1], ['Untitled', 'inside', 1], ['Zomer 2019!', 'top', 1]];
  const sorted = list => list.sort((a, b) => a[0].localeCompare(b[0]) || b[1].localeCompare(a[1]));
  assert.deepEqual(sorted(tree()), want);

  const top = o.list().albums.find(a => a.name === 'Untitled' && a.parent === null).id;
  db.exec(`UPDATE album SET parent_id=NULL; DELETE FROM album WHERE id=${top}; UPDATE media SET shot=0; PRAGMA user_version=1`); // a library from before this version
  const later = openDb(data);
  open.push(later);
  assert.deepEqual(sorted(tree(organizer(later))), want);

  await photo(join(one, 'Untitled(4)/u4.png'), 'u4'); json(join(one, 'Untitled(4)/u4.png.json'), took('2020-04-01T10:00:00')); json(join(one, 'Untitled(4)/metadata.json'), { title: 'Untitled' });
  await scan(db, root);
  assert.deepEqual(tree().filter(a => a[1] === 'top').map(a => a[2]).sort(), [1, 4], 'the fourth joins the group');
});

test('moving all photos of a collection into another keeps every photo, and later ones follow', async () => {
  const { root, one, db, o } = await backup();
  await scan(db, root);
  const zomer = o.list().albums[0].id, inside = o.saveAlbum({ name: 'Inside', parent: zomer }), to = o.saveAlbum({ name: 'All', parent: null });
  const ids = db.prepare('SELECT id FROM media WHERE copy_of IS NULL ORDER BY id').all().map(r => r.id);
  o.albumItems(inside, ids.slice(0, 2)); o.albumItems(to, ids.slice(1, 3));
  assert.equal(o.mergeAlbums([zomer], inside), false, 'not into itself');
  assert.equal(o.mergeAlbums([zomer], 999), false);
  const every = new Set([...o.list().albums.find(a => a.id === zomer) && db.prepare('SELECT DISTINCT media_id id FROM album_media').all().map(r => r.id)]);
  assert.equal(o.mergeAlbums([zomer], to), true);
  assert.deepEqual(o.list().albums.map(a => [a.name, a.count]), [['All', every.size]]);
  await photo(join(one, 'Zomer/late.png'), 'late');
  json(join(one, 'Zomer/late.png.json'), took('2019-07-02T12:00:00'));
  await scan(db, root);
  assert.deepEqual(o.list().albums.map(a => [a.name, a.count]), [['All', every.size + 1]], 'a later photo of that album');
});
