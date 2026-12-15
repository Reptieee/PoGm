import { api, bytes, clock, dayName, el, icon, monthName } from './api.js';
import { Grid } from './grid.js';
import { Helper } from './helper.js';
import { colorName, Organizer } from './organize.js';
import { Palette } from './palette.js';
import { placeName } from './places.js';
import { slimBar } from './slimbar.js';
import { Themes } from './theme.js';
import { Viewer } from './viewer.js';

const $ = s => document.querySelector(s);
const settings = { rowHeight: 200, squares: false, sidebar: true, stats: true, status: true, info: false, ...await api('settings') };
let saving;
const save = () => { clearTimeout(saving); saving = setTimeout(() => api('settings', settings).catch(report), 400); };

const NONE = { kind: 'all', folder: null, album: null, tags: [], found: [], colors: [], name: '', shows: '', place: '', shots: null, copies: false };
const filter = { ...NONE }, picked = new Set();
let lib, anchor = 0, stale = false, status = { folders: [], scan: null }, notice = '', news = ''; // a problem, and something that went well
const report = e => { notice = e.message; drawStatus(); };

const viewer = new Viewer($('#viewer'), null, on => { settings.info = on; save(); });
const grid = viewer.grid = new Grid({ scroller: $('#scroller'), grid: $('#grid'), scrub: $('#scrub'), onClick: clickTile, onRow: pickRow, onMove: drawPosition, picked });
viewer.showInfo = settings.info;
grid.rowHeight = settings.rowHeight;
grid.squares = settings.squares;
const themes = new Themes(await api('themes'), settings, save, t => { $('#s-theme').textContent = t.name; grid.relayout(); });

const palette = new Palette($('#palette'));
const unfolded = new Set(settings.unfolded);
const organizer = new Organizer({ palette, filter, report, ask, closeAsk: () => askBox.close(), open: unfolded,
  onFold: () => { settings.unfolded = [...unfolded].filter(id => organizer.album(id)); save(); },
  apply: patch => { Object.assign(filter, patch); organizer.draw(); drawFolders(); load().catch(report); },
  // A changed tag or collection can change what belongs on screen. Wait for the viewer, so its photo stays put.
  async changed() {
    if (viewer.dialog.open) { stale = true; await viewer.refresh(); }
    else if (filter.tags.length || filter.found.length || filter.album) await load();
  },
});
viewer.onTag = ids => organizer.tagMenu(ids);
viewer.onColor = hex => organizer.apply({ ...NONE, colors: [hex] });
viewer.onTagClick = name => organizer.apply({ ...NONE, tags: [name] });
viewer.onFoundClick = name => organizer.apply({ ...NONE, found: [name] });
viewer.onClose = () => { if (stale) { stale = false; organizer.changed().catch(report); } };

// --- library ---

function query(filter) {
  const q = new URLSearchParams();
  for (const key of ['folder', 'album', 'name', 'shows', 'place']) if (filter[key]) q.set(key, filter[key]);
  if (filter.copies) q.set('copies', 1);
  for (const t of filter.tags) q.append('tag', t);
  for (const t of filter.found) q.append('found', t);
  for (const c of filter.colors) q.append('color', c);
  return 'library?' + q;
}

async function load() {
  const start = performance.now();
  const turn = load.turn = (load.turn ?? 0) + 1, next = await api(query(filter));
  if (turn !== load.turn) return 0; // a newer filter is already on its way
  lib = next;
  show();
  return performance.now() - start;
}

const monthOf = ms => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth()); };
/** Puts the screenshots of each month into one box, at the start of that month. Returns [view, stacks] for the grid. */
function stackShots(all) {
  const view = [], stacks = new Map();
  for (let i = 0; i < all.length;) {
    const start = monthOf(lib.taken[all[i]]), shots = [], rest = [];
    for (; i < all.length && lib.taken[all[i]] >= start; i++) (lib.shot[all[i]] ? shots : rest).push(all[i]);
    if (shots.length) { stacks.set(view.length, shots); view.push(shots[0]); }
    for (const v of rest) view.push(v);
  }
  return [view, stacks];
}

