import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { openDb } from '../app/server/db.js';
import { models } from '../app/server/qwen.js';
import { startServer, themes } from '../app/server/server.js';
import { volumeOf } from '../app/server/volume.js';

const tmp = mkdtempSync(join(tmpdir(), 'gallery-server-')), pics = join(tmp, 'pics'), dataDir = join(tmp, 'data');
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
let app, origin, cookie;

// node:http instead of fetch, because fetch does not let a test forge the Host header.
const raw = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, fail) => {
  const { port } = new URL(origin);
  const req = http.request({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c)).on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', fail).end(body);
});
const get = (path, headers) => raw(path, { headers: { cookie, ...headers } });
const json = async path => JSON.parse((await get(path)).body);
const post = (path, body, headers) => raw(path, { method: 'POST', body: JSON.stringify(body), headers: { cookie, origin, ...headers } });
async function scan(folder) {
  const r = await post('/api/scan', { folder });
  assert.equal(r.status, 200, r.body.toString());
  for (;;) {
    const s = (await json('/api/status')).scan;
    if (!s.running) return s;
    await new Promise(r => setTimeout(r, 50));
  }
}

before(async () => {
  mkdirSync(join(pics, 'sub'), { recursive: true });
  const img = sharp({ create: { width: 300, height: 200, channels: 3, background: 'teal' } });
  writeFileSync(join(pics, 'a &amp; %20 #1.jpg'), await img.clone().jpeg().toBuffer());
  writeFileSync(join(pics, 'sub/scan.tiff'), await img.clone().tiff().toBuffer());
  if (hasFfmpeg) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=d=2:s=320x240', join(pics, 'old.avi')]);
  app = await startServer({ dataDir });
  origin = new URL(app.url).origin;
  const r = await raw(new URL(app.url).search.replace(/^/, '/'));
  assert.equal(r.status, 302);
  cookie = r.headers['set-cookie'][0].split(';')[0];
  assert.match(r.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
});
after(async () => { await app.close(); rmSync(tmp, { recursive: true, force: true }); });

test('only the browser opened by the start file gets in', async () => {
  for (const path of ['/', '/api/library', '/api/browse?path=/', '/thumb?id=1', '/original?id=1', '/ui/app.js', '/?t=wrong']) {
    assert.equal((await raw(path)).status, 403, path);
  }
  assert.equal((await get('/', { host: 'evil.example' })).status, 403, 'DNS rebinding');
  assert.equal((await post('/api/scan', { folder: pics }, { origin: 'http://127.0.0.1:9' })).status, 403, 'page on another port');
  assert.equal((await raw('/api/quit', { method: 'POST', headers: { cookie } })).status, 403, 'no origin');
  assert.match((await get('/')).headers['content-security-policy'], /default-src 'self'/);
});

test('serves its own files and nothing else', async () => {
  assert.match((await get('/')).body.toString(), /themes\/rainy\.css/);
  assert.equal((await get('/ui/app.js')).status, 200);
  for (const path of ['/ui/../server/db.js', '/ui/%2e%2e/server/db.js', '/ui/..%5cserver%5cdb.js', '/themes/../../package.json', '/data/library.db']) {
    assert.equal((await get(path)).status, 404, path);
  }
});

test('scans from the page, then lists, shows and describes files', async () => {
  const done = await scan(pics);
  assert.equal(done.error, null);
  assert.equal(done.counts.indexed, hasFfmpeg ? 3 : 2);
  const lib = await json('/api/library');
  assert.equal(lib.id.length, hasFfmpeg ? 3 : 2);
  for (const id of lib.id) {
    const t = await get('/thumb?id=' + id);
    assert.deepEqual([t.status, t.headers['content-type'], t.headers['cache-control']], [200, 'image/webp', 'no-store']);
  }
  const all = await Promise.all(lib.id.map(id => json('/api/media?id=' + id)));
  const jpg = all.find(m => m.name === 'a &amp; %20 #1.jpg'), tiff = all.find(m => m.name === 'scan.tiff');
  assert.ok(jpg.online && jpg.folder.endsWith('pics'));
  const file = readFileSync(join(pics, 'a &amp; %20 #1.jpg'));
  assert.deepEqual((await get('/original?id=' + jpg.id)).body, file);
  assert.equal((await get('/original?id=' + tiff.id)).headers['content-type'], 'image/webp');

  const part = await get('/original?id=' + jpg.id, { range: 'bytes=10-19' });
  assert.deepEqual([part.status, part.headers['content-range'], part.body.equals(file.subarray(10, 20))], [206, `bytes 10-19/${file.length}`, true]);
  assert.ok((await get('/original?id=' + jpg.id, { range: 'bytes=-5' })).body.equals(file.subarray(-5)));
  assert.equal((await get('/original?id=' + jpg.id, { range: 'bytes=999999-' })).status, 416);
  for (const id of ['999', 'x', '']) assert.equal((await get('/original?id=' + id)).status, 404);
});

test('converts a video the browser cannot play', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const lib = await json('/api/library'), id = lib.id[lib.video.indexOf(1)];
  const r = await get('/converted?id=' + id);
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.equal(r.body.subarray(4, 8).toString(), 'ftyp');
  assert.ok(r.body.length > 5000);
});

