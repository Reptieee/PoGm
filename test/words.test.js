import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openDb } from '../app/server/db.js';
import { fillFound, foundIn } from '../app/server/found.js';
import { organizer } from '../app/server/organize.js';
import { wordQuery, words } from '../app/server/words.js';

const dir = mkdtempSync(join(tmpdir(), 'pogm-words-')), db = openDb(dir), w = words(db);
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
db.exec('INSERT INTO volume(id) VALUES(1)');
const add = (id, answer) => {
  db.prepare("INSERT INTO media(id, volume_id, path, kind, size, mtime, taken, thumbed) VALUES(?, 1, ?, 'image', 100, 5000, ?, 1)").run(id, id + '.jpg', id);
  if (answer) w.save({ id, size: 100, mtime: 5000 }, 'small', answer);
};
const find = shows => { const { where, values } = organizer(db).filter({ tags: [], colors: [], shows }); return db.prepare(`SELECT id FROM media WHERE ${where} ORDER BY id`).all(...values).map(r => r.id); };

add(1, { description: 'Two puppies run on a beach.', things: ['Puppy', 'puppy', 'sand'], text: '' });
add(2, { description: 'Batman stands in the rain.', people: ['black cape, grey suit'], things: ['cape', 'cartoon'], text: 'SCP: MAYHEM' });
add(3, { description: 'A red sedan and a black cat.', things: ['sedan'], text: 'Café 24' });
add(4, { error: 'broken' });
add(5);

test('finds words, similar words, plurals and text in the picture', () => {
  for (const [q, want] of Object.entries({ dog: [1], dogs: [1], puppy: [1], cat: [3], kittens: [], animal: [1, 3], human: [2], people: [2], person: [2], car: [3], cars: [3], vehicle: [3], cartoon: [2], drawing: [2], 'grey suit': [2], runner: [],
    mayhem: [2], 'scp mayhem': [2], cafe: [3], 'red car': [3], 'red dog': [], 'a dog on the beach': [1], 'photos of dogs': [1], ocean: [], broken: [] })) assert.deepEqual(find(q), want, q);
});

test('a picture of a converter is not a car', () => {
  add(50, { description: 'A video converter website.', things: ['window'], text: '[Empty]' });
  assert.ok(!find('car').includes(50));
  assert.equal(w.of(50).words, null);
  db.exec('DELETE FROM media WHERE id=50');
});

test('typed symbols cannot break the search', () => {
  for (const q of ['"', 'dog" OR "cat', 'dog*', 'NOT', 'body:dog', '(', '🙂', "it's", '  ']) assert.doesNotThrow(() => find(q), q);
  assert.equal(wordQuery('🙂'), null);
  assert.deepEqual(find('🙂'), []);
});

test('only new, edited or less well read pictures are left to read', () => {
  assert.equal(w.left(), 1);
  assert.equal(w.left('small'), 1);
  assert.deepEqual(w.pending('big').map(r => r.id), [5, 4, 3, 2, 1], 'newest first');
  db.exec('UPDATE media SET mtime=6500 WHERE id=1; UPDATE media SET size=101 WHERE id=2; UPDATE media SET missing=1 WHERE id=5');
  assert.deepEqual(w.pending().map(r => r.id), [2], 'a FAT drive rounds times by up to 2 s');
  w.save({ id: 2, size: 101, mtime: 5000 }, 'big', { description: 'An empty street.', things: ['street'], text: '' });
  assert.deepEqual([find('batman'), find('street'), w.left()], [[], [2], 0], 'the old words are gone');
  assert.deepEqual({ ...w.of(2) }, { about: 'An empty street.', things: 'street', words: null, error: null });
});

test('every picture can be read again and again', () => {
  for (let id = 100; id < 130; id++) add(id, { description: 'First look.', things: ['x'], text: '' });
  for (const word of ['second', 'third']) for (let id = 100; id < 130; id++) w.save({ id, size: 100, mtime: 5000 }, 'big', { description: word + ' look', things: ['x'], text: '' });
  assert.deepEqual([find('first').length, find('second').length, find('third').length], [0, 0, 30]);
});

test('tags come from what a thing is, not from every word', () => {
  for (const [things, about, want] of [
    ['black cat, coffee table', 'A cat.', 'animal cat'], ['two dogs', 'x', 'animal dog'], ['hot dog, teddy bears', 'x', 'food toy'], ['toy car', 'x', 'toy'], ['red sedan', 'x', 'car vehicle'], ['truck', 'x', 'vehicle'],
    ['media player, car door, bookshelf, phone case, computer mouse', 'x', ''], ['books, smartphones', 'x', 'book phone'], ['street', 'A street. · man with a black coat', 'human'], ['street', 'A street. · None', ''], ['street', 'A street. · No people visible', ''],
    ['women', 'x', 'human'], ['runner, beach', 'x', 'human nature sea'], ['sign', 'A screenshot of the video game Minecraft.', 'game'], ['face', 'A cartoon face.', 'drawing'], ['loaves, cherries, knives', 'x', ''], [null, null, ''], ['', '', ''],
  ]) assert.equal(foundIn(things, about).sort().join(' '), want, `${things} | ${about}`);
});

test('a removed tag stays away, also after reading again, and older readings get their tags', async () => {
  const o = organizer(db), has = id => o.foundOf([id]).map(t => t.name), seeCat = id => w.save({ id, size: 100, mtime: 5000 }, 'big', { description: 'A cat.', things: ['cat', 'book'], text: '' });
  add(200); add(201);
  seeCat(200); seeCat(201);
  assert.deepEqual(has(200), ['animal', 'book', 'cat']);
  o.notFound([200], 'cat');
  seeCat(200);
  assert.deepEqual([has(200), has(201)], [['animal', 'book'], ['animal', 'book', 'cat']]);
  const list = found => { const { where, values } = o.filter({ tags: [], colors: [], found }); return db.prepare(`SELECT id FROM media WHERE ${where} AND id>=200 ORDER BY id`).all(...values).map(r => r.id); };
  assert.deepEqual([list(['cat']), list(['book']), list(['book', 'cat']), list(['dog'])], [[201], [200, 201], [201], []]);
  assert.deepEqual(o.list().tags, [], 'the own tags stay apart');
  db.exec('DELETE FROM found WHERE off=0; UPDATE seen SET tagged=NULL'); // as after an update of PoGm
  await fillFound(db);
  assert.deepEqual([has(200), has(201)], [['animal', 'book'], ['animal', 'book', 'cat']]);
  w.save({ id: 201, size: 100, mtime: 5000 }, 'big', { description: 'A street.', things: ['street'], text: '' });
  assert.deepEqual(has(201), [], 'the photo was edited and read again');
  db.exec('DELETE FROM media WHERE id=200');
  assert.equal(db.prepare('SELECT count(*) n FROM found WHERE media_id=200').get().n, 0);
});
