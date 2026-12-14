import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { openDb } from '../app/server/db.js';
import { exifTime } from '../app/server/media.js';
import { sameTime, scan } from '../app/server/scan.js';
import { linuxKey, macKey, volumeId, volumeOf } from '../app/server/volume.js';

const tmp = mkdtempSync(join(tmpdir(), 'gallery-'));
const open = [];
after(() => {
  for (const db of open) if (db.isOpen) db.close();
  rmSync(tmp, { recursive: true, force: true });
});
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

let n = 0;
function setup() {
  const dir = join(tmp, String(n++)), pics = join(dir, 'pics');
  mkdirSync(pics, { recursive: true });
  const data = join(dir, 'data'), db = openDb(data);
  open.push(db);
  return { pics, data, db };
}
async function photo(file, { w = 300, h = 200, color = 'red', exif, format = 'jpeg' } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let img = sharp({ create: { width: w, height: h, channels: 3, background: color } });
  if (exif) img = img.withExif(exif);
  writeFileSync(file, await img.toFormat(format).toBuffer());
}
/** sharp cannot write EXIF into TIFF, so append a copy of the tag table with a date added. */
function tiffWithDate(tiff, date) {
  const at = tiff.readUInt32LE(4), count = tiff.readUInt16LE(at), end = tiff.length + (tiff.length & 1);
  const add = Buffer.alloc(2 + (count + 1) * 12 + 4 + 2 + 12 + 4 + 20);
  const exifAt = 2 + (count + 1) * 12 + 4, last = 2 + count * 12;
  tiff.copy(add, 2, at + 2, at + 2 + count * 12);
  add.writeUInt16LE(count + 1, 0);
  add.writeUInt16LE(0x8769, last); add.writeUInt16LE(4, last + 2); add.writeUInt32LE(1, last + 4); add.writeUInt32LE(end + exifAt, last + 8);
  add.writeUInt16LE(1, exifAt);
  add.writeUInt16LE(0x9003, exifAt + 2); add.writeUInt16LE(2, exifAt + 4); add.writeUInt32LE(20, exifAt + 6); add.writeUInt32LE(end + exifAt + 18, exifAt + 10);
  add.write(date + '\0', exifAt + 18, 'latin1');
  const out = Buffer.concat([tiff, Buffer.alloc(end - tiff.length), add]);
  out.writeUInt32LE(end, 4);
  return out;
}
const rows = db => db.prepare('SELECT * FROM media ORDER BY path').all().map(r => ({ ...r, name: r.path.split('/').at(-1) }));
const row = (db, name) => rows(db).find(r => r.name === name);
const thumbs = db => db.prepare('SELECT count(*) n FROM thumbs.thumb').get().n;
const fingerprint = dir => readdirSync(dir, { recursive: true }).map(f => join(dir, f)).filter(f => statSync(f).isFile())
  .map(f => [f, statSync(f).mtimeMs, createHash('sha1').update(readFileSync(f)).digest('hex')].join());

test('reads size, rotation, EXIF, GPS and time in every EXIF format', async () => {
  const { pics, db } = setup();
  const exif = {
    IFD0: { Make: 'Canon', Model: 'R5' },
    IFD2: { DateTimeOriginal: '2024:06:01 12:30:00', FNumber: '28/10', ISOSpeedRatings: '400' },
    IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '64/1 30/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '21/1 30/1 0/1' },
  };
  for (const format of ['jpeg', 'png', 'webp', 'avif', 'tiff']) await photo(join(pics, `a.${format}`), { exif, format });
  writeFileSync(join(pics, 'a.tiff'), tiffWithDate(readFileSync(join(pics, 'a.tiff')), '2024:06:01 12:30:00'));
  writeFileSync(join(pics, 'turned.jpg'), await sharp(join(pics, 'a.jpeg')).withMetadata({ orientation: 6 }).toBuffer());
  const before = fingerprint(pics);
  await scan(db, pics);
  for (const format of ['jpeg', 'png', 'webp', 'avif', 'tiff']) {
    const r = row(db, `a.${format}`);
    assert.equal(r.error, null);
    assert.deepEqual([r.width, r.height, r.thumbed], [300, 200, 1]);
    assert.equal(new Date(r.taken).toISOString(), '2024-06-01T12:30:00.000Z', format);
    if (format === 'tiff') continue; // the hand-made table holds only the date
    const e = JSON.parse(r.exif);
    assert.deepEqual([e.Make, e.FNumber, e.ISO, e.latitude, e.longitude], ['Canon', 2.8, 400, -64.5, -21.5]);
  }
  const turned = row(db, 'turned.jpg');
  assert.deepEqual([turned.width, turned.height], [200, 300]);
  const t = db.prepare('SELECT webp FROM thumbs.thumb WHERE media_id=?').get(turned.id).webp;
  const m = await sharp(t).metadata();
  assert.deepEqual([m.width, m.height], [200, 300]);
  assert.deepEqual(fingerprint(pics), before, 'originals untouched');
});

