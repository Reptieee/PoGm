import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { colorTest, palette, readPalette } from '../app/server/color.js';
import { openDb } from '../app/server/db.js';
import { organizer, tagName } from '../app/server/organize.js';
import { scan } from '../app/server/scan.js';

const tmp = mkdtempSync(join(tmpdir(), 'pogm-organize-')), open = [];
after(() => { for (const db of open) db.close(); rmSync(tmp, { recursive: true, force: true }); });
let n = 0;
async function library(...names) {
  const dir = join(tmp, String(n++)), pics = join(dir, 'pics');
  mkdirSync(pics, { recursive: true });
  // Every picture differs, so each file has its own size.
  for (const [i, name] of names.entries()) {
    writeFileSync(join(pics, name), await sharp({ create: { width: 200 + i * 40, height: 150, channels: 3, background: 'red', noise: { type: 'gaussian', mean: 120, sigma: 20 } } }).jpeg().toBuffer());
    const t = new Date(Date.UTC(2024, 0, 1 + i));
    utimesSync(join(pics, name), t, t);
  }
  const db = openDb(join(dir, 'data'));
  open.push(db);
  await scan(db, pics);
  const id = name => db.prepare("SELECT id FROM media WHERE path LIKE '%/' || ?").get(name)?.id;
  const tags = name => organizer(db).tagsOf([id(name)]).map(t => t.name);
  const find = f => { const { where, values } = organizer(db).filter({ tags: [], colors: [], ...f }); return db.prepare(`SELECT path FROM media WHERE ${where} ORDER BY path`).all(...values).map(r => r.path.split('/').at(-1)); };
  return { db, pics, id, tags, find, o: organizer(db) };
}

test('tag names are cleaned', () => {
  assert.deepEqual(['#Sunset', ' Summer Trip! ', 'Été', '東京', 'a#b', '--', '🙂', 'snake_case-1'].map(tagName),
    ['sunset', 'summer-trip', 'été', '東京', 'ab', '', '', 'snake_case-1']);
});

test('tags: add in bulk, combine, remove, drop unused', async () => {
  const { o, id, find, tags } = await library('a.jpg', 'b.jpg', 'c.jpg');
  o.tag([id('a.jpg'), id('b.jpg'), 99999], ['#Beach', 'beach', 'Sun set']);
  o.tag([id('b.jpg'), id('c.jpg')], ['dog']);
  assert.deepEqual(o.list().tags.map(t => [t.name, t.count]), [['beach', 2], ['dog', 2], ['sun-set', 2]]);
  assert.deepEqual(find({ tags: ['beach'] }), ['a.jpg', 'b.jpg']);
  assert.deepEqual(find({ tags: ['beach', 'dog'] }), ['b.jpg'], 'all tags must match');
  o.tag([id('a.jpg'), id('b.jpg')], [], ['beach']);
  assert.deepEqual(tags('a.jpg'), ['sun-set']);
  assert.ok(!o.list().tags.some(t => t.name === 'beach'));
});

test('renaming a tag to an existing one merges them, and deleting one leaves the rest', async () => {
  const { o, id, find, tags } = await library('a.jpg', 'b.jpg');
  o.tag([id('a.jpg')], ['cat', 'cats']);
  o.tag([id('b.jpg')], ['cats', 'sun']);
  o.changeTag('cats', 'cat');
  o.changeTag('sun', 'sun');
  assert.deepEqual([tags('a.jpg'), tags('b.jpg')], [['cat'], ['cat', 'sun']]);
  o.changeTag('cat');
  o.changeTag('nothing', 'x');
  assert.deepEqual(o.list().tags.map(t => t.name), ['sun']);
  assert.deepEqual(find({}), ['a.jpg', 'b.jpg']);
});

