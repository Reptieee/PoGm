/** Calls the gallery server. Throws an Error with a message fit to show. */
export async function api(path, body) {
  let res;
  try {
    res = await fetch('/api/' + path, body && { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  } catch { throw new Error('The gallery is no longer running. Open it again from its start file.'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

/** el('button.icon', { title: 'x' }, child, 'text'). Text is never parsed as HTML, because file names can hold anything. */
export function el(spec, props = {}, ...children) {
  const [tag, ...classes] = spec.split('.');
  const node = Object.assign(document.createElement(tag), props);
  if (classes.length) node.className = classes.join(' ');
  node.append(...children);
  return node;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

// "taken" holds camera clock time stored as UTC, so always format it as UTC.
const format = options => { const f = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...options }); return ms => f.format(ms); };
export const monthName = format({ month: 'long', year: 'numeric' });
export const shortDay = format({ day: 'numeric', month: 'short', year: 'numeric' });
export const dayName = format({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
export const fullDate = format({ dateStyle: 'full', timeStyle: 'short' });

export function bytes(n) {
  const unit = n ? Math.min(4, Math.floor(Math.log10(n) / 3)) : 0;
  return (n / 1000 ** unit).toLocaleString(undefined, { maximumFractionDigits: unit > 2 ? 1 : 0 }) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
}
export function clock(seconds) {
  const p = n => String(n).padStart(2, '0'), h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = Math.floor(seconds % 60);
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}
