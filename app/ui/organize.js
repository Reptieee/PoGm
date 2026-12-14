import { api, el, icon, shortDay } from './api.js';
import { match } from './palette.js';
import { findPlaces, placeName } from './places.js';

export const COLORS = { Red: '#d93a3a', Orange: '#e86f1f', Yellow: '#f2cf45', Green: '#4f9a4b', Teal: '#2f9c95', Blue: '#3b78d8', Purple: '#7d4fc0', Pink: '#ee8db2', Brown: '#80552f', Black: '#151515', Grey: '#8c8c8c', White: '#f5f5f5' };
export const colorName = hex => Object.keys(COLORS).find(n => COLORS[n] === hex) ?? hex;

// The browser already knows 148 colour names, such as "salmon".
let pen;
function namedColor(text) {
  pen ??= document.createElement('canvas').getContext('2d');
  if (/^#?[0-9a-f]{6}$/i.test(text)) return '#' + text.replace('#', '').toLowerCase();
  if (!/^[a-z]{3,}$/i.test(text) || !CSS.supports('color', text)) return null;
  pen.fillStyle = '#000';
  pen.fillStyle = text;
  return /^#[0-9a-f]{6}$/.test(pen.fillStyle) ? pen.fillStyle : null;
}

/** Same rule as the server: 'Summer Trip!' becomes 'summer-trip'. */
export const tagName = text => text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}_-]/gu, '').replace(/^-+|-+$/g, '').slice(0, 50);

/** Tags, collections and colours: the sidebar lists, the menus, and search suggestions. */
export class Organizer {
  tags = []; found = []; albums = []; places = [];

  /** ask(), closeAsk(): the window that asks first. open: ids of the unfolded collections, onFold() saves them. filter: the shared filter object. apply(patch): changes it and reloads. changed(): tags or collections were edited. */
  constructor({ palette, filter, apply, changed, report, ask, closeAsk, open, onFold }) { Object.assign(this, { palette, filter, apply, changed, report, ask, closeAsk, open, onFold }); }