test('skips stubs and other files, records broken files once', async () => {
  const { pics, db } = setup();
  await photo(join(pics, 'été ★ 100%d.jpg'));
  await photo(join(pics, 'x'.repeat(120), 'y'.repeat(120), 'long.jpg'));
  writeFileSync(join(pics, '._stub.jpg'), 'x');
  writeFileSync(join(pics, 'notes.txt'), 'x');
  writeFileSync(join(pics, 'broken.jpg'), 'not a picture');
  writeFileSync(join(pics, 'empty.png'), '');
  const c = await scan(db, pics);
  assert.deepEqual([c.found, c.indexed, c.failed], [4, 2, 2]);
  assert.ok(row(db, 'broken.jpg').error);
  assert.deepEqual((({ indexed, unchanged, failed }) => ({ indexed, unchanged, failed }))(await scan(db, pics)), { indexed: 0, unchanged: 4, failed: 0 });
});

test('edits, deletes, returns and overlapping folders keep the same ids', async () => {
  const { pics, db } = setup();
  await photo(join(pics, 'sub/a.jpg'));
  await photo(join(pics, 'b.jpg'));
  await scan(db, pics);
  const ids = rows(db).map(r => r.id);

  await photo(join(pics, 'b.jpg'), { w: 640, h: 480 });
  renameSync(join(pics, 'sub/a.jpg'), join(pics, '../a.jpg'));
  let c = await scan(db, pics);
  assert.deepEqual([c.indexed, c.missing], [1, 1]);
  assert.equal(row(db, 'b.jpg').width, 640);
  assert.equal(row(db, 'a.jpg').missing, 1);

  renameSync(join(pics, '../a.jpg'), join(pics, 'sub/a.jpg'));
  c = await scan(db, join(pics, 'sub')); // a subfolder must not touch files outside it
  assert.deepEqual([c.found, c.unchanged, c.missing], [1, 1, 0]);
  assert.deepEqual(rows(db).map(r => [r.id, r.missing]), ids.map(id => [id, 0]));
});

test('a deleted thumbs.db is rebuilt, a foreign one is discarded', async () => {
  const { pics, data, db } = setup();
  const other = setup();
  for (const name of ['a', 'b']) { await photo(join(pics, name + '.jpg')); await photo(join(other.pics, name + '.jpg'), { color: 'blue' }); }
  await scan(db, pics);
  await scan(other.db, other.pics);
  db.close(); other.db.close();

  rmSync(join(data, 'thumbs.db'));
  let again = openDb(data);
  assert.equal((await scan(again, pics)).indexed, 2);
  assert.equal(thumbs(again), 2);
  again.close();

  cpSync(join(other.data, 'thumbs.db'), join(data, 'thumbs.db'));
  again = openDb(data);
  assert.equal(thumbs(again), 0);
  assert.equal((await scan(again, pics)).indexed, 2);
  again.close();
});