function show() {
  const want = { photo: 0, video: 1 }[filter.kind], view = [];
  const open = v => !filter.shots || (lib.shot[v] && (filter.shots === 'all' || monthOf(lib.taken[v]) === filter.shots)); // shots: a month, or 'all'
  for (let i = 0; i < lib.id.length; i++) if ((want === undefined || lib.video[i] === want) && open(i)) view.push(i);
  const plain = !(filter.copies || filter.shots || filter.album || filter.tags.length || filter.found.length || filter.colors.length || filter.name || filter.shows || filter.place);
  const back = show.shots && !filter.shots;
  show.shots = filter.shots;
  grid.setItems(lib, ...(plain ? stackShots(view) : [view]));
  if (back) grid.setFocus(grid.focus); // at the box again
  const here = new Set(view.map(v => lib.id[v]));
  for (const id of picked) if (!here.has(id)) picked.delete(id); // never change photos the user cannot see

  const videos = lib.video.reduce((a, b) => a + b, 0), count = { all: lib.id.length, photo: lib.id.length - videos, video: videos };
  for (const b of document.querySelectorAll('[data-filter]')) {
    b.setAttribute('aria-pressed', b.dataset.filter === filter.kind);
    b.querySelector('output').textContent = count[b.dataset.filter].toLocaleString();
  }
  const online = status.folders.filter(f => f.online).length;
  $('#stats').replaceChildren(...[
    ['Photos', count.photo.toLocaleString(), lib.id.length ? `${dayName(lib.taken.at(-1))} to ${dayName(lib.taken[0])}` : 'None yet'],
    ['Videos', videos.toLocaleString(), videos ? `${clock(lib.duration.reduce((a, b) => a + b, 0))} in total` : 'None yet'],
    ['Originals', bytes(lib.bytes), 'Stay on their own drives'],
    ['Folders', `${online} / ${status.folders.length}`, online === status.folders.length ? 'All connected' : 'Some drives are not connected'],
  ].map(([name, value, note]) => el('div.stat', {}, el('h3', { textContent: name }), el('strong', { textContent: value }), el('small', { textContent: note }))));

  const fresh = !status.folders.length;
  $('#empty').hidden = view.length > 0;
  const filtered = filters().length > 0;
  $('#empty [data-run=clearFilters]').hidden = !filtered;
  $('#empty h2').textContent = fresh ? 'Add your first folder' : 'Nothing here';
  $('#empty p').textContent = fresh ? 'Pick a folder on this computer or on an external drive. Your files stay where they are.'
    : filtered ? 'No photo or video matches all of these filters.' + (filter.shows && status.reader?.left ? ` ${status.reader.left.toLocaleString()} are not read yet.` : '') : filter.kind === 'video' ? 'There are no videos in this view.' : status.folders.some(f => f.hidden) ? 'There are no photos in the folders you show. Press the eye next to a folder to show it again.' : 'There are no photos in this view.';
  $('#empty [data-run=add]').hidden = !fresh;
  drawChips();
  drawPicked();
  drawPanels();
}

// --- filters and selection ---

/** Active filters as [label, remove, colour]. */
function filters() {
  const folder = status.folders.find(f => f.id === filter.folder), album = organizer.album(filter.album);
  return [
    ...(filter.copies ? [['Duplicates', () => organizer.apply({ copies: false })]] : []),
    ...(filter.shots ? [[filter.shots === 'all' ? 'Screenshots' : `Screenshots, ${monthName(filter.shots)}`, () => organizer.apply({ shots: null })]] : []),
    ...(filter.place ? [[placeName(filter.place), () => organizer.apply({ place: '' })]] : []),
    ...(filter.shows ? [[`Showing ${filter.shows}`, () => organizer.apply({ shows: '' })]] : []),
    ...(filter.name ? [[`"${filter.name}"`, () => organizer.apply({ name: '' })]] : []),
    ...(folder ? [[folder.name, () => organizer.apply({ folder: null })]] : []),
    ...(album ? [[organizer.albumPath(album), () => organizer.apply({ album: null })]] : []),
    ...filter.tags.map(t => ['#' + t, () => organizer.toggle('tags', t)]),
    ...filter.found.map(t => [`#${t} (Qwen)`, () => organizer.toggle('found', t)]),
    ...filter.colors.map(c => [colorName(c), () => organizer.toggle('colors', c), c]),
  ];
}

