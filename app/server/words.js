import { transaction } from './db.js';
import { found } from './found.js';

/**
 * Searching for a word on the left also finds the words on the right, because Qwen may have picked one of those.
 * This repeats, so "vehicle" finds a sedan through "car". It does not work backwards: "dog" finds a puppy, but "puppy" does not find every dog.
 */
const ALSO = {
  human: 'person people man woman boy girl child kid baby character player runner climber diver swimmer hiker surfer rider dancer driver soldier',
  animal: 'cat kitten dog puppy bird horse cow sheep pig fish rabbit lion tiger bear elephant monkey deer fox wolf duck chicken snake insect butterfly',
  cat: 'kitten', dog: 'puppy', bird: 'duck eagle parrot owl seagull pigeon chicken',
  vehicle: 'car truck van bus taxi motorcycle motorbike scooter bicycle bike train tram plane airplane aircraft biplane helicopter boat ship tractor',
  car: 'automobile sedan suv taxi jeep', bike: 'bicycle', motorcycle: 'motorbike scooter', boat: 'ship sailboat yacht canoe kayak', plane: 'airplane aircraft biplane jet',
  sea: 'ocean', beach: 'shore seaside coast', mountain: 'peak hill', forest: 'woods jungle', tree: 'palm pine oak', flower: 'tulip rose daisy sunflower blossom', plant: 'flower tree grass leaf',
  house: 'home cottage villa', building: 'house tower skyscraper church castle', food: 'meal dish pizza burger cake bread fruit salad soup sandwich pasta', drink: 'coffee tea juice beer wine soda',
  phone: 'smartphone', computer: 'laptop pc desktop', gun: 'pistol rifle', weapon: 'gun pistol rifle sword knife', glasses: 'sunglasses goggles', hat: 'cap beanie helmet',
  skeleton: 'skull bones', drawing: 'comic cartoon illustration sketch', game: 'roblox minecraft gameplay', screenshot: 'screen', happy: 'smiling laughing', night: 'dark',
};
for (const [same, as] of [['person', 'human'], ['people', 'human'], ['someone', 'human'], ['somebody', 'human'], ['ocean', 'sea'], ['bicycle', 'bike'], ['airplane', 'plane'], ['automobile', 'car'], ['laptop', 'computer'], ['comic', 'drawing']]) ALSO[same] = `${as} ${ALSO[as]}`;

const SKIP = new Set('a an and the in on of at to with is are my some photo photos picture pictures image images video videos'.split(' '));
const split = text => text.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const single = w => ALSO[w] ? w : [w.replace(/s$/, ''), w.replace(/ies$/, 'y'), w.replace(/es$/, '')].find(x => ALSO[x]);

function also(word, found = new Set()) {
  for (const w of ALSO[single(word)]?.split(' ') ?? []) if (!found.has(w)) also(w, found.add(w));
  return found;
}

/** Turns typed words into a full-text query. All words must match. Returns null if there is nothing to look for. */
export function wordQuery(text) {
  const all = split(text), words = all.filter(w => !SKIP.has(w));
  return (words.length ? words : all).map(w => '(' + [...new Set([w, ...also(w)])].map(x => `"${x}"`).join(' OR ') + ')').join(' AND ') || null;
}

/** What Qwen saw in each picture. */
export function words(db) {
  // A row is out of date when its file was edited. FAT drives round times to 2 s.
  const join = `FROM media m LEFT JOIN seen s ON s.media_id=m.id WHERE m.missing=0 AND m.copy_of IS NULL AND m.thumbed=1
    AND (s.media_id IS NULL OR s.size<>m.size OR abs(s.mtime-m.mtime)>2000 OR (?<>'' AND s.model<>?))`;
  const count = db.prepare(`SELECT count(*) n ${join}`), next = db.prepare(`SELECT m.id, m.volume_id, m.path, m.kind, m.size, m.mtime, m.duration ${join} ORDER BY m.taken DESC`);
  const drop = db.prepare('DELETE FROM seen_text WHERE rowid=?'), put = db.prepare('INSERT INTO seen_text(rowid, body) VALUES(?, ?)');
  // The search index reports internal row numbers that do not fit in a normal number, and Node would throw.
  drop.setReadBigInts(true); put.setReadBigInts(true);
  const tag = found(db);
  /** The searchable text of a row in seen. People come after a ' · ' in about. */
  const body = r => split([r.about, r.things, r.words, r.about?.includes(' · ') && 'human'].filter(Boolean).join(' ')).join(' ');
  const copy = db.prepare(`INSERT OR IGNORE INTO seen(media_id, size, mtime, model, about, things, words, tagged)
    SELECT m.id, m.size, m.mtime, s.model, s.about, s.things, s.words, s.tagged FROM seen s, media m WHERE s.media_id=:from AND m.id=:to AND s.error IS NULL RETURNING about, things, words`);
  const copyTags = db.prepare('INSERT OR IGNORE INTO found(name, media_id, off) SELECT name, :to, off FROM found WHERE media_id=:from');
  const save = db.prepare(`INSERT OR REPLACE INTO seen(media_id, size, mtime, model, about, things, words, error) VALUES(:id, :size, :mtime, :model, :about, :things, :words, :error)`);
  return {
    /** better: also counts pictures that another model read. */
    left: (better = '') => count.get(better, better).n,
    pending: (better = '') => next.all(better, better),
    /** answer: { description, people, things, text }, or { error } if the picture cannot be read. */
    save: ({ id, size, mtime }, model, answer) => transaction(db, () => {
      const things = [...new Set((answer.things ?? []).map(t => t.toLowerCase().trim()).filter(Boolean))];
      const row = { id, size, mtime, model, about: [answer.description, ...(answer.people ?? [])].filter(Boolean).join(' · ') || null, things: things.join(', ') || null, words: answer.text?.trim().replace(/^\W*(empty|none|n\/a)\W*$/i, '') || null, error: answer.error ?? null };
      save.run(row);
      tag(id, row.things, row.about);
      drop.run(id);
      if (!row.error) put.run(id, body(row));
    }),
    /** Another file of the same photo is shown from now on. Saves reading it again. Runs inside a transaction. */
    give(pair) {
      const row = copy.get(pair);
      if (!row) return; // not read yet, or the other one was read too
      copyTags.run(pair);
      drop.run(pair.to);
      put.run(pair.to, body(row));
    },
    of: id => db.prepare('SELECT about, things, words, error FROM seen WHERE media_id=?').get(id),
  };
}