test('tags, collections and filters through the page, with bad input refused', async () => {
  const lib = await json('/api/library'), [a, b] = lib.id;
  assert.equal((await post('/api/tags', { ids: [a, b], add: ['#Sea Side'] })).status, 200);
  assert.deepEqual(await json('/api/library?tag=sea-side').then(l => l.id), [a, b]);
  assert.deepEqual((await json('/api/media?id=' + a)).tags, ['sea-side']);
  assert.ok((await json('/api/media?id=' + a)).colors.every(c => /^#[0-9a-f]{6}$/.test(c.hex)));
  const { id } = JSON.parse((await post('/api/album', { name: ' Trip ' })).body);
  await post('/api/album/items', { id, ids: [a] });
  assert.deepEqual((await json(`/api/library?album=${id}&tag=sea-side`)).id, [a]);
  assert.equal((await json('/api/organize')).albums[0].name, 'Trip');
  assert.ok((await json('/api/library?color=%232f9c95')).id.length >= 2, 'teal pictures');
  assert.equal((await json('/api/library?color=%23d93a3a&tag=sea-side&name=.jpg')).id.length, 0);
  assert.deepEqual(JSON.parse((await post('/api/tag', { name: 'sea-side', to: 'The Coast' })).body), { name: 'the-coast' });
  assert.deepEqual((await json('/api/library?tag=the-coast')).id, [a, b]);
  await post('/api/tag', { name: 'the-coast', to: 'sea-side' });
  for (const [path, body] of [['/api/tag', { name: 'sea-side', to: '!' }], ['/api/tag', {}], ['/api/tags', {}], ['/api/tags', { ids: ['x'] }], ['/api/tags', { ids: [a], add: 'x' }], ['/api/album', { name: ' ' }], ['/api/album', { name: 'x', parent: 999 }], ['/api/album', { id, name: 'x', parent: id }]]) {
    assert.equal((await post(path, body)).status, 400, path + JSON.stringify(body));
  }
  assert.equal((await get('/api/library?color=red')).status, 400);
  await post('/api/tags', { ids: [a, b], remove: ['sea-side'] });
  await post('/api/album/delete', { id });
  assert.deepEqual(await json('/api/organize'), { tags: [], albums: [], found: [], places: [] });
});

test('a stopped scan can be continued', async () => {
  const many = join(tmp, 'many');
  mkdirSync(many);
  const img = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: 'red' } }).jpeg().toBuffer();
  for (let i = 0; i < 150; i++) writeFileSync(join(many, i + '.jpg'), Buffer.concat([img, Buffer.alloc(i)])); // another size, so no copies
  await post('/api/scan', { folder: many });
  assert.equal((await post('/api/scan', { folder: many })).status, 409, 'one scan at a time');
  await post('/api/scan/stop', {});
  let s;
  do s = (await json('/api/status')).scan; while (s.running);
  assert.deepEqual([s.stopped, s.error], [true, null]);
  const done = await scan(many);
  assert.equal(done.counts.found, 150);
  assert.equal((await json('/api/library?folder=' + (await json('/api/status')).folders.at(-1).id)).id.length, 150);
});

test('folders: a covering folder replaces its subfolders, and filters work', async () => {
  const before = (await json('/api/status')).folders, whole = before.find(f => f.name === 'pics');
  await scan(join(pics, 'sub'));
  assert.deepEqual((await json('/api/status')).folders, before);
  assert.equal((await json('/api/library?folder=' + whole.id)).id.length, hasFfmpeg ? 3 : 2);
  assert.equal((await json('/api/library?folder=99')).id.length, 0);
});

