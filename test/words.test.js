import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openDb } from '../app/server/db.js';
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
