import { el } from './api.js';

/** Filters a list of { title } by the typed words. */
export const match = (items, query) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(c => words.every(w => c.title.toLowerCase().includes(w)));
};

/**
 * One keyboard-driven list for everything: commands, search, tags and collections.
 * open(source): source.hint is the placeholder, source.items(query) returns [{ title, hint, color, run, stay }].
 * An item with stay keeps the list open, for adding several tags in a row.
 */
export class Palette {
  #source = null; #shown = []; #at = 0;

  constructor(dialog) {
    this.dialog = dialog;
    this.input = dialog.querySelector('input');
    this.list = dialog.querySelector('[role=listbox]');
    this.input.addEventListener('input', () => this.#draw());
    this.input.addEventListener('keydown', e => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step && this.#shown.length) { e.preventDefault(); this.#select((this.#at + step + this.#shown.length) % this.#shown.length); }
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.#run(this.#at); }
    });
    this.list.addEventListener('click', e => { const o = e.target.closest('[role=option]'); if (o) this.#run([...this.list.children].indexOf(o)); });
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  }

  open(source) {
    this.#source = source;
    this.input.placeholder = source.hint;
    this.input.setAttribute('aria-label', source.hint);
    this.input.value = source.text ?? '';
    this.#draw();
    if (!this.dialog.open) this.dialog.showModal();
    this.input.select();
  }

  #draw() {
    this.#shown = this.#source.items(this.input.value.trim()).slice(0, 60);
    this.list.replaceChildren(...this.#shown.map((c, i) => {
      const option = el('div', { id: 'cmd' + i }, el('span', { textContent: c.title }), el('kbd', { textContent: c.hint ?? '' }));
      if (c.color) { const dot = el('i.dot'); dot.style.background = c.color; option.prepend(dot); }
      option.setAttribute('role', 'option');
      return option;
    }));
    if (!this.#shown.length) this.list.append(el('p', { textContent: this.#source.empty ?? 'Nothing matches.' }));
    this.#select(0);
  }

  #select(i) {
    this.list.querySelector('[aria-selected]')?.removeAttribute('aria-selected');
    this.#at = i;
    const option = this.#shown.length && this.list.children[i];
    if (!option) return this.input.removeAttribute('aria-activedescendant');
    option.setAttribute('aria-selected', 'true');
    option.scrollIntoView({ block: 'nearest' });
    this.input.setAttribute('aria-activedescendant', option.id);
  }

  async #run(i) {
    const c = this.#shown[i], source = this.#source;
    if (!c) return;
    if (!c.stay) this.dialog.close();
    await c.run();
    if (c.stay && this.dialog.open && this.#source === source) { this.input.value = ''; this.#draw(); this.input.focus(); }
  }
}