  async refresh() { Object.assign(this, await api('organize')); this.draw(); }
  async #do(path, body) {
    try { const r = await api(path, body); await this.refresh(); await this.changed(); return r; } catch (e) { this.report(e); }
  }
  tag(ids, name) { return this.#do('tags', { ids, add: [name] }); }
  /** Adds to a collection, or to a new one if there is no id. */
  async collect(ids, id, name) {
    id ??= (await this.#do('album', { name, parent: null }))?.id;
    if (id) await this.#do('album/items', { id, ids });
  }

  album(id) { return this.albums.find(a => a.id === id); }
  /** 'Trips / Iceland' */
  albumPath(a) { return a.parent && this.album(a.parent) ? `${this.albumPath(this.album(a.parent))} / ${this.label(a)}` : this.label(a); }
  /** Its name, or the day of its first photo if the one above or beside it has the same name. Google calls many albums "Untitled". */
  label(a) { return a.parent && a.first != null && this.albums.some(x => x !== a && x.name === a.name && (x.id === a.parent || x.parent === a.parent)) ? shortDay(a.first) : a.name; }
  toggle(key, value) { const now = this.filter[key]; this.apply({ [key]: now.includes(value) ? now.filter(v => v !== value) : [...now, value] }); }

  draw() {
    const pressed = (node, on) => { node.setAttribute('aria-pressed', on); return node; };
    const rows = (parent, depth) => this.albums.filter(a => a.parent === parent).flatMap(a => {
      const open = pressed(el('button', { onclick: () => this.apply({ album: this.filter.album === a.id ? null : a.id }) },
        icon('stack'), el('span', { textContent: this.label(a) }), el('output', { textContent: a.count.toLocaleString() })), this.filter.album === a.id);
      const inside = this.albums.some(x => x.parent === a.id), unfolded = inside && this.open.has(a.id);
      const toggle = () => { if (!this.open.delete(a.id)) this.open.add(a.id); this.onFold(); this.draw(); };
      const fold = el('button.icon.fold', { title: unfolded ? 'Hide what is inside' : 'Show what is inside', onclick: toggle }, icon('next'));
      fold.setAttribute('aria-label', `Collections inside ${this.label(a)}`);
      fold.setAttribute('aria-expanded', unfolded);
      const more = el('button.icon', { title: 'Rename, move or delete', onclick: () => this.albumMenu(a) }, icon('more'));
      more.setAttribute('aria-label', `Options for ${this.label(a)}`);
      const row = el('div.row', { draggable: true }, ...(inside ? [fold] : []), open, more);
      open.title = 'Drag it onto another collection to move everything';
      row.style.paddingLeft = depth * 16 + 'px';
      const fits = () => this.dragged && !this.#under(a, this.dragged);
      row.ondragstart = e => { this.dragged = a; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', a.name); };
      row.ondragend = () => { this.dragged = null; };
      row.ondragover = e => { if (fits()) { e.preventDefault(); row.classList.add('drop'); } };
      row.ondragleave = () => row.classList.remove('drop');
      row.ondrop = e => { e.preventDefault(); row.classList.remove('drop'); if (fits()) this.#moveAll(this.dragged, a); };
      return [row, ...(unfolded ? rows(a.id, depth + 1) : [])];
    });
    document.querySelector('#albums').replaceChildren(...rows(null, 0));

    const tags = this.tags.slice(0, 14).map(t => pressed(
      el('button.chip', { title: `${t.count.toLocaleString()} items`, onclick: () => this.toggle('tags', t.name) }, el('span', { textContent: '#' + t.name })), this.filter.tags.includes(t.name)));
    if (this.tags.length > 14) tags.push(el('button.chip', { textContent: `${this.tags.length - 14} more`, onclick: () => this.palette.open({ hint: 'Find a tag', items: q => this.#tagItems(q) }) }));
    document.querySelector('#tags').replaceChildren(...tags);
    document.querySelector('#found-title').hidden = !this.found.length;
    document.querySelector('#found').replaceChildren(...this.found.map(t => pressed(
      el('button.chip.auto', { title: `${t.count.toLocaleString()} items, found by Qwen`, onclick: () => this.toggle('found', t.name) }, el('span', { textContent: '#' + t.name })), this.filter.found.includes(t.name))));
    document.querySelector('#no-tags').hidden = this.tags.length > 0;

    document.querySelector('#colors').replaceChildren(...Object.entries(COLORS).map(([name, hex]) => {
      const b = pressed(el('button.swatch', { title: name, onclick: () => this.toggle('colors', hex) }), this.filter.colors.includes(hex));
      b.setAttribute('aria-label', name);
      b.style.setProperty('--c', hex);
      return b;
    }));
  }

  // --- search suggestions ---

  #tagItems(q) {
    return match(this.tags.map(t => ({ title: '#' + t.name, hint: t.count.toLocaleString(), run: () => this.toggle('tags', t.name) })), q.startsWith('#') ? '#' + tagName(q) : q);
  }
  /** looks: Qwen is there. Its item comes first, unless the text is exactly a tag or a colour. */
  suggest(q, looks) {
    if (!q) return [];
    const exact = namedColor(q.replace(/^color:?\s*/i, ''));
    const colors = match(Object.entries(COLORS).map(([n, hex]) => ({ title: `Color: ${n}`, color: hex, run: () => this.toggle('colors', hex) })), q);
    const named = [
      ...this.#tagItems(q),
      ...colors,
      ...(exact && !colors.length ? [{ title: `Color: ${q}`, color: exact, run: () => this.toggle('colors', exact) }] : []),
    ];
    const sure = q.startsWith('#') || (exact && !looks) || [`#${tagName(q)}`, `color: ${q.toLowerCase()}`].includes(named[0]?.title.toLowerCase());
    const auto = this.found.map(t => ({ title: `Found by Qwen: #${t.name}`, hint: t.count.toLocaleString(), tag: '#' + t.name, run: () => this.toggle('found', t.name) }))
      .filter(t => t.tag.startsWith('#' + tagName(q)));
    const places = q.startsWith('#') ? [] : findPlaces(this.places, q).slice(0, 8)
      .map(p => ({ exact: p.exact, title: `Place: ${placeName(p.key)}`, hint: p.count.toLocaleString(), run: () => this.apply({ place: p.key }) }));
    const whole = places.filter(p => p.exact), part = places.filter(p => !p.exact); // "car" must not end up in Carolina
    const pictures = looks && !q.startsWith('#') ? [{ title: `Pictures showing "${q}"`, run: () => this.apply({ shows: q }) }] : [];
    return sure ? [...named, ...auto, ...whole, ...pictures, ...part] : [...whole, ...pictures, ...auto, ...named, ...part];
  }

  // --- menus ---

  async tagMenu(ids) {
    if (!ids.length) return;
    let on, auto;
    const load = async () => { ({ tags: on, found: auto } = await api('tags/of', { ids })); };
    try { await load(); } catch (e) { return this.report(e); }
    const set = async (body, path = 'tags') => { await this.#do(path, { ids, ...body }); await load().catch(this.report); };
    this.palette.open({
      hint: ids.length > 1 ? `Tag ${ids.length.toLocaleString()} items` : 'Add a tag',
      empty: 'Type a tag name.',
      items: q => {
        const name = tagName(q), full = new Set(on.filter(t => t.count === ids.length).map(t => t.name));
        const add = match(this.tags.filter(t => !full.has(t.name)).map(t => ({ title: '#' + t.name, hint: 'Add', stay: true, name: t.name, run: () => set({ add: [t.name] }) })), name)
          .sort((a, b) => b.name.startsWith(name) - a.name.startsWith(name));
        const remove = match(on.map(t => ({ title: '#' + t.name, hint: t.count === ids.length ? 'Remove' : `Remove from ${t.count.toLocaleString()}`, stay: true, run: () => set({ remove: [t.name] }) })), name);
        remove.push(...match(auto.map(t => ({ title: '#' + t.name, hint: `Found by Qwen. Remove${ids.length > 1 ? ` from ${t.count.toLocaleString()}` : ''}`, stay: true, run: () => set({ name: t.name }, 'found/remove') })), name));
        const fresh = name && !this.tags.some(t => t.name === name) ? [{ title: '#' + name, hint: 'New tag', stay: true, run: () => set({ add: [name] }) }] : [];
        // Enter on a full name must mean exactly that name. With nothing typed, a second Enter must close, not remove a tag.
        return name ? [...add.filter(t => t.name === name), ...fresh, ...add.filter(t => t.name !== name), ...remove] : [...(on.length + auto.length ? [{ title: 'Done', hint: 'Esc', run: () => {} }] : []), ...remove, ...add];
      },
    });
  }

  /** Rename or delete tags everywhere. ids: the photos selected now, if any. */
  manageTags(ids) {
    const menu = (hint, list) => this.palette.open({ hint, empty: 'No tags yet. Select photos first, then add one.', items: q => match(list, q) });
    const change = async (t, to) => {
      const r = await this.#do('tag', { name: t.name, to });
      if (r && this.filter.tags.includes(t.name)) this.apply({ tags: [...new Set(this.filter.tags.map(x => x === t.name ? r.name : x))].filter(Boolean) });
    };
    menu('Edit tags', [
      ...(ids.length ? [{ title: `Add or remove tags on ${ids.length.toLocaleString()} selected`, run: () => this.tagMenu(ids) }] : []),
      ...this.tags.map(t => ({ title: '#' + t.name, hint: t.count.toLocaleString(), run: () => menu('#' + t.name, [
        { title: 'Rename', run: () => this.#ask('New name', t.name, q => `Rename to #${tagName(q)}`, to => change(t, to)) },
        { title: `Remove from all ${t.count.toLocaleString()} photos`, run: () => change(t) },
      ]) })),
    ]);
  }

  #ask(hint, text, label, run) {
    this.palette.open({ hint, text, empty: 'Type a name.', items: q => q ? [{ title: label(q), run: () => run(q) }] : [] });
  }
  /** Calls then(id) once the collection exists. */
  newAlbum(parent = null, then = () => {}) {
    const inside = parent ? ` inside ${this.album(parent).name}` : '';
    this.#ask(`Name of the new collection${inside}`, '', q => `Create "${q}"${inside}`, async name => { const r = await this.#do('album', { name, parent }); if (r) await then(r.id); });
  }
  addToAlbum(ids) {
    if (!ids.length) return;
    const put = id => this.#do('album/items', { id, ids });
    this.palette.open({
      hint: `Add ${ids.length.toLocaleString()} ${ids.length > 1 ? 'items' : 'item'} to a collection`,
      items: q => [
        ...match(this.albums.map(a => ({ title: this.albumPath(a), hint: a.count.toLocaleString(), run: () => put(a.id) })), q),
        q ? { title: `Create "${q}"`, hint: 'New', run: async () => { const r = await this.#do('album', { name: q, parent: null }); if (r) await put(r.id); } }
          : { title: 'New collection', hint: 'New', run: () => this.newAlbum(null, put) },
      ],
    });
  }
  removeFromAlbum(ids) { return this.#do('album/items', { id: this.filter.album, ids, remove: true }); }

  /** True if x is a, or somewhere inside it. */
  #under(x, a) { return !!x && (x.id === a.id || this.#under(this.album(x.parent), a)); }
  /** Changes collections after the user agreed. If the one on screen was in a, it shows to instead. Errors appear in the window that asked. */
  async #rearrange(path, body, a, to) {
    const viewed = this.#under(this.album(this.filter.album), a);
    await api(path, body);
    this.closeAsk();
    await this.refresh();
    if (viewed) this.apply({ album: to.id }); else await this.changed();
  }

  /** Moves all photos of a into b, or a itself. */
  #moveAll(a, b) {
    const name = this.albumPath(a), count = `${a.count.toLocaleString()} ${a.count === 1 ? 'item' : 'items'}`;
    this.ask(`Move "${name}" to "${this.albumPath(b)}"?`, `"Move all" puts its ${count} into "${this.albumPath(b)}". "${name}" is empty then and goes away.
"Put it inside" keeps it, as a collection in a collection.

No file moves on the drive.`,
      ['Cancel', () => this.closeAsk()],
      ['Put it inside', () => this.#rearrange('album', { id: a.id, name: a.name, parent: b.id }, a, a)],
      ['Move all', () => this.#rearrange('album/merge', { ids: [a.id], to: b.id }, a, b)]);
  }
  #flatten(a) {
    const ids = this.albums.filter(x => x.parent === a.id).map(x => x.id);
    this.ask(`Put everything into "${this.albumPath(a)}"?`, `All photos from inside it go into this one collection. The ${ids.length} inside it are empty then and go away.

No file moves on the drive.`,
      ['Cancel', () => this.closeAsk()],
      ['Put everything into one', () => this.#rearrange('album/merge', { ids, to: a.id }, a, a)]);
  }

  albumMenu(a) {
    const under = x => this.#under(x, a);
    const inside = this.albums.filter(x => x.id !== a.id && under(x)).length;
    const menu = (hint, list) => this.palette.open({ hint, items: q => match(list, q) });
    const move = parent => this.#do('album', { id: a.id, name: a.name, parent });
    menu(this.albumPath(a), [
      { title: 'Move all photos into another collection', run: () => menu(`Move all photos of ${this.albumPath(a)} into`,
        this.albums.filter(x => !under(x)).map(x => ({ title: this.albumPath(x), hint: x.count.toLocaleString(), run: () => this.#moveAll(a, x) }))) },
      ...(inside ? [{ title: 'Put everything inside into this one collection', run: () => this.#flatten(a) }] : []),
      { title: 'New collection inside', run: () => this.newAlbum(a.id) },
      { title: 'Rename', run: () => this.#ask('New name', a.name, q => `Rename to "${q}"`, name => this.#do('album', { id: a.id, name, parent: a.parent })) },
      { title: 'Put it inside another collection', run: () => menu(`Put ${this.label(a)} inside`, [{ title: 'Top level', run: () => move(null) },
        ...this.albums.filter(x => !under(x)).map(x => ({ title: this.albumPath(x), run: () => move(x.id) }))]) },
      { title: 'Delete', run: () => menu(`Delete ${this.label(a)}${inside ? ` and ${inside} inside it` : ''}? The photos stay.`, [{ title: 'Keep it', run: () => {} },
        { title: `Delete "${this.label(a)}"`, run: async () => {
          const gone = under(this.album(this.filter.album)); // the open view is about to disappear
          await this.#do('album/delete', { id: a.id });
          if (gone) this.apply({ album: null });
        } }]) },
    ]);
  }
}