function drawChips() {
  const list = filters();
  $('#chips').hidden = !list.length;
  $('#chips').replaceChildren(...list.map(([label, remove, color]) => {
    const chip = el('button.chip', { title: 'Remove this filter', onclick: remove }, el('span', { textContent: label }), icon('close'));
    chip.setAttribute('aria-label', `Remove filter ${label}`);
    if (color) { const dot = el('i.dot'); dot.style.background = color; chip.prepend(dot); }
    return chip;
  }), ...(list.length > 1 ? [el('button.chip', { textContent: 'Clear all', onclick: () => organizer.apply(NONE) })] : []));
}

function drawPicked() {
  $('#picked').hidden = !picked.size;
  $('#picked strong').textContent = `${picked.size.toLocaleString()} selected`;
  $('#picked [data-run=uncollect]').hidden = !filter.album;
  $('#picked [data-run=keep]').hidden = !filter.copies;
  document.body.classList.toggle('picking', picked.size > 0);
  grid.drawPicked();
}
function pick(i) {
  if (grid.view[i] === undefined) return;
  const ids = grid.ids(i), all = ids.every(id => picked.has(id));
  for (const id of ids) if (all) picked.delete(id); else picked.add(id);
  anchor = i;
  drawPicked();
}
/** Selects the whole row, or unselects it if all of it was selected. */
function pickRow(i) {
  if (!grid.view.length || !grid.rowItems(i).length) return;
  const ids = grid.rowItems(i).map(k => grid.id(k)), all = ids.every(id => picked.has(id));
  for (const id of ids) if (all) picked.delete(id); else picked.add(id);
  anchor = i;
  drawPicked();
}
function pickAll() {
  for (let i = 0; i < grid.view.length; i++) if (!grid.stacks.has(i)) picked.add(grid.id(i)); // a box has its own check
  drawPicked();
}
function clickTile(i, e) {
  if (e.shiftKey && picked.size) {
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) if (!grid.stacks.has(k)) picked.add(grid.id(k));
    drawPicked();
  } else if (picked.size || e.ctrlKey || e.metaKey || e.target.closest('.check')) pick(i);
  else if (grid.stacks.has(i)) organizer.apply({ shots: monthOf(grid.lib.taken[grid.view[i]]) });
  else viewer.show(i);
}
/** The selection, or else the photo in focus. */
const target = () => picked.size ? [...picked] : grid.view.length && !grid.stacks.has(grid.focus) ? [grid.id()] : [];
const unpick = () => { picked.clear(); drawPicked(); };

// --- scanning ---

async function poll() {
  let wait = 5000;
  try {
    const was = status;
    status = await api('status');
    if (notice && !status.scan?.error) notice = '';
    if (JSON.stringify(was.folders) !== JSON.stringify(status.folders)) { drawFolders(); if (lib) show(); }
    if (status.reader?.running) {
      wait = 1000;
      if (Date.now() > (poll.tags ?? 0)) { poll.tags = Date.now() + 15_000; await organizer.refresh(); } // new tags appear while Qwen reads
    } else if (was.reader?.running) { await organizer.refresh(); if (filter.shows || filter.found.length) await load(); }
    if (status.scan?.running) {
      wait = 1000;
      // Show new photos while scanning, but spend little time on it in a large library.
      if (poll.seen !== status.scan.counts?.found && Date.now() > (poll.next ?? 0)) { poll.seen = status.scan.counts?.found; poll.next = Date.now() + Math.max(3000, 20 * await load()); }
    } else if (was.scan?.running || (was.copies && JSON.stringify(was.scan?.counts) !== JSON.stringify(status.scan?.counts))) await Promise.all([organizer.refresh(), load()]); // also a scan that another tab started
    drawStatus();
    drawCopies();
  } catch (e) { report(e); }
  clearTimeout(poll.timer);
  poll.timer = setTimeout(poll, wait);
}

async function scan(folder) {
  await api('scan', { folder });
  notice = '';
  await poll();
}

async function hideFolder(f) {
  await api('folder', { id: f.id, hidden: !f.hidden });
  if (filter.folder === f.id) filter.folder = null;
  await Promise.all([poll(), organizer.refresh()]);
  await load();
}

