// Names and search for places such as 'US|Alaska|Anchorage' (country, region, town). Shorter keys mean the whole region or country.
const LANGUAGES = [...new Set(['en', ...(globalThis.navigator?.languages ?? [])])];
const COUNTRY = LANGUAGES.map(l => new Intl.DisplayNames([l], { type: 'region' }));
const ALSO = { US: 'america usa us states', GB: 'uk great britain', NL: 'holland', AE: 'uae', KR: 'korea', KP: 'korea', TR: 'turkey', BA: 'bosnia', PS: 'palestine', CI: 'ivory coast', VA: 'vatican' };

export function placeName(key) {
  const [country, region, town] = key.split('|');
  return [town, region !== town && region, COUNTRY[0].of(country)].filter(Boolean).join(', ');
}

const words = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const country = code => words([...COUNTRY.map(c => c.of(code)), ALSO[code] ?? ''].join(' '));

/** places: [{ place, count }] as the server lists them. Returns [{ key, count, exact }], best first. exact: whole words were typed. */
export function findPlaces(places, text) {
  const asked = words(text).filter(w => !['the', 'in', 'of', 'from', 'republic'].includes(w)), total = new Map();
  if (!asked.length) return [];
  for (const { place, count } of places) {
    const parts = place.split('|');
    for (let n = 1; n <= parts.length; n++) {
      const key = parts.slice(0, n).join('|');
      if (parts[n - 1]) total.set(key, (total.get(key) ?? 0) + count);
    }
  }
  const found = [];
  for (const [key, count] of total) {
    const parts = key.split('|'), names = parts.map((p, i) => i ? words(p) : country(p)), own = names.at(-1), all = names.flat();
    // "Paris France" finds Paris, but "France" does not list every town in it.
    if (!asked.every(w => all.some(n => n.startsWith(w))) || !asked.some(w => own.some(n => n.startsWith(w)))) continue;
    found.push({ key, count, exact: asked.every(w => all.includes(w)), level: parts.length });
  }
  return found.sort((a, b) => b.exact - a.exact || a.level - b.level || b.count - a.count);
}
