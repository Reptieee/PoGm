import sharp from 'sharp';

/** OKLab: a colour space where distance matches what people see. Takes 0-255 values. */
export function oklab(r, g, b) {
  const [R, G, B] = [r, g, b].map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

const SIZE = 48, COLORS = 16, MERGE = 0.045;
const distance = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * Moves a colour to where the eye puts it. Orange cloth in shadow measures almost black, but still looks orange,
 * so colour counts for more the darker it is. The limit of 0.25 keeps noise in real black from turning into colour.
 */
const seen = ([L, a, b]) => { const k = 0.6 / Math.max(L, 0.25); return [L * 0.7, a * k, b * k]; };

/**
 * Finds up to 16 main colours of a picture. Returns 4 bytes each: red, green, blue, share in percent.
 * Starts from the most different pixels, so a small red flower in a green field still counts.
 */
export async function palette(image) {
  const { data } = await sharp(image).flatten({ background: '#fff' }).toColourspace('srgb').resize(SIZE, SIZE, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const pixels = [];
  for (let i = 0; i < data.length; i += 3) pixels.push({ rgb: [data[i], data[i + 1], data[i + 2]], lab: seen(oklab(data[i], data[i + 1], data[i + 2])) });

  let centers = [pixels[0].lab];
  const nearest = pixels.map(() => Infinity);
  while (centers.length < COLORS) {
    let far = 0;
    pixels.forEach((p, i) => { nearest[i] = Math.min(nearest[i], distance(p.lab, centers.at(-1))); if (nearest[i] > nearest[far]) far = i; });
    centers.push(pixels[far].lab);
  }
  let groups;
  for (let round = 0; round < 8; round++) {
    groups = centers.map(() => ({ n: 0, rgb: [0, 0, 0], lab: [0, 0, 0] }));
    for (const p of pixels) {
      let best = 0, least = Infinity;
      for (let c = 0; c < centers.length; c++) { const d = distance(p.lab, centers[c]); if (d < least) { least = d; best = c; } }
      const g = groups[best];
      g.n++;
      for (let k = 0; k < 3; k++) { g.rgb[k] += p.rgb[k]; g.lab[k] += p.lab[k]; }
    }
    centers = groups.map((g, i) => g.n ? g.lab.map(v => v / g.n) : centers[i]);
  }
  const merged = [];
  for (const g of groups.filter(g => g.n).sort((a, b) => b.n - a.n)) {
    const same = merged.find(m => distance(m.lab.map(v => v / m.n), g.lab.map(v => v / g.n)) < MERGE ** 2);
    if (same) { same.n += g.n; for (let k = 0; k < 3; k++) { same.rgb[k] += g.rgb[k]; same.lab[k] += g.lab[k]; } }
    else merged.push(g);
  }
  return Buffer.from(merged.sort((a, b) => b.n - a.n).map(g => [...g.rgb.map(v => Math.round(v / g.n)), Math.round(g.n / pixels.length * 100)])
    .filter(c => c[3] >= 1).flat());
}

/** [{ hex: '#aabbcc', share: 40 }] */
export function readPalette(blob) {
  const out = [];
  for (let i = 0; i < (blob?.length ?? 0); i += 4) out.push({ hex: '#' + Buffer.from(blob.subarray(i, i + 3)).toString('hex'), share: blob[i + 3] });
  return out;
}

/**
 * Makes a test for one colour. Hue decides first, then how strong the colour is, then how light.
 * So "orange" finds orange cloth in shadow, and "brown" finds only weak, darker orange.
 */
export function colorTest(hex) {
  const about = (...rgb) => { const lab = oklab(...rgb), [, a, b] = seen(lab); return { L: lab[0], a, b, C: Math.hypot(a, b) }; };
  const want = about(...Buffer.from(hex.slice(1), 'hex')), neutral = want.C < 0.03;
  // Red, orange, brown and yellow sit close together, and people tell them apart easily.
  const turn = Math.atan2(want.b, want.a) / (Math.PI / 180), warm = turn > -10 && turn < 110;
  const same = c => {
    const dark = c.L < 0.2; // looks black, whatever its hue
    if (neutral) return (dark || c.C < 0.04) && Math.abs(Math.max(c.L, 0.2) - Math.max(want.L, 0.2)) < 0.16;
    if (dark || c.C < 0.045) return false; // too grey to have a real hue
    const hue = Math.acos(Math.min(1, Math.max(-1, (want.a * c.a + want.b * c.b) / (want.C * c.C)))) / (Math.PI / 180);
    const strength = Math.log2(c.C / want.C), light = c.L - want.L;
    return Math.hypot(hue / (warm ? 13 : 34), strength / (strength > 0 || !warm ? 1.2 : 0.8), light / (c.C > 0.11 ? 0.8 : 0.3)) <= 1;
  };
  return blob => {
    let share = 0;
    for (let i = 0; i < (blob?.length ?? 0); i += 4) if (same(about(blob[i], blob[i + 1], blob[i + 2]))) share += blob[i + 3];
    return share >= 2 ? 1 : 0; // less than that is hard to notice
  };
}