function drawFolders() {
  $('#folders').replaceChildren(...status.folders.map(f => {
    const open = el('button', { title: f.path, onclick: () => organizer.apply({ folder: filter.folder === f.id ? null : f.id }) },
      icon('folder'), el('span', { textContent: f.name }), el('i' + (f.online ? '.on' : ''), { title: f.online ? 'Connected' : 'Not connected' }));
    open.setAttribute('aria-pressed', filter.folder === f.id);
    const sync = el('button.icon', { title: 'Scan for changes', disabled: !f.online, onclick: () => scan(f.path).catch(report) }, icon('sync'));
    sync.setAttribute('aria-label', `Scan ${f.name} for changes`);
    const eye = el('button.icon', { title: f.hidden ? 'Show in the library' : 'Hide from the library', onclick: () => hideFolder(f).catch(report) }, icon(f.hidden ? 'eye-off' : 'eye'));
    eye.setAttribute('aria-label', `${f.hidden ? 'Show' : 'Hide'} ${f.name}`);
    return el('div.row' + (f.hidden ? '.off' : ''), {}, open, eye, sync);
  }));
}

function drawStatus() {
  const s = status.scan, c = s?.counts, n = x => (x ?? 0).toLocaleString();
  let text = 'Ready';
  if (s?.running) text = c ? `Scanning ${s.folder}: ${n(c.found)} found, ${n(c.indexed)} added` : `Opening ${s.folder}`;
  else if (s?.error) text = s.error;
  else if (s?.stopped) text = 'Scan stopped. Scan the folder again to continue.';
  else if (c) text = [`Scan finished: ${n(c.indexed)} added, ${n(c.unchanged)} unchanged`, c.moved && `${n(c.moved)} moved`, c.missing && `${n(c.missing)} missing`, c.failed && `${n(c.failed)} unreadable`,
    c.albums && `${n(c.albums)} Google ${c.albums === 1 ? 'album' : 'albums'} added`, c.copies && `${n(c.copies)} ${c.copies === 1 ? 'copy' : 'copies'} hidden`,
    c.retryLater && `${n(c.retryLater)} skipped for now`, c.unreadable.length && `${n(c.unreadable.length)} folders could not be opened`].filter(Boolean).join(', ');
  const r = status.reader, read = $('#read');
  $('#ask').hidden = !r;
  if (!s?.running && r?.running) text = r.done ? `Reading photos: ${n(r.done)} of ${n(r.total)}` : 'Starting Qwen. This can take a minute from a USB stick.';
  else if (!s?.running && r?.error) text = r.error;
  else if (!s?.running && r?.finished) text = [`${n(r.done)} read`, r.failed && `${n(r.failed)} unreadable`, r.offline && `${n(r.offline)} skipped, not connected`].filter(Boolean).join(', ');
  if (s?.running || r?.running) news = '';
  text = news || text;
  read.hidden = !r || (!r.running && !r.left);
  read.dataset.run = r?.running ? 'stopRead' : 'read';
  read.querySelector('span').textContent = r?.running ? 'Stop reading' : `Read ${n(r?.left)} ${r?.left === 1 ? 'photo' : 'photos'}`;
  const state = $('#s-state');
  if (state.textContent !== (notice || text)) state.textContent = notice || text;
  $('#status').dataset.state = notice || s?.error || (r?.error && !r.running) ? 'error' : !s?.running && r?.running && !r.done ? 'loading' : s?.running || r?.running ? 'busy' : 'ok';
  $('#s-stop').hidden = !s?.running;
}

const DAY = 864e5;
/** Among duplicates, the copies of the day in the middle of the screen are selected, and only those. So Delete is one key away. */
function pickDay() {
  if (!filter.copies || !lib?.extra) return (pickDay.day = null);
  const day = Math.floor(grid.middleDate() / DAY);
  if (day === pickDay.day) return;
  pickDay.day = day;
  picked.clear();
  for (let i = 0; i < lib.id.length; i++) if (lib.extra[i] && Math.floor(lib.taken[i] / DAY) === day) picked.add(lib.id[i]);
  drawPicked();
}

