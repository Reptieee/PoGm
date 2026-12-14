import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { openDb } from '../app/server/db.js';
import { organizer } from '../app/server/organize.js';
import { removeFiles } from '../app/server/remove.js';
import { scan } from '../app/server/scan.js';
import { volumeOf } from '../app/server/volume.js';
import { words } from '../app/server/words.js';

const tmp = mkdtempSync(join(tmpdir(), 'gallery-remove-')), open = [];
after(() => { for (const db of open) db.close(); rmSync(tmp, { recursive: true, force: true }); });
let n = 0;
async function library(...files) {
  const dir = join(tmp, String(n++)), db = openDb(join(dir, 'data')), pics = join(dir, 'pics');
  open.push(db);
  for (const f of files) { mkdirSync(dirname(join(pics, f)), { recursive: true }); writeFileSync(join(pics, f), await sharp({ create: { width: 60 + n++ * 3, height: 50, channels: 3, background: 'red' } }).png().toBuffer()); }
  await scan(db, pics);
  const { mount } = volumeOf(pics), left = () => readdirSync(pics, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort();
  return { db, pics, left, on: () => mount, o: organizer(db), id: name => db.prepare('SELECT id FROM media WHERE path LIKE ?').get('%/' + name)?.id, count: t => db.prepare(`SELECT count(*) n FROM ${t}`).get().n };
}

test('deletes exactly the chosen files, and everything PoGm knew about them', async () => {
  const { db, left, on, o, id, count, pics } = await library('a.png', 'b.png', 'sub/c.png');
  const a = id('a.png'), w = words(db);
  o.tag([a], ['gone']); o.tag([a, id('b.png')], ['both']);
  for (const x of ['a.png', 'b.png']) w.save({ id: id(x), size: 1, mtime: 1 }, 'm', { description: 'A lighthouse.', things: [], text: '' });
  const plan = await removeFiles(db, [a], on, { dry: true });
  assert.deepEqual([plan.files, plan.name, plan.copies], [1, 'a.png', 0]);
  assert.deepEqual([left(), count('media')], [['a.png', 'b.png', 'c.png'], 3], 'asking deletes nothing');
  assert.equal((await removeFiles(db, [a, 9999], on)).files, 1);
  assert.deepEqual([left(), count('media'), count('thumbs.thumb'), count('seen')], [['b.png', 'c.png'], 2, 2, 1]);
  assert.deepEqual(o.list().tags.map(t => t.name), ['both']);
  assert.equal(db.prepare(`SELECT count(*) n FROM seen_text WHERE seen_text MATCH 'lighthouse'`).get().n, 1);
  const again = await scan(db, pics);
  assert.deepEqual([again.unchanged, again.missing], [2, 0]);
});

test('leaves a file alone if it is not the one PoGm showed, or the drive is away', async () => {
  const { db, pics, left, on, id, count } = await library('a.png', 'b.png');
  const other = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'blue' } }).png().toBuffer();
  writeFileSync(join(pics, 'a.png'), other);
  const r = await removeFiles(db, [id('a.png')], on);
  assert.deepEqual([r.files, r.changed, left(), count('media')], [0, 1, ['a.png', 'b.png'], 2]);
  const away = await removeFiles(db, [id('b.png')], () => undefined);
  assert.deepEqual([away.files, away.away, left(), count('media')], [0, 1, ['a.png', 'b.png'], 2]);
});

test('deletes the hidden copies of a Google backup too, so the photo does not come back', async () => {
  const { db, pics, left, on, o, count } = await library('Google Photos/Photos from 2020/keep.png', 'Google Photos/Photos from 2020/x.png');
  const g = join(pics, 'Google Photos'), json = JSON.stringify({ photoTakenTime: { timestamp: '1590000000' } });
  mkdirSync(join(g, 'Trip'));
  copyFileSync(join(g, 'Photos from 2020/x.png'), join(g, 'Trip/x.png'));
  for (const d of ['Photos from 2020', 'Trip']) writeFileSync(join(g, d, 'x.png.json'), json);
  writeFileSync(join(g, 'Trip/metadata.json'), JSON.stringify({ title: 'Trip' }));
  assert.equal((await scan(db, pics)).copies, 1);
  const shown = db.prepare(`SELECT id FROM media WHERE path LIKE '%x.png' AND copy_of IS NULL`).get().id;
  const r = await removeFiles(db, [shown], on);
  assert.deepEqual([r.files, r.copies, left().filter(f => f.endsWith('.png'))], [2, 1, ['keep.png']]);
  await scan(db, pics);
  assert.deepEqual([count('media'), o.list().albums[0].count], [1, 0]);
});

test('a copy that could not be deleted shows up again', async () => {
  const { db, on, id } = await library('a.png', 'b.png');
  db.prepare('UPDATE media SET copy_of=?, size=size+1 WHERE id=?').run(id('a.png'), id('b.png')); // looks changed, so it is skipped
  const r = await removeFiles(db, [id('a.png')], on);
  assert.deepEqual([r.files, r.changed, db.prepare('SELECT copy_of FROM media').get().copy_of], [1, 1, null]);
});