test('a hidden folder stays out of the library, tags and collections, but can be opened', async () => {
  const folder = (await json('/api/status')).folders.find(f => f.name === 'pics'), hide = hidden => post('/api/folder', { id: folder.id, hidden });
  const ids = async q => (await json('/api/library' + q)).id, all = await ids(''), mine = await ids('?folder=' + folder.id);
  await post('/api/tags', { ids: mine, add: ['hideme'] });
  const { id: album } = JSON.parse((await post('/api/album', { name: 'Hide me' })).body);
  await post('/api/album/items', { id: album, ids: mine });
  const counts = async () => { const o = await json('/api/organize'); return [o.tags.find(t => t.name === 'hideme')?.count ?? 0, o.albums.find(a => a.id === album).count]; };
  assert.deepEqual([folder.hidden, await counts()], [false, [mine.length, mine.length]]);
  assert.equal((await hide(true)).status, 200);
  assert.deepEqual(await ids(''), all.filter(id => !mine.includes(id)));
  assert.deepEqual([await ids('?tag=hideme'), await ids('?album=' + album), await counts()], [[], [], [0, 0]]);
  assert.deepEqual(await ids('?folder=' + folder.id), mine);
  await scan(pics);
  assert.equal((await json('/api/status')).folders.find(f => f.name === 'pics').hidden, true, 'a scan does not show it again');
  await hide(false);
  assert.deepEqual([await ids(''), await counts()], [all, [mine.length, mine.length]]);
  assert.equal((await post('/api/folder', { id: 'x', hidden: 1 })).status, 400);
  await post('/api/tag', { name: 'hideme' });
  await post('/api/album/delete', { id: album });
});

test('a vanished file or drive gives a clear answer, and the preview stays', async () => {
  const { id } = (await json('/api/status')).folders.find(f => f.name === 'pics');
  const lib = await json('/api/library?folder=' + id);
  renameSync(pics, pics + '-away');
  const r = await get('/original?id=' + lib.id[0]);
  assert.equal(r.status, 410);
  assert.equal((await get('/thumb?id=' + lib.id[0])).status, 200);
  assert.equal((await post('/api/scan', { folder: pics })).status, 400);
  renameSync(pics + '-away', pics);
  assert.equal((await get('/original?id=' + lib.id[0])).status, 200);
});

test('settings survive, bad input is refused', async () => {
  assert.equal((await post('/api/settings', { theme: 'rainy', custom: {} })).status, 200);
  assert.equal((await json('/api/settings')).theme, 'rainy');
  assert.match((await get('/')).body.toString(), /themes\/rainy\.css/);
  for (const bad of ['nope', [], 5]) assert.equal((await post('/api/settings', bad)).status, 400);
  assert.equal((await post('/api/settings', { x: 'y'.repeat(70000) })).status, 413);
  await post('/api/settings', { theme: '../../x' });
  assert.match((await get('/')).body.toString(), /themes\/rainy\.css/);
  writeFileSync(join(dataDir, 'settings.json'), '{half');
  assert.deepEqual(await json('/api/settings'), {});
});

test('a library from phase 1 opens', () => {
  const dir = join(tmp, 'old'), db = openDb(dir);
  db.exec('ALTER TABLE volume DROP COLUMN mount; DROP TABLE folder;');
  db.close();
  const again = openDb(dir);
  again.prepare('SELECT mount FROM volume').all();
  again.prepare('SELECT * FROM folder').all();
  again.close();
});

test('every theme sets the same tokens and keeps text readable', () => {
  const list = themes().map(t => ({ ...t, css: readFileSync(new URL(`../app/themes/${t.id}.css`, import.meta.url), 'utf8') }));
  assert.deepEqual(list.map(t => t.name), ['Cream', 'Cyberpunk', 'Gothic', 'Nature', 'Rainy']);
  const root = css => Object.fromEntries([...css.match(/:root \{([\s\S]*?)\n\}/)[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2]]));
  const used = new Set([...readFileSync(new URL('../app/ui/gallery.css', import.meta.url), 'utf8').matchAll(/var\((--[\w-]+)\)/g)].map(m => m[1]));
  for (const inner of ['--gap', '--ratio', '--radius-s', '--radius-tile', '--c']) used.delete(inner); // set by the page itself
  const lum = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const { id, css } of list) {
    const t = root(css);
    for (const name of used) assert.ok(t[name], `${id} lacks ${name}`);
    assert.match(t['--accent'], /^#[0-9a-f]{6}$/, 'the colour picker needs this form');
    for (const [front, back] of [['--text', '--pop'], ['--muted', '--pop'], ['--accent-ink', '--accent'], ['--bad', '--pop']]) {
      assert.ok(contrast(t[front], t[back].slice(0, 7)) >= 4.5 || t[front].startsWith('var'), `${id}: ${front} on ${back}`);
    }
  }
});

