// Makes app/server/places.gz from two files of geonames.org: node app/tools/places.js cities5000.txt admin1CodesASCII.txt
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const rows = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => line.split('\t'));
const [cities, regions] = process.argv.slice(2).map(rows);
const region = new Map(regions.map(([code, name]) => [code, name])), groups = new Map();
for (const [, name, , , lat, lon, , type, country, , admin, , , , people] of cities) {
  if (/^PPL[XQHW]$/.test(type)) continue; // parts of a city, and places where nobody lives any more
  const key = `${country}|${region.get(`${country}.${admin}`) ?? ''}`;
  (groups.get(key) ?? groups.set(key, []).get(key)).push(`${name}\t${(+lat).toFixed(3)}\t${(+lon).toFixed(3)}\t${Math.max(1, Math.round(people / 1000))}`);
}
const text = [...groups].sort(([a], [b]) => a < b ? -1 : 1).map(([key, list]) => `=${key}\n${list.join('\n')}`).join('\n');
writeFileSync(join(import.meta.dirname, '../server/places.gz'), gzipSync(text, { level: 9 }));