test('collections nest, refuse loops, and deleting one keeps the photos', async () => {
  const { db, o, id, find } = await library('a.jpg', 'b.jpg', 'c.jpg');
  const trips = o.saveAlbum({ name: 'Trips' }), iceland = o.saveAlbum({ name: 'Iceland', parent: trips }), day1 = o.saveAlbum({ name: 'Day 1', parent: iceland });
  o.albumItems(iceland, [id('a.jpg'), id('b.jpg')]);
  o.albumItems(day1, [id('b.jpg'), id('c.jpg'), 99999]);
  assert.deepEqual(find({ album: trips }), ['a.jpg', 'b.jpg', 'c.jpg'], 'shows what is nested inside');
  assert.equal(o.list().albums.find(a => a.id === trips).count, 3, 'counts each photo once');
  assert.equal(o.saveAlbum({ id: trips, name: 'Trips', parent: day1 }), null, 'a loop');
  assert.equal(o.saveAlbum({ id: trips, name: 'Trips', parent: trips }), null, 'into itself');
  assert.equal(o.saveAlbum({ name: 'x', parent: 999 }), null);
  o.albumItems(iceland, [id('b.jpg')], true);
  assert.deepEqual(find({ album: trips }), ['a.jpg', 'c.jpg'], 'also removed from the nested one');
  o.saveAlbum({ id: day1, name: 'First day', parent: null });
  assert.deepEqual(find({ album: day1 }), ['c.jpg']);
  o.deleteAlbum(trips);
  assert.deepEqual(o.list().albums.map(a => a.name), ['First day']);
  assert.equal(db.prepare('SELECT count(*) n FROM media').get().n, 3);
});

test('tags and collections follow a moved or renamed file, not a copy', async () => {
  const { db, o, pics, id, tags, find } = await library('a.jpg', 'b.jpg', 'c.jpg');
  const before = id('a.jpg'), album = o.saveAlbum({ name: 'Best' });
  o.tag([id('a.jpg')], ['keep']);
  o.tag([id('b.jpg')], ['other']);
  o.albumItems(album, [id('a.jpg')]);
  mkdirSync(join(pics, 'sorted'));
  renameSync(join(pics, 'a.jpg'), join(pics, 'sorted/renamed.jpg'));
  copyFileSync(join(pics, 'b.jpg'), join(pics, 'sorted/copy.jpg'));
  const { mtime } = statSync(join(pics, 'b.jpg'));
  utimesSync(join(pics, 'sorted/copy.jpg'), mtime, mtime);
  const c = await scan(db, join(pics, 'sorted')); // only the new place is scanned
  assert.equal(c.moved, 1);
  assert.equal(id('renamed.jpg'), before);
  assert.deepEqual(tags('renamed.jpg'), ['keep']);
  assert.deepEqual(find({ album }), ['renamed.jpg']);
  assert.equal(db.prepare('SELECT count(*) n FROM media_tag WHERE media_id=?').get(id('copy.jpg')).n, 0);
  assert.deepEqual(tags('b.jpg'), ['other']);
  const whole = await scan(db, pics);
  assert.deepEqual([whole.missing, whole.moved, whole.unchanged], [0, 0, 4]);
});

test('tags survive a deleted file that comes back, and an edited file', async () => {
  const { db, o, pics, id, tags, find } = await library('a.jpg', 'b.jpg');
  o.tag([id('a.jpg'), id('b.jpg')], ['x']);
  renameSync(join(pics, 'a.jpg'), join(tmp, 'away.jpg'));
  writeFileSync(join(pics, 'b.jpg'), await sharp({ create: { width: 500, height: 90, channels: 3, background: 'blue' } }).jpeg().toBuffer());
  await scan(db, pics);
  assert.deepEqual(find({ tags: ['x'] }), ['b.jpg']);
  renameSync(join(tmp, 'away.jpg'), join(pics, 'a.jpg'));
  await scan(db, pics);
  assert.deepEqual([tags('a.jpg'), tags('b.jpg')], [['x'], ['x']]);
});

test('name search treats special characters as plain text', async () => {
  const { find } = await library("50%_off.jpg", "it's.jpg", 'IMG_1.jpg');
  assert.deepEqual(find({ name: '%_' }), ['50%_off.jpg']);
  assert.deepEqual(find({ name: "it's" }), ["it's.jpg"]);
  assert.deepEqual(find({ name: 'img' }), ['IMG_1.jpg']);
  assert.deepEqual(find({ name: '\\' }), []);
});