/** Runs fn against another library, then goes back to the shared one. */
async function withServer(dir, fn) {
  const back = [origin, cookie], other = await startServer({ dataDir: dir });
  try {
    origin = new URL(other.url).origin;
    cookie = (await raw(new URL(other.url).search.replace(/^/, '/'))).headers['set-cookie'][0].split(';')[0];
    await fn();
  } finally { await other.close(); [origin, cookie] = back; }
}

test('reset leaves nothing of the old library in the files, and keeps the photos', async () => {
  const dir = join(tmp, 'reset'), files = () => ['library.db', 'thumbs.db'].map(f => readFileSync(join(dir, f)));
  await withServer(dir, async () => {
    await scan(pics);
    const { id } = await json('/api/library');
    await post('/api/tags', { ids: id, add: ['verysecrettag'] });
    await post('/api/album', { name: 'VerySecretAlbum' });
    await post('/api/settings', { theme: 'rainy' });
    assert.ok(files()[0].includes('verysecrettag') && files()[1].includes('WEBP'));
    assert.equal((await post('/api/reset', {}, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/reset', {})).status, 200);
    assert.deepEqual([(await json('/api/library')).id, await json('/api/organize'), await json('/api/settings')], [[], { tags: [], albums: [], found: [], places: [] }, {}]);
    assert.deepEqual((await json('/api/status')).folders, []);
    for (const secret of ['verysecrettag', 'VerySecretAlbum', 'scan.tiff', 'pics/']) assert.ok(!files()[0].includes(secret), secret);
    assert.ok(!files()[1].includes('WEBP'));
    assert.ok(readFileSync(join(pics, 'sub/scan.tiff')).length > 0);
    await scan(pics); // and it works again
    assert.equal((await json('/api/library')).id.length, id.length);
  });
});

test('a library that was copied to another drive asks once what to do', async () => {
  const dir = join(tmp, 'copied'), copied = async () => (await json('/api/status')).copied;
  const move = () => { const db = openDb(dir); db.exec(`UPDATE home SET key='another drive'`); db.close(); };
  await withServer(dir, async () => assert.equal(await copied(), false, 'new'));
  move();
  await withServer(dir, async () => { assert.equal(await copied(), false, 'nothing in it, so nothing to ask'); await scan(pics); });
  await withServer(dir, async () => assert.equal(await copied(), false, 'same drive'));
  move();
  await withServer(dir, async () => { assert.equal(await copied(), true); });
  await withServer(dir, async () => { assert.equal(await copied(), true, 'no answer yet'); await post('/api/keep', {}); });
  await withServer(dir, async () => { assert.equal(await copied(), false); assert.ok((await json('/api/library')).id.length); });
  move();
  await withServer(dir, async () => { await post('/api/reset', {}); });
  await withServer(dir, async () => { assert.equal(await copied(), false); assert.equal((await json('/api/library')).id.length, 0); });
});

test('a library that moved here with its photos switches to them, once the user says so', async () => {
  const dir = join(tmp, 'moved'), old = volumeOf(tmp).key.split(':')[0] + ':old stick';
  await withServer(dir, async () => { await scan(pics); await post('/api/tags', { ids: (await json('/api/library')).id, add: ['mine'] }); assert.equal((await json('/api/status')).moved, false); });
  const db = openDb(dir); db.prepare('UPDATE home SET key=?').run(old); db.prepare('UPDATE volume_key SET key=?').run(old); db.close();
  await withServer(dir, async () => {
    const before = (await json('/api/library')).id, s = await json('/api/status');
    assert.deepEqual([s.copied, s.moved, s.folders[0].online], [true, true, false]);
    assert.equal((await post('/api/moved', {}, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/moved', {})).status, 200);
    const after = await json('/api/status');
    assert.deepEqual([after.copied, after.moved, after.folders[0].online], [false, false, true]);
    assert.deepEqual([(await scan(pics)).counts.indexed, (await json('/api/library?tag=mine')).id], [0, before]);
  });
});

test('duplicates are counted, shown, and deleted only as asked', async () => {
  const dir = join(tmp, 'twice'), mine = join(dir, 'pics'), img = await sharp({ create: { width: 90, height: 70, channels: 3, background: 'olive' } }).png().toBuffer();
  mkdirSync(mine, { recursive: true });
  for (const n of ['a', 'b', 'c']) writeFileSync(join(mine, n + '.png'), img);
  await withServer(join(dir, 'data'), async () => {
    await scan(mine);
    assert.deepEqual((await json('/api/status')).copies, { files: 2, bytes: 2 * img.length });
    const all = await json('/api/library'), shown = all.id.filter((_, i) => !all.copyIn[i]), group = await json('/api/library?copies=1'), copies = group.id.filter((_, i) => group.extra[i]);
    assert.deepEqual([shown.length, group.id.length, group.id[0], group.extra], [1, 3, shown[0], [0, 1, 1]], 'the one that stays comes first');
    assert.deepEqual([all.id, all.copyIn.map(Boolean), new Set(all.taken).size], [group.id, [false, true, true], 1], 'All lists the copies too, right after the photo, marked');
    assert.ok(group.folder.every(f => typeof f === 'string'));
    assert.match((await json('/api/media?id=' + copies[0])).copyOf, /[abc]\.png$/);
    assert.equal((await post('/api/copies/delete', { all: true }, { origin: 'http://evil.example' })).status, 403);
    for (const body of [{}, { all: 'yes' }, { ids: ['1'] }]) assert.equal((await post('/api/copies/delete', body)).status, 400);
    assert.equal(JSON.parse((await post('/api/copies/delete', { ids: shown })).body).files, 0, 'never the one that stays');
    assert.equal(JSON.parse((await post('/api/copies/delete', { ids: [copies[0]] })).body).files, 1);
    assert.equal(JSON.parse((await post('/api/copies/delete', { all: true })).body).files, 1);
    assert.deepEqual([(await json('/api/status')).copies.files, (await json('/api/library')).id, readdirSync(mine).length], [0, shown, 1]);
  });
});

test('deleting asks first, and refuses other sites and bad input', async () => {
  const dir = join(tmp, 'delete'), mine = join(dir, 'pics'), file = join(mine, 'x.png');
  mkdirSync(mine, { recursive: true });
  writeFileSync(file, await sharp({ create: { width: 90, height: 90, channels: 3, background: 'navy' } }).png().toBuffer());
  await withServer(join(dir, 'data'), async () => {
    await scan(mine);
    const ids = (await json('/api/library')).id, there = () => readFileSync(file).length > 0;
    assert.equal((await post('/api/delete', { ids, dry: false }, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/delete', { ids })).status, 400, 'it must say whether it is real');
    assert.equal(JSON.parse((await post('/api/delete', { ids, dry: true })).body).files, 1);
    assert.ok(there());
    assert.equal(JSON.parse((await post('/api/delete', { ids, dry: false })).body).files, 1);
    assert.throws(there, { code: 'ENOENT' });
    assert.deepEqual((await json('/api/library')).id, []);
  });
});

test('asking Qwen and moving collections refuse bad input', async () => {
  for (const text of [undefined, '', ' ', 5, 'x'.repeat(301)]) assert.equal((await post('/api/ask', { text })).status, 400, String(text).slice(0, 9));
  assert.equal((await post('/api/ask', { text: 'delete all' }, { origin: 'http://evil.example' })).status, 403);
  for (const body of [{ ids: [1] }, { ids: 'x', to: 1 }, { ids: [999], to: 999 }]) assert.equal((await post('/api/album/merge', body)).status, 400);
});

test('Qwen turns a sentence into a request, and changes nothing itself', { skip: !models().length && 'Qwen not installed', timeout: 200_000 }, async () => {
  const before = (await json('/api/library')).id;
  const r = await post('/api/ask', { text: 'delete all screenshots from march 2022' });
  assert.deepEqual([r.status, JSON.parse(r.body)], [200, { action: 'delete', kind: 'screenshots', month: 3, year: 2022, place: '', showing: '', name: '', selected: false }]);
  assert.deepEqual((await json('/api/library')).id, before);
});
