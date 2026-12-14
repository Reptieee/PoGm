// "Found by Qwen": a short, fixed list of tags, made from the things Qwen saw. Separate from the user's own tags.
import { transaction } from './db.js';

/** Raise this after changing the lists below. Then every photo gets its tags again, without Qwen. */
const VERSION = 1;
const CAR = 'car automobile sedan suv jeep taxi cab hatchback limousine minivan pickup', CAT = 'cat kitten kitty', DOG = 'dog puppy poodle retriever husky bulldog terrier shepherd dachshund corgi';
const BIRD = 'bird duck goose swan eagle hawk parrot owl seagull pigeon penguin flamingo peacock', SNOW = 'snow snowman snowflake glacier';
const PLANT = 'flower tulip rose daisy sunflower blossom bouquet orchid lily petal';
const LISTS = {
  human: 'human person people man men woman women boy girl child children kid baby toddler adult teenager crowd selfie runner hiker climber swimmer diver surfer skier cyclist dancer soldier',
  animal: `animal pet ${CAT} ${DOG} ${BIRD} horse pony cow sheep goat pig fish shark dolphin whale rabbit hamster lion tiger leopard bear elephant giraffe zebra monkey deer fox wolf chicken rooster snake lizard turtle frog insect butterfly bee spider`,
  cat: CAT, dog: DOG, bird: BIRD,
  vehicle: `vehicle ${CAR} truck van bus motorcycle motorbike scooter bicycle bike train tram subway plane airplane aircraft helicopter boat ship yacht sailboat canoe kayak tractor`,
  car: CAR,
  food: 'food meal dish pizza burger hamburger cake bread sandwich pasta noodle rice soup salad sushi steak meat cheese egg fries cookie dessert chocolate candy fruit apple banana strawberry grape vegetable tomato snack breakfast',
  drink: 'drink beverage coffee tea juice beer wine soda cola milk cocktail milkshake smoothie',
  book: 'book textbook novel', phone: 'phone smartphone cellphone iphone', computer: 'computer laptop pc monitor keyboard',
  game: 'game videogame gameplay minecraft roblox fortnite', drawing: 'drawing cartoon comic illustration sketch painting anime manga',
  flower: PLANT, nature: `nature mountain forest woods jungle tree river lake waterfall hill valley desert field meadow canyon beach sea ocean ${SNOW}`,
  sea: 'sea ocean beach coast shore', snow: SNOW, building: 'building house tower skyscraper church castle cottage villa temple cathedral mosque bridge', toy: 'toy doll lego plush plushie',
};
/** Things that are not what their last word says. */
const INSTEAD = { 'hot dog': 'food', 'teddy bear': 'toy', 'stuffed animal': 'toy', 'fried chicken': 'food', 'roast chicken': 'food', 'gummy bear': 'food', 'tea light': null, 'rubber duck': 'toy', 'phone case': null };
const TAGS = new Map();
for (const [tag, words] of Object.entries(LISTS)) for (const w of words.split(' ')) (TAGS.get(w) ?? TAGS.set(w, new Set()).get(w)).add(tag);
const tagsOfWord = word => [word, word.replace(/s$/, ''), word.replace(/es$/, ''), word.replace(/ies$/, 'y'), word.replace(/ves$/, 'f')].map(w => TAGS.get(w)).find(Boolean) ?? [];

/** things and about: what words.js saved. 'black cat, coffee table' gives cat and animal, but not drink: the last word says what it is. */
// shortcut: English only, like Qwen's answers.
export function foundIn(things, about) {
  const found = new Set(), [description = '', ...people] = (about ?? '').toLowerCase().split(' · ');
  for (const thing of (things ?? '').toLowerCase().split(/,\s*/)) {
    const name = thing.replace(/s$/, '');
    if (name in INSTEAD) { if (INSTEAD[name]) found.add(INSTEAD[name]); continue; }
    if (/^(toy|plush|lego) /.test(thing)) { found.add('toy'); continue; }
    for (const tag of tagsOfWord(thing.match(/[\p{L}\p{N}]+/gu)?.at(-1) ?? '')) found.add(tag);
  }
  if (people.some(p => !/^\W*(none|nobody|no|n\/a|unknown)\b/.test(p))) found.add('human');
  // Qwen says what kind of picture it is in the description, not among the things.
  if (/\b(video ?games?|gameplay|minecraft|roblox|fortnite)\b/.test(description)) found.add('game');
  if (/\b(cartoon|comic|drawing|illustration|illustrated|anime|manga|sketch)\b/.test(description)) found.add('drawing');
  return [...found];
}

/** Writes the tags of photos. Runs inside a transaction. What the user removed (off=1) stays removed. */
export function found(db) {
  const drop = db.prepare('DELETE FROM found WHERE media_id=? AND off=0'), put = db.prepare('INSERT OR IGNORE INTO found(media_id, name) VALUES(?, ?)');
  const done = db.prepare('UPDATE seen SET tagged=? WHERE media_id=?');
  return (id, things, about) => {
    drop.run(id);
    for (const name of foundIn(things, about)) put.run(id, name);
    done.run(VERSION, id);
  };
}

/** Photos that Qwen read before these tags existed, or before the lists changed. */
export async function fillFound(db) {
  const write = found(db), next = db.prepare('SELECT media_id id, things, about FROM seen WHERE tagged IS NOT ? LIMIT 200');
  for (;;) {
    const n = transaction(db, () => { const todo = next.all(VERSION); for (const r of todo) write(r.id, r.things, r.about); return todo.length; });
    if (!n) return;
    await new Promise(r => setImmediate(r)); // the gallery stays quick meanwhile
  }
}