function drawPosition() {
  pickDay();
  const at = filter.copies ? grid.middleDate() : grid.topDate(); // among duplicates, the day whose copies are selected
  $('#s-date').textContent = at == null ? '' : dayName(at);
  $('#s-pos').textContent = grid.view.length ? `${(grid.focus + 1).toLocaleString()} / ${grid.view.length.toLocaleString()}` : '';
}

function drawPanels() {
  document.body.classList.toggle('no-side', !settings.sidebar);
  $('#stats').hidden = !settings.stats || !lib?.id.length;
  $('#status').hidden = !settings.status;
  $('#rowheight').value = settings.rowHeight;
  $('#rowheight').nextElementSibling.textContent = settings.rowHeight + ' px';
  $('#squares').checked = settings.squares;
  for (const box of document.querySelectorAll('[data-show]')) box.checked = settings[box.dataset.show];
  grid.rowHeight = settings.rowHeight;
  grid.squares = settings.squares;
  grid.relayout();
}
const change = patch => { Object.assign(settings, patch); drawPanels(); save(); };
$('#rowheight').addEventListener('input', e => change({ rowHeight: +e.target.value }));
$('#reader').value = settings.reader ?? 'auto';
$('#reader').addEventListener('change', e => change({ reader: e.target.value }));
$('#squares').addEventListener('change', e => change({ squares: e.target.checked }));
for (const box of document.querySelectorAll('[data-show]')) box.addEventListener('change', () => change({ [box.dataset.show]: box.checked }));

// --- folder picker ---

const picker = $('#picker');
let chosen = '';
async function browse(path) {
  const error = picker.querySelector('.error');
  error.textContent = '';
  try {
    const here = await api('browse?path=' + encodeURIComponent(path));
    chosen = here.path;
    picker.querySelector('.path').textContent = here.path || 'Choose a drive';
    $('#pick').disabled = !here.path;
    const up = here.parent != null ? [el('button', { onclick: () => browse(here.parent) }, icon('prev'), el('span', { textContent: 'Back' }))] : [];
    picker.querySelector('.list').replaceChildren(...up, ...here.folders.map(f => el('button', { onclick: () => browse(f.path) }, icon('folder'), el('span', { textContent: f.name }))),
      ...(here.folders.length ? [] : [el('p', { textContent: 'No folders inside this one.' })]));
    picker.querySelector('.list button')?.focus();
  } catch (e) { error.textContent = e.message; }
}
$('#pick').onclick = () => scan(chosen).then(() => picker.close(), e => { picker.querySelector('.error').textContent = e.message; });
picker.querySelector('[data-close]').onclick = () => picker.close();

// --- starting over ---

