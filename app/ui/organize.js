import { api, el, icon } from './api.js';
import { match } from './palette.js';

export const COLORS = { Red: '#d93a3a', Orange: '#e86f1f', Yellow: '#f2cf45', Green: '#4f9a4b', Teal: '#2f9c95', Blue: '#3b78d8', Purple: '#7d4fc0', Pink: '#ee8db2', Brown: '#80552f', Black: '#151515', Grey: '#8c8c8c', White: '#f5f5f5' };
export const colorName = hex => Object.keys(COLORS).find(n => COLORS[n] === hex) ?? hex;

// The browser already knows 148 colour names, such as "salmon".
const pen = document.createElement('canvas').getContext('2d');
function namedColor(text) {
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
  tags = []; albums = [];

  /** filter: the shared filter object. apply(patch): changes it and reloads. changed(): tags or collections were edited. */
  constructor({ palette, filter, apply, changed, report }) { Object.assign(this, { palette, filter, apply, changed, report }); }

  async refresh() { Object.assign(this, await api('organize')); this.draw(); }
  async #do(path, body) {
    try { const r = await api(path, body); await this.refresh(); await this.changed(); return r; } catch (e) { this.report(e); }
  }

  album(id) { return this.albums.find(a => a.id === id); }
  /** 'Trips / Iceland' */
  albumPath(a) { return a.parent && this.album(a.parent) ? `${this.albumPath(this.album(a.parent))} / ${a.name}` : a.name; }
  toggle(key, value) { const now = this.filter[key]; this.apply({ [key]: now.includes(value) ? now.filter(v => v !== value) : [...now, value] }); }

  draw() {
    const pressed = (node, on) => { node.setAttribute('aria-pressed', on); return node; };
    const rows = (parent, depth) => this.albums.filter(a => a.parent === parent).flatMap(a => {
      const open = pressed(el('button', { onclick: () => this.apply({ album: this.filter.album === a.id ? null : a.id }) },
        icon('stack'), el('span', { textContent: a.name }), el('output', { textContent: a.count.toLocaleString() })), this.filter.album === a.id);
      open.style.paddingLeft = 12 + depth * 16 + 'px';
      const more = el('button.icon', { title: 'Rename, move or delete', onclick: () => this.albumMenu(a) }, icon('more'));
      more.setAttribute('aria-label', `Options for ${a.name}`);
      return [el('div.row', {}, open, more), ...rows(a.id, depth + 1)];
    });
    document.querySelector('#albums').replaceChildren(...rows(null, 0));

    const tags = this.tags.slice(0, 14).map(t => pressed(
      el('button.chip', { title: `${t.count.toLocaleString()} items`, onclick: () => this.toggle('tags', t.name) }, el('span', { textContent: '#' + t.name })), this.filter.tags.includes(t.name)));
    if (this.tags.length > 14) tags.push(el('button.chip', { textContent: `${this.tags.length - 14} more`, onclick: () => this.palette.open({ hint: 'Find a tag', items: q => this.#tagItems(q) }) }));
    document.querySelector('#tags').replaceChildren(...tags);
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
    const pictures = looks && !q.startsWith('#') ? [{ title: `Pictures showing "${q}"`, run: () => this.apply({ shows: q }) }] : [];
    return sure ? [...named, ...pictures] : [...pictures, ...named];
  }

  // --- menus ---

  async tagMenu(ids) {
    if (!ids.length) return;
    let on;
    const load = async () => { on = await api('tags/of', { ids }); };
    try { await load(); } catch (e) { return this.report(e); }
    const set = async body => { await this.#do('tags', { ids, ...body }); await load().catch(this.report); };
    this.palette.open({
      hint: ids.length > 1 ? `Tag ${ids.length.toLocaleString()} items` : 'Add a tag',
      empty: 'Type a tag name.',
      items: q => {
        const name = tagName(q), full = new Set(on.filter(t => t.count === ids.length).map(t => t.name));
        const add = match(this.tags.filter(t => !full.has(t.name)).map(t => ({ title: '#' + t.name, hint: 'Add', stay: true, name: t.name, run: () => set({ add: [t.name] }) })), name)
          .sort((a, b) => b.name.startsWith(name) - a.name.startsWith(name));
        const remove = match(on.map(t => ({ title: '#' + t.name, hint: t.count === ids.length ? 'Remove' : `Remove from ${t.count.toLocaleString()}`, stay: true, run: () => set({ remove: [t.name] }) })), name);
        const fresh = name && !this.tags.some(t => t.name === name) ? [{ title: '#' + name, hint: 'New tag', stay: true, run: () => set({ add: [name] }) }] : [];
        // Enter on a full name must mean exactly that name. With nothing typed, a second Enter must close, not remove a tag.
        return name ? [...add.filter(t => t.name === name), ...fresh, ...add.filter(t => t.name !== name), ...remove] : [...(on.length ? [{ title: 'Done', hint: 'Esc', run: () => {} }] : []), ...remove, ...add];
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

  albumMenu(a) {
    const under = x => !!x && (x.id === a.id || under(this.album(x.parent)));
    const inside = this.albums.filter(x => x.id !== a.id && under(x)).length;
    const menu = (hint, list) => this.palette.open({ hint, items: q => match(list, q) });
    const move = parent => this.#do('album', { id: a.id, name: a.name, parent });
    menu(this.albumPath(a), [
      { title: 'New collection inside', run: () => this.newAlbum(a.id) },
      { title: 'Rename', run: () => this.#ask('New name', a.name, q => `Rename to "${q}"`, name => this.#do('album', { id: a.id, name, parent: a.parent })) },
      { title: 'Move', run: () => menu(`Move ${a.name} into`, [{ title: 'Top level', run: () => move(null) },
        ...this.albums.filter(x => !under(x)).map(x => ({ title: this.albumPath(x), run: () => move(x.id) }))]) },
      { title: 'Delete', run: () => menu(`Delete ${a.name}${inside ? ` and ${inside} inside it` : ''}? The photos stay.`, [{ title: 'Keep it', run: () => {} },
        { title: `Delete "${a.name}"`, run: async () => {
          const gone = under(this.album(this.filter.album)); // the open view is about to disappear
          await this.#do('album/delete', { id: a.id });
          if (gone) this.apply({ album: null });
        } }]) },
    ]);
  }
}
