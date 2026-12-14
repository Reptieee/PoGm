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
  assert.match(plan.map(p => p.detail).join(), /COVERING INDEX media_shown/);
});