const askBox = $('#fresh');
/** buttons: [label, run, danger]. The first one is the safe choice and gets the focus. */
function ask(title, text, ...buttons) {
  $('#fresh-title').textContent = title;
  askBox.querySelector('p').textContent = text;
  const error = askBox.querySelector('.error');
  error.textContent = '';
  askBox.querySelector('footer').replaceChildren(...buttons.map(([label, run, danger], i) => el(danger ? 'button.danger' : i ? 'button' : 'button.cta', { textContent: label,
    onclick: async () => { try { await run(); } catch (e) { error.textContent = e.message; } } })));
  if (!askBox.open) askBox.showModal();
  askBox.querySelector('footer button').focus();
}
function erase() {
  const some = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  ask('Reset PoGm?', `This empties PoGm on this drive: the list of photos, ${some(organizer.tags.length, 'tag', 'tags')}, ${some(organizer.albums.length, 'collection', 'collections')}, what Qwen read, and your settings. You cannot undo this.

Your photo and video files are not deleted.`,
    ['Cancel', () => askBox.close()],
    ['Delete and start empty', async () => { clearTimeout(saving); await api('reset', {}); location.reload(); }, true]);
}
/** Deletes files from the drive, after asking. note: comes first in the question. look: shows the photos instead. */
async function remove(ids, note = '', look) {
  if (!ids.length) return;
  const plan = await api('delete', { ids, dry: true }), many = (n, one, more) => `${n.toLocaleString()} ${n === 1 ? one : more}`;
  const skipped = [plan.away && `${many(plan.away, 'file is', 'files are')} on a drive that is not connected`, plan.changed && `${many(plan.changed, 'file has', 'files have')} changed since the last scan`,
    plan.failed && `${many(plan.failed, 'file', 'files')} cannot be opened`].filter(Boolean).join(', and ');
  const left = skipped && `\n\nNot deleted: ${skipped}.`;
  if (!plan.files && skipped) throw new Error(`Nothing was deleted: ${skipped}.`);
  const viewing = viewer.dialog.open, at = viewer.index;
  const what = plan.files === 1 ? `"${plan.name}" (${bytes(plan.bytes)})` : `${many(plan.files, 'file', 'files')} (${bytes(plan.bytes)})`;
  ask(ids.length === 1 ? 'Delete this file for good?' : `Delete ${ids.length.toLocaleString()} photos and videos for good?`,
    (note && note + '\n\n') + (plan.files ? `${what} will be deleted from your drive, not moved to the Recycle Bin. You cannot undo this.` : 'This is already gone from the drive. PoGm will forget it.')
      + (plan.copies ? `\n\nThis includes ${many(plan.copies, 'hidden copy', 'hidden copies')} in other folders.` : '') + left,
    ['Cancel', () => askBox.close()],
    ...(look ? [['Show them first', async () => { await look(); askBox.close(); helper.dialog.close(); }]] : []),
    ['Delete for good', async () => {
      if (viewing) viewer.stage.replaceChildren(); // a playing video would keep its file open
      for (const b of askBox.querySelectorAll('button')) b.disabled = true;
      const done = await api('delete', { ids, dry: false }).finally(() => { for (const b of askBox.querySelectorAll('button')) b.disabled = false; });
      askBox.close();
      helper.dialog.close();
      for (const id of ids) picked.delete(id);
      await Promise.all([organizer.refresh(), load()]);
      const near = Math.min(at, grid.view.length - 1), next = grid.photo(near, 1) ?? grid.photo(near, -1);
      if (viewing) next === undefined ? viewer.dialog.close() : viewer.show(next);
      await poll();
      if (done.failed) report(new Error(`${many(done.failed, 'file', 'files')} could not be deleted. They may be open in another program, or the drive is write-protected.`));
    }, true]);
}
// --- duplicates ---

const files = n => `${n.toLocaleString()} ${n === 1 ? 'duplicate' : 'duplicates'}`;
/** The button in the top bar, and the question, which comes by itself only when there are more than last time. */
function drawCopies() {
  const n = status.copies.files, button = $('#copies');
  button.hidden = !n;
  button.querySelector('span').textContent = files(n);
  if (n < (settings.copiesSeen ?? 0)) change({ copiesSeen: n });
  if (n > (settings.copiesSeen ?? 0) && !status.scan?.running && !status.copied && !status.moved && !document.querySelector('dialog[open]')) askCopies();
}
function askCopies() {
  const { files: n, bytes: size } = status.copies;
  if (!n) return;
  change({ copiesSeen: n });
  ask('Duplicate images found', `${n === 1 ? 'One file on your drive is an exact copy' : `${n.toLocaleString()} files on your drive are exact copies`} of other photos or videos. That takes up ${bytes(size)}.

PoGm already shows each photo only once. "Delete" removes the extra files from the drive, and keeps one of each. "Show" lets you choose which one stays.`,
    ['Later', () => askBox.close()],
    ['Show', () => { askBox.close(); organizer.apply({ ...NONE, copies: true }); }],
    ['Delete', () => removeCopies(), true]);
}
/** ids: only these, or all of them. */
function removeCopies(ids) {
  if (ids && lib.extra) ids = ids.filter(id => lib.extra[lib.id.indexOf(id)]); // the files that stay are left alone
  const n = ids?.length ?? status.copies.files;
  if (!n) return report(new Error('These files stay. Select the ones marked "Copy" to delete them.'));
  ask(`Delete ${files(n)} for good?`, `One of each stays, with its tags and collections. PoGm first compares every file with the one that stays, so this can take a few minutes.

The extra files are deleted from your drive, not moved to the Recycle Bin. You cannot undo this.`,
    ['Cancel', () => askBox.close()],
    ['Delete for good', async () => {
      const buttons = [...askBox.querySelectorAll('button')], label = buttons.at(-1).textContent;
      for (const b of buttons) b.disabled = true;
      buttons.at(-1).classList.add('busy');
      buttons.at(-1).textContent = 'Comparing and deleting';
      if (viewer.dialog.open) viewer.dialog.close();
      const done = await api('copies/delete', ids ? { ids } : { all: true }).finally(() => { for (const b of buttons) b.disabled = false; buttons.at(-1).classList.remove('busy'); buttons.at(-1).textContent = label; });
      askBox.close();
      unpick();
      if (filter.copies && !ids) filter.copies = false;
      await Promise.all([organizer.refresh(), load()]);
      await poll();
      const left = [done.kept && `${done.kept.toLocaleString()} kept, because they changed or are not exactly the same`, done.away && `${done.away.toLocaleString()} on a drive that is not connected`, done.failed && `${done.failed.toLocaleString()} could not be deleted`].filter(Boolean);
      news = [`${files(done.files)} deleted, ${bytes(done.bytes)} free again`, ...left].join(', ');
      drawStatus();
    }, true]);
}

