import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placeOf } from '../app/server/places.js';

test('a position gets its country, region and town', () => {
  for (const [lat, lon, place] of [
    [48.857, 2.352, 'FR|Île-de-France|Paris'], [45.76, 4.835, /^FR\|Auvergne-Rhône-Alpes\|Lyon/], [63.07, -151, /^US\|Alaska\|/], [61.2, -149.9, 'US|Alaska|Anchorage'],
    [35.68, 139.76, /^JP\|Tokyo\|/], [48.58, 7.75, /^FR\|Grand Est\|Strasbourg/], [48.573, 7.815, /^DE\|/], [51.5, -0.12, /^GB\|England\|/], [37.74, -119.57, /^US\|California\|/],
    [42.28, -83.0, /^CA\|Ontario\|/], [42.35, -83.06, /^US\|Michigan\|/], [47.56, 7.59, /^CH\|/], // cities that touch a border
    [-16.8, 179.99, /^FJ\|/], [-16.8, -179.99, /^FJ\|/],
  ]) assert.match(placeOf(lat, lon), place instanceof RegExp ? place : new RegExp(`^${place.replaceAll('|', '\\|')}$`), `${lat}, ${lon}`);
  for (const [lat, lon] of [[0, 0], [30, -45], [undefined, undefined], [null, 5], [NaN, 1], [95, 10], ['50', {}]]) assert.equal(placeOf(lat, lon), '', `${lat}, ${lon}`);
});