test('an older library gets its colours from saved thumbnails', async () => {
  const { db, pics } = await library('a.jpg');
  db.exec('UPDATE media SET colors=NULL');
  const c = await scan(db, pics);
  assert.equal(c.indexed, 0, 'no original was read again');
  assert.ok(db.prepare('SELECT colors FROM media').get().colors.length >= 4);
});

const SWATCH = { red: '#d93a3a', orange: '#e86f1f', yellow: '#f2cf45', green: '#4f9a4b', teal: '#2f9c95', blue: '#3b78d8', purple: '#7d4fc0', pink: '#ee8db2', brown: '#80552f', black: '#151515', grey: '#8c8c8c', white: '#f5f5f5' };
const flat = (color, spot) => {
  const img = sharp({ create: { width: 300, height: 200, channels: 3, background: color } });
  return (spot ? img.composite([{ input: { create: { width: 80, height: 60, channels: 3, background: spot } }, left: 40, top: 50 }]) : img).png().toBuffer();
};

test('colour search finds what a person would call that colour', async () => {
  const cases = {
    '#b3202a': 'red', '#8f1d1d': 'red', '#ff0000': 'red', '#f28c28': 'orange', '#ffd500': 'yellow', '#2e6b34': 'green', '#7ab86a': 'green',
    '#1f4fa3': 'blue', '#6fa8ff': 'blue', '#5a2d91': 'purple', '#ffb6cf': 'pink', '#6b4423': 'brown', '#000000': 'black', '#808080': 'grey', '#ffffff': 'white',
  };
  for (const [hex, want] of Object.entries(cases)) {
    const p = await palette(await flat(hex));
    assert.equal(colorTest(SWATCH[want])(p), 1, `${hex} should be ${want}`);
    for (const far of { red: ['green', 'blue', 'white', 'yellow'], orange: ['blue', 'green', 'grey'], yellow: ['red', 'blue', 'white'], green: ['red', 'blue', 'grey'], blue: ['red', 'green', 'yellow', 'grey'],
      purple: ['green', 'yellow', 'black'], pink: ['green', 'blue', 'white'], brown: ['blue', 'green', 'grey'], black: ['white', 'grey', 'blue'], grey: ['white', 'black', 'red'], white: ['black', 'grey', 'yellow'] }[want]) {
      assert.equal(colorTest(SWATCH[far])(p), 0, `${hex} should not be ${far}`);
    }
  }
});

test('a small spot of colour counts, and the palette adds up', async () => {
  const p = await palette(await flat('#2e6b34', '#d02020'));
  assert.equal(colorTest(SWATCH.red)(p), 1);
  assert.equal(colorTest(SWATCH.green)(p), 1);
  const colors = readPalette(p);
  assert.ok(colors.slice(2).every(c => c.share <= 1), JSON.stringify(colors)); // only the blurred edge of the spot
  assert.ok(Math.abs(colors[0].share - 92) <= 3 && Math.abs(colors[0].share + colors[1].share - 100) <= 3, JSON.stringify(colors));
  assert.deepEqual(readPalette(null), []);
  assert.equal(colorTest('#ff0000')(null), 0);
});

test('colour in shadow keeps its name, and shadow does not become colour', async () => {
  // Measured from a game render: an orange suit, dark corridor and white hair.
  const scene = (...spots) => sharp({ create: { width: 300, height: 200, channels: 3, background: '#15191c' } })
    .composite(spots.map(([background, width, height, left, top]) => ({ input: { create: { width, height, channels: 3, background } }, left, top }))).png().toBuffer();
  const dark = await palette(await scene(['#431506', 60, 70, 200, 100], ['#683820', 30, 40, 220, 60], ['#444748', 90, 60, 100, 0], ['#e9e5e0', 50, 40, 20, 60]));
  for (const [name, want] of Object.entries({ orange: 1, white: 1, black: 1, red: 0, yellow: 0, blue: 0, green: 0 })) assert.equal(colorTest(SWATCH[name])(dark), want, name);
  const red = await palette(await scene(['#4a1211', 80, 80, 200, 100]));
  assert.deepEqual([colorTest(SWATCH.red)(red), colorTest(SWATCH.orange)(red)], [1, 0]);
});