const askMoved = () => ask('Did you move your library here?', `PoGm found your photos on this drive too, at the same place as on the old one. It can use these from now on.

Your tags, collections and what Qwen read stay. Nothing changes on the old drive.`,
  ['Yes, use this drive', async () => { await api('moved', {}); askBox.close(); await Promise.all([organizer.refresh(), poll()]); await load(); }],
  ['Not now', () => askBox.close()],
  ...(status.copied ? [['Start empty', erase]] : []));
const askCopied = () => ask('This is a copy of PoGm', `It came with the library of another drive: its photo list, tags, collections and settings.

Keep it if this copy is for you. Start empty if it is for someone else. The PoGm you copied from does not change.

Moving to this drive? Copy your photos here too, into the same folders as before. PoGm finds them at its next start.`,
  ['Keep the library', async () => { await api('keep', {}); askBox.close(); }],
  ['Start empty', erase]);

// --- asking Qwen ---

const helper = new Helper($('#helper'), {
  ask, closeAsk: () => askBox.close(), remove,
  places: () => organizer.places, albums: () => organizer.albums, newest: () => lib?.taken[0], unread: () => status.reader?.left,
  find: part => api(query({ ...NONE, ...part })),
  /** kind: all, photos, videos or screenshots. when: from period(), or null. */
  async show(part, kind, when) {
    const month = when && when.to - when.from < 32 * 864e5;
    Object.assign(filter, NONE, part, { shots: kind === 'screenshots' ? month ? when.from : 'all' : null, kind: { photos: 'photo', videos: 'video' }[kind] ?? 'all' });
    organizer.draw();
    drawFolders();
    await load();
    if (when) grid.goTo(when);
  },
  picked: () => picked,
  pick(ids) { picked.clear(); for (const id of ids) picked.add(id); drawPicked(); },
  tag: (ids, name) => organizer.tag(ids, name),
  collect: (ids, id, name) => organizer.collect(ids, id, name),
});

// --- buttons and keys ---

const actions = {
  sidebar: () => change({ sidebar: !settings.sidebar }),
  palette: () => palette.open(search),
  ask: () => { if (status.reader) helper.open(); },
  copies: askCopies,
  keep: async () => {
    try { await api('copies/keep', { ids: [...picked] }); } catch (e) { return report(e); }
    unpick();
    pickDay.day = null;
    await Promise.all([organizer.refresh(), load()]);
    await poll();
  },
  newAlbum: () => organizer.newAlbum(),
  clearFilters: () => organizer.apply(NONE),
  tag: () => organizer.tagMenu(target()),
  editTags: () => organizer.manageTags([...picked]),
  collect: () => organizer.addToAlbum(target()),
  remove: () => {
    const ids = viewer.dialog.open ? [grid.id(viewer.index)] : target();
    if (filter.copies) removeCopies(ids); else remove(ids).catch(report); // among the duplicates, the photo itself stays
  },
  uncollect: () => organizer.removeFromAlbum(target()),
  unpick,
  customize: () => { const d = $('#customize'); d.hidden = !d.hidden; if (!d.hidden) d.querySelector('[aria-checked=true]').focus(); },
  reset: () => themes.reset(),
  erase,
  add: () => { picker.showModal(); browse(''); },
  stop: () => api('scan/stop', {}).then(poll).catch(report),
  read: () => { notice = ''; return api('read', {}).then(poll).catch(report); },
  stopRead: () => api('read/stop', {}).then(poll).catch(report),
  quit: () => api('quit', {}).then(() => { clearTimeout(poll.timer); document.body.append(el('p.bye', { textContent: 'PoGm is closed. Eject the stick before you unplug it.' })); }).catch(report),
};
const setKind = kind => { filter.kind = kind; filter.shots = null; show(); };
const size = step => change({ rowHeight: Math.min(360, Math.max(90, settings.rowHeight + step)) });

