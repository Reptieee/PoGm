// Turns a GPS position into the name of a place, without internet. The list of towns comes from geonames.org (CC BY 4.0).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { transaction } from './db.js';

const FAR = 5; // degrees, about 550 km. Further away from any town is open sea or ice.
let towns;
function load() {
  const names = [], lats = [], lons = [], pulls = [];
  let area;
  for (const line of gunzipSync(readFileSync(join(import.meta.dirname, 'places.gz'))).toString().split('\n')) {
    if (line[0] === '=') { area = line.slice(1); continue; }
    const [name, lat, lon, thousands] = line.split('\t');
    names.push(`${area}|${name}`); lats.push(+lat); lons.push(+lon); pulls.push(Math.sqrt(thousands));
  }
  return { names, lats: Float32Array.from(lats), lons: Float32Array.from(lons), pulls: Float32Array.from(pulls), known: new Map() };
}

/** 'US|Alaska|Anchorage' (country code, region, town), or '' if the position is missing or far from everything. */
// shortcut: takes the country of the nearest town, so a photo next to a border can end up on the other side. Add border shapes if that matters.
export function placeOf(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (!lat && !lon)) return ''; // 0, 0 is how Google and some phones write "unknown"
  towns ??= load();
  const key = lat.toFixed(3) + ' ' + lon.toFixed(3);
  if (towns.known.has(key)) return towns.known.get(key);
  const { names, lats, lons, pulls } = towns, narrow = Math.cos(lat * Math.PI / 180);
  let best = -1, least = Infinity;
  for (let i = 0; i < names.length; i++) {
    const y = lats[i] - lat;
    let x = Math.abs(lons[i] - lon);
    if (x > 180) x = 360 - x;
    const far = y * y + x * x * narrow * narrow, d = (far + 0.0004) / pulls[i]; // a large city reaches further, and wins within 2 km. Else its centre gets the name of a district.
    if (d < least && far < FAR * FAR) { least = d; best = i; }
  }
  const found = names[best] ?? '';
  towns.known.set(key, found);
  return found;
}

/** Libraries from an older version: names the places of photos that hold a position themselves. Google's positions come with the next scan. */
export async function fillPlaces(db) {
  const next = db.prepare(`SELECT id, exif FROM media WHERE id>? AND place IS NULL AND exif LIKE '%"latitude"%' ORDER BY id LIMIT 200`);
  const put = db.prepare('UPDATE media SET place=? WHERE id=?');
  for (let at = 0, todo; (todo = next.all(at)).length; at = todo.at(-1).id) {
    transaction(db, () => { for (const r of todo) { const x = JSON.parse(r.exif); put.run(placeOf(x.latitude, x.longitude), r.id); } });
    await new Promise(r => setImmediate(r)); // the gallery stays quick meanwhile
  }
}
