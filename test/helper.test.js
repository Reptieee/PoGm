import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isScreenshot } from '../app/server/media.js';
import { onlyWritten } from '../app/server/qwen.js';
import { matching, period } from '../app/ui/helper.js';
import { findPlaces, placeName } from '../app/ui/places.js';
import { probe } from '../app/ui/grid.js';

const order = (month, year, kind = 'all') => ({ action: 'select', kind, month, year, place: '', showing: '', name: '' });

test('a date that the user did not write is dropped', () => {
  const now = new Date(2026, 0, 15);
  for (const [text, guess, want] of [
    ['take me back to 2022', [2, 2022], [0, 2022]], ['go to may', [5, 2019], [5, 0]], ['delete photos of food', [3, 2021], [0, 0]], ['jump to 12/2023', [12, 2023], [12, 2023]],
    ['Feb 2025', [2, 2025], [2, 2025]], ['pokaż marzec 2022', [3, 2022], [3, 2022]], ['select december 2021', [11, 2021], [12, 2021]],
    ['delete everything from last month', [5, 2020], [12, 2025]], ['show this month', [0, 0], [1, 2026]], ['select last year', [1, 1], [0, 2025]],
  ]) {
    const r = onlyWritten(order(...guess), text, now);
    assert.deepEqual([r.month, r.year], want, text);
  }
  assert.equal(onlyWritten(order(0, 0), 'remove every screenshot').kind, 'screenshots');
});

test('what Qwen forgot is found again, so "my cat" never becomes "everything"', () => {
  const tag = (text, more = {}) => onlyWritten({ ...order(0, 0), action: 'tag', ...more }, text);
  for (const [text, name, want] of [
    ['mark all images with people wearing glasses with a new tag called glasses', 'glasses', 'people wearing glasses'], ['add the tag #family to every photo with a baby', 'family', 'baby'], ['tag cats as cats', 'cats', 'cats'],
    ['create a new tag called school and add it to all images with books', 'school', 'books'], ['add a tag named anime to all anime pictures', 'anime', 'anime'], ['tag the photos from march 2022 with a boat as sailing', 'sailing', 'boat'],
    ['tag everything from june 2021 as summer', 'summer', ''], ['tag the selected photos as best', 'best', ''], ['please tag all my screenshots as screens', 'screens', ''],
  ]) assert.equal(tag(text, { name }).showing, want, text);
  assert.equal(tag('tag the photos from Japan as trip', { name: 'trip', place: 'Japan' }).showing, '');
  assert.equal(tag('tag my pictures of America as trip', { name: 'trip', place: 'United States' }).showing, '');
  assert.equal(tag('put #music on guitars', { showing: 'guitar' }).showing, 'guitar', 'Qwen knew it');
  assert.deepEqual([tag('put #music on guitars').name, tag('mark every bicycle as bike.').name], ['music', 'bike']);
  assert.deepEqual([tag('tag the selected photos as best').selected, tag('select all cats').selected], [true, false]);
});

test('a request means exactly the photos of that time and kind', () => {
  const at = (y, m, d) => Date.UTC(y, m - 1, d);
  const lib = { id: [1, 2, 3, 4, 5], taken: [at(2023, 3, 31), at(2022, 5, 1), at(2022, 3, 31), at(2022, 3, 1), at(2022, 2, 28)], video: [0, 1, 0, 1, 0], shot: [0, 0, 1, 0, 0] };
  const ids = (month, year, kind = 'all') => { const when = period({ month, year }, lib.taken); return when === undefined ? undefined : matching(lib, kind, when); };
  assert.deepEqual(ids(3, 2022), [3, 4]);
  assert.deepEqual(ids(3, 0), [1], 'the last March with photos');
  assert.deepEqual(ids(0, 2022), [2, 3, 4, 5]);
  assert.deepEqual([ids(0, 2022, 'videos'), ids(3, 2022, 'photos'), ids(0, 0, 'screenshots'), ids(0, 0)], [[2, 4], [3], [3], [1, 2, 3, 4, 5]]);
  assert.deepEqual([ids(7, 2022), ids(7, 0), ids(0, 1999)], [undefined, undefined, undefined], 'no photos, so never "all of them"');
});

test('places are found by country, state, town and common names', () => {
  const places = [['US|Alaska|Anchorage', 5], ['US|North Carolina|Raleigh', 2], ['US|New York|New York City', 1], ['DE|State of Berlin|Berlin', 7], ['DE|Bavaria|Nürnberg', 1], ['JP|Tokyo|Tokyo', 4], ['RU|Moscow|Moscow', 1], ['SG||Singapore', 1]]
    .map(([place, count]) => ({ place, count }));
  const first = text => { const p = findPlaces(places, text)[0]; return p && `${placeName(p.key)} ${p.count}${p.exact ? '' : ' ?'}`; };
  for (const [text, want] of [
    ['America', 'United States 8'], ['USA', 'United States 8'], ['us', 'United States 8'], ['Germ', 'Germany 8 ?'], ['the Republic of Germany', 'Germany 8'], ['germany', 'Germany 8'], ['Japan', 'Japan 4'],
    ['alaska', 'Alaska, United States 5'], ['anchorage alaska', 'Anchorage, Alaska, United States 5'], ['nurnberg', 'Nürnberg, Bavaria, Germany 1'], ['berlin', 'State of Berlin, Germany 7'], ['new york', 'New York, United States 1'],
    ['car', 'North Carolina, United States 2 ?'], ['singapore', 'Singapore 1'], ['france', undefined], ['', undefined], ['%', undefined],
  ]) assert.equal(first(text), want, text);
  assert.ok(!findPlaces(places, 'germany').some(p => p.key.includes('Nürnberg')), 'a country does not list its towns');
});

test('screenshots are told from photos by their name', () => {
  for (const path of ['a/Screenshot_20220301-101010_Chrome.jpg', 'a/Screen Shot 2019-01-01.png', 'Zrzut ekranu 1.png', 'x/Screenshots/abc.jpg', 'b/IMG_0123.PNG', 'b/IMG_0123(1).PNG']) assert.ok(isScreenshot(path, null), path);
  for (const path of ['a/IMG_0123.JPG', 'a/holiday.png', 'Screenshots of my game/cover.jpg', 'a/screenshot.mp4', 'PXL_2022.jpg']) assert.ok(!isScreenshot(path, null), path);
  assert.ok(!isScreenshot('a/IMG_1.PNG', '{"Make":"Canon"}'), 'a camera made it');
});

test('among duplicates, every row can reach the spot whose day is selected', () => {
  const h = 800, spot = (top, max) => top + probe(top, max, h);
  assert.deepEqual([spot(0, 5000), spot(100, 5000), spot(400, 5000), spot(2000, 5000), spot(4700, 5000), spot(5000, 5000)], [0, 200, 800, 2400, 5200, 5800]);
  assert.deepEqual([spot(0, 300), spot(150, 300), spot(300, 300)], [0, 550, 1100], 'a short list');
  assert.equal(probe(0, 0, h), 0, 'nothing to scroll');
  for (let top = 1; top <= 5000; top++) assert.ok(spot(top, 5000) >= spot(top - 1, 5000), 'never goes back up');
});