const search = {
  get hint() { return status.reader ? 'Search people, things, places, words or #tags' : 'Search places, colors, #tags or names'; },
  items: q => q ? [...organizer.suggest(q, status.reader), { title: `Files and folders named "${q}"`, run: () => organizer.apply({ name: q }) },
    ...(status.reader?.left && !status.reader.running ? [{ title: `Read ${status.reader.left.toLocaleString()} new photos first`, hint: 'Qwen', run: actions.read }] : [])] : [],
  get empty() { return status.reader ? 'Try "dog", "Alaska", "orange jacket", words on a sign, "blue" or a #tag.' : 'Try "orange", "#3b78d8", a #tag, or part of a file name.'; },
};

document.addEventListener('click', e => {
  const b = e.target.closest('[data-run], [data-filter]');
  if (b?.dataset.run) actions[b.dataset.run]();
  if (b?.dataset.filter) setKind(b.dataset.filter);
});

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!picker.open && !askBox.open && !helper.dialog.open && !$('#viewer').open) palette.dialog.open ? palette.dialog.close() : palette.open(search); return; }
  if (palette.dialog.open || picker.open || askBox.open || helper.dialog.open || e.target.matches('input, select')) return;
  const viewing = $('#viewer').open;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && !viewing) { e.preventDefault(); return pickAll(); }
  if (e.key === '#') { e.preventDefault(); organizer.tagMenu(viewing ? [grid.id(viewer.index)] : target()); return; } // some keyboards need Alt for #
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Delete') { e.preventDefault(); return actions.remove(); }
  if (viewing) { if (viewer.key(e)) e.preventDefault(); return; }
  if (e.key === 'Escape' && !$('#customize').hidden) { $('#customize').hidden = true; return; }
  if (e.key === 'Escape' && picked.size) return unpick();
  if (e.key === 'Escape' && filter.shots) return organizer.apply({ shots: null });
  const keys = {
    ArrowRight: () => grid.setFocus(grid.focus + 1), l: () => grid.setFocus(grid.focus + 1),
    ArrowLeft: () => grid.setFocus(grid.focus - 1), h: () => grid.setFocus(grid.focus - 1),
    ArrowDown: () => grid.setFocus(grid.vertical(1)), j: () => grid.setFocus(grid.vertical(1)),
    ArrowUp: () => grid.setFocus(grid.vertical(-1)), k: () => grid.setFocus(grid.vertical(-1)),
    Home: () => grid.setFocus(0), g: () => grid.setFocus(0),
    End: () => grid.setFocus(Infinity), G: () => grid.setFocus(Infinity),
    x: () => pick(grid.focus), r: () => pickRow(grid.focus), c: actions.collect, q: actions.ask,
    '/': actions.palette, t: actions.customize, T: () => themes.cycle(), '[': actions.sidebar,
    '+': () => size(30), '=': () => size(30), '-': () => size(-30),
    1: () => setKind('all'), 2: () => setKind('photo'), 3: () => setKind('video'),
  };
  // Arrow keys and Enter keep their normal job on buttons and menus outside the grid.
  const inGrid = document.activeElement === document.body || $('#scroller').contains(document.activeElement);
  if (keys[e.key] && (inGrid || !/^(Arrow|Home|End)/.test(e.key))) { e.preventDefault(); keys[e.key](); }
});

await organizer.refresh().catch(report);
await load().catch(report);
slimBar($('#side'), $('#side-thumb'));
await poll();
if (status.moved) askMoved(); else if (status.copied) askCopied();