test('a scan killed at any point resumes and ends equal to a clean scan', { timeout: 120_000 }, async () => {
  const { pics, data, db } = setup();
  db.close();
  for (let i = 0; i < 600; i++) await photo(join(pics, `d${i % 7}`, `${i}.jpg`), { w: 1200, h: 900 });
  const url = p => JSON.stringify(new URL(p, import.meta.url).href);
  const code = `import { openDb } from ${url('../app/server/db.js')}; import { scan } from ${url('../app/server/scan.js')};
    await scan(openDb(${JSON.stringify(data)}), ${JSON.stringify(pics)}, c => console.log(c.indexed));`;
  let kills = 0, partial = 0;
  for (const delay of [0, 5, 15, 40]) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code]);
    const closed = new Promise(r => child.on('close', (c, signal) => r(signal)));
    child.stdout.once('data', () => setTimeout(() => child.kill('SIGKILL'), delay)); // just after a commit
    if (await closed) kills++;
    const check = openDb(data);
    for (const s of ['main', 'thumbs']) assert.equal(check.prepare(`PRAGMA ${s}.integrity_check`).get().integrity_check, 'ok');
    const done = check.prepare('SELECT count(*) n FROM media WHERE thumbed=1').get().n;
    assert.equal(done, thumbs(check), 'both files agree');
    if (done > 0 && done < 600) partial++;
    check.close();
  }
  assert.ok(kills > 0 && partial > 0, `kills ${kills}, partial ${partial}`);
  const final = openDb(data);
  const c = await scan(final, pics);
  assert.equal(c.indexed + c.unchanged, 600);
  assert.ok(c.unchanged > 0, 'earlier work was kept');
  assert.equal(rows(final).length, 600);
  assert.equal(thumbs(final), 600);
  final.close();
});

test('video: size, length, time and thumbnail', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { pics, db } = setup();
  const make = (name, ...args) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=d=3:s=320x240', '-pix_fmt', 'yuv420p', ...args, join(pics, name)]);
  make('a.mp4', '-metadata', 'creation_time=2023-05-06T07:08:09Z');
  make('old.mp4', '-metadata', 'creation_time=1970-01-01T00:00:00Z');
  make('frame %d.bmp', '-frames:v', '1', '-update', '1', '-pix_fmt', 'bgr24');
  const deep = join(pics, 'x'.repeat(120), 'y'.repeat(120));
  mkdirSync(deep, { recursive: true });
  cpSync(join(pics, 'a.mp4'), join(deep, 'deep.mp4'));
  writeFileSync(join(pics, 'broken.mp4'), 'nope');
  const c = await scan(db, pics);
  assert.deepEqual([c.indexed, c.failed], [4, 1], JSON.stringify(rows(db).map(r => [r.name, r.error])));
  const v = row(db, 'a.mp4');
  assert.deepEqual([v.kind, v.width, v.height, v.duration, v.thumbed], ['video', 320, 240, 3, 1]);
  const utc = Date.UTC(2023, 4, 6, 7, 8, 9);
  assert.equal(v.taken, utc - new Date(utc).getTimezoneOffset() * 60_000);
  assert.ok(row(db, 'old.mp4').taken > Date.UTC(2020));
  assert.ok(row(db, 'frame %d.bmp').thumbed);
});

test('a drive seen on another OS is recognised, a backup copy is not', async () => {
  const { pics, db } = setup();
  for (const name of ['a', 'b', 'c']) await photo(join(pics, name + '.jpg'));
  await scan(db, pics);
  const here = volumeOf(pics), id = volumeId(db, here);
  const family = here.key.split(':')[0];
  assert.equal(volumeId(db, { ...here, key: 'other-os:1' }), id);
  assert.notEqual(volumeId(db, { ...here, key: family + ':backup' }), id);
});

test('drive keys and times', () => {
  assert.equal(linuxKey('7772-6040', '/dev/sdb1'), 'serial:77726040');
  assert.equal(linuxKey('01D9A1B2802735D4', '/dev/sda2'), 'serial:802735d4');
  assert.equal(linuxKey('3f1c9c0e-1111-2222-3333-444455556666', '/dev/sda1'), 'linux:3f1c9c0e-1111-2222-3333-444455556666');
  assert.equal(linuxKey(null, '//nas/photos'), 'linux://nas/photos');
  assert.equal(macKey('<key>VolumeUUID</key>\n\t<string>AB-12</string>', '/Volumes/X'), 'mac:AB-12');
  const h = 3600_000;
  assert.ok(sameTime(0, 2 * h) && sameTime(0, 5.5 * h + 1500) && sameTime(1000, 0));
  assert.ok(!sameTime(0, 60_000) && !sameTime(0, 48 * h));
  assert.equal(exifTime('0000:00:00 00:00:00'), null);
  assert.equal(exifTime(undefined), null);
});

test('the command line works from another folder', async () => {
  const cli = new URL('../app/server/scan.js', import.meta.url);
  assert.throws(() => execFileSync(process.execPath, [cli.pathname.replace(/^\/(\w:)/, '$1').replaceAll('%20', ' ')], { cwd: tmp, stdio: 'pipe' }), /Usage/);
  assert.ok(!existsSync(join(tmp, 'data')));
});
