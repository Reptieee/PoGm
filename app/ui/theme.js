import { el } from './api.js';

const root = document.documentElement;
const CSS = { accent: '--accent', font: '--font', radius: '--radius', blur: '--blur' };

/** Swaps theme files and applies the user's changes on top. Changes are kept per theme. */
export class Themes {
  constructor(list, settings, save, onChange) {
    Object.assign(this, { list, settings, save, onChange });
    this.link = document.querySelector('#theme');
    settings.custom ??= {};
    const box = document.querySelector('#themes');
    box.append(...list.map(t => {
      const b = el('button', { textContent: t.name, onclick: () => this.set(t.id) });
      b.dataset.theme = t.id;
      b.setAttribute('role', 'radio');
      return b;
    }));
    for (const input of document.querySelectorAll('[data-token]')) {
      input.addEventListener('input', () => {
        const own = settings.custom[this.id] ??= {};
        if (input.value) own[input.dataset.token] = input.value; else delete own[input.dataset.token];
        this.#apply();
        save();
      });
    }
    this.#loaded();
  }

  get id() { return this.link.dataset.theme; }
  get name() { return this.list.find(t => t.id === this.id).name; }

  set(id) {
    if (id === this.id) return;
    // Load the new file before dropping the old one, so the page never shows unstyled.
    const next = el('link', { rel: 'stylesheet', href: `/themes/${id}.css`, id: 'theme' });
    next.dataset.theme = id;
    const old = this.link;
    this.link = next;
    next.onload = () => { old.remove(); if (this.link === next) this.#loaded(); else next.remove(); };
    old.after(next);
    this.settings.theme = id;
    this.save();
  }
  cycle() { this.set(this.list[(this.list.findIndex(t => t.id === this.id) + 1) % this.list.length].id); }
  reset() { delete this.settings.custom[this.id]; this.#apply(); this.save(); }

  #loaded() {
    for (const b of document.querySelectorAll('#themes button')) b.setAttribute('aria-checked', b.dataset.theme === this.id);
    this.#apply();
  }

  #apply() {
    const own = this.settings.custom[this.id] ?? {};
    for (const [key, name] of Object.entries(CSS)) {
      if (own[key] == null) root.style.removeProperty(name);
      else root.style.setProperty(name, key === 'radius' || key === 'blur' ? own[key] + 'px' : key === 'font' ? `"${own[key].replace(/["\\]/g, '')}", ${own[key].replace(/[^\w\s-]/g, '')}, system-ui` : own[key]);
    }
    // Text on an accent-coloured button must stay readable for any colour the user picks.
    if (own.accent) root.style.setProperty('--accent-ink', luminance(own.accent) > 0.18 ? '#000' : '#fff');
    else root.style.removeProperty('--accent-ink');

    const now = getComputedStyle(root);
    for (const input of document.querySelectorAll('[data-token]')) {
      const { token } = input.dataset, value = own[token] ?? (token === 'font' ? '' : now.getPropertyValue(CSS[token]).trim().replace('px', ''));
      input.value = value;
      const out = input.parentElement.querySelector('output');
      if (out) out.textContent = value + ' px';
    }
    this.onChange(this);
  }
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
