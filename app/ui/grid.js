import { clock, dayName, el, icon, monthName } from './api.js';

const HEADER = 56;
const day = t => Math.floor(t / 864e5);

/**
 * How far below the top of the screen to look, when the top is scrolled by top of at most max, on a screen h high.
 * The middle, but at the very top it is the top edge and at the very end the bottom edge. Rows there never reach the middle.
 */
export function probe(top, max, h) {
  if (max <= h) return max > 0 ? h * top / max : 0;
  const left = max - top;
  return top < h / 2 ? top : left < h / 2 ? h - left : h / 2;
}
const MAX_HEIGHT = 15e6; // Firefox stops laying out elements near 17.8 million px

/**
 * The timeline. Computes the position of every item up front, which takes milliseconds,
 * but keeps only the visible tiles in the page. So scrubbing is exact at any library size.
 */
export class Grid {
  lib = null; view = []; stacks = new Map(); rows = []; height = 0; focus = 0;
  rowHeight = 200; squares = false;
  #tiles = new Map(); #frame = 0;

  constructor({ scroller, grid, scrub, onClick, onRow, onMove, picked }) {
    Object.assign(this, { scroller, grid, scrub, onMove, picked });
    scroller.addEventListener('scroll', () => this.#schedule(), { passive: true });
    new ResizeObserver(() => this.relayout()).observe(scroller);
    grid.addEventListener('pointerover', e => {
      const at = e.target.closest('.tile, .pickrow')?.dataset.i, row = at && 'r' + this.#rowOf(+at).first;
      for (const [key, node] of this.#tiles) if (node.matches('.pickrow')) node.classList.toggle('near', key === row);
    });
    grid.addEventListener('click', e => {
      const whole = e.target.closest('.pickrow');
      if (whole) return onRow(+whole.dataset.i);
      const tile = e.target.closest('.tile');
      if (tile) { this.setFocus(+tile.dataset.i); onClick(this.focus, e); }
    });
    this.#initScrub();
  }

  /**
   * lib: columns from /api/library. view: positions in those columns, newest first.
   * stacks: boxes that hold all screenshots of a month. Maps a place in view to the positions of what is inside.
   */
  setItems(lib, view, stacks = new Map()) {
    const anchor = this.lib && this.scroller.scrollTop > this.grid.offsetTop ? this.lib.id[this.view[this.#rowAt(this.scroller.scrollTop).first]] : null;
    const focused = this.lib?.id[this.view[this.focus]];
    this.lib = lib; this.view = view; this.stacks = stacks;
    for (const t of this.#tiles.values()) t.remove();
    this.#tiles.clear();
    const find = id => {
      const at = id == null ? 0 : view.findIndex(v => lib.id[v] === id);
      return at < 0 ? [...stacks].find(([, inside]) => inside.some(v => lib.id[v] === id))?.[0] ?? 0 : at;
    };
    this.focus = find(focused);
    this.layout();
    if (anchor != null) this.scroller.scrollTop = this.#rowOf(find(anchor)).y + this.grid.offsetTop;
    this.render();
  }

  /** Lays out again, for a new size or density, and keeps the same photos on screen. */
  relayout() {
    if (!this.lib) return;
    const top = this.scroller.scrollTop, row = this.rows.length && this.#rowAt(top);
    this.layout();
    if (row && top > this.grid.offsetTop) this.scroller.scrollTop = this.#rowOf(row.first).y + this.grid.offsetTop;
    this.render();
  }

  layout() {
    const { lib, view } = this, width = this.grid.clientWidth;
    const gap = parseFloat(getComputedStyle(this.grid).getPropertyValue('--gap')) || 0;
    let target = this.rowHeight;
    do {
      const rows = this.rows = [];
      let y = 0, i = 0;
      while (i < view.length) {
        const d = new Date(lib.taken[view[i]]), start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth());
        rows.push({ y, h: HEADER, first: i, count: 0, start });
        y += HEADER;
        let first = i, sum = 0;
        const close = full => {
          const count = i - first, free = width - gap * (count - 1);
          const h = full ? free / sum : Math.min(target, free / sum); // the last row of a month keeps its natural size
          rows.push({ y, h, first, count, start });
          y += h + gap; first = i; sum = 0;
        };
        while (i < view.length && lib.taken[view[i]] >= start) {
          if (lib.extra && i > first && day(lib.taken[view[i]]) !== day(lib.taken[view[i - 1]])) close(false); // among duplicates, each day gets its own row
          sum += this.#ratio(i++);
          if (sum * target + gap * (i - first - 1) >= width) close(true);
        }
        if (i > first) close(false);
      }
      this.height = y;
      target *= 0.85;
    } while (this.height > MAX_HEIGHT);
    this.grid.style.height = this.height + 'px';
    this.#marks();
  }

  #ratio(i) { return this.squares || this.stacks.has(i) ? 1 : Math.min(3, Math.max(0.45, this.lib.ratio[this.view[i]])); }

  /** Last row that passes the test. Rows must be sorted by it. */
  #last(test) {
    let lo = 0, hi = this.rows.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (test(this.rows[mid])) lo = mid; else hi = mid - 1; }
    return lo;
  }
  #rowAt(scrollTop) { return this.rows[this.#last(r => r.y <= scrollTop - this.grid.offsetTop)]; }
  #rowOf(i) { return this.rows[this.#last(r => r.first <= i)]; }

  #schedule() { this.#frame ||= requestAnimationFrame(() => { this.#frame = 0; this.render(); }); }

  render() {
    if (!this.lib) return;
    const { rows, grid, scroller } = this, keep = new Set();
    const top = scroller.scrollTop - grid.offsetTop, view = scroller.clientHeight;
    const gap = parseFloat(getComputedStyle(grid).getPropertyValue('--gap')) || 0;
    for (let r = rows.length ? this.#last(r => r.y <= top - view / 2) : 0; r < rows.length && rows[r].y < top + view * 1.5; r++) {
      const row = rows[r];
      if (!row.count) {
        keep.add('h' + row.start);
        this.#place('h' + row.start, () => el('h2.month', { textContent: monthName(row.start) }), 0, row.y, null, HEADER);
        continue;
      }
      let x = 0;
      for (let i = row.first; i < row.first + row.count; i++) {
        const w = this.#ratio(i) * row.h;
        keep.add(i);
        this.#place(i, () => this.#tile(i), x, row.y, w, row.h);
        x += w + gap;
      }
      if (!this.rowItems(row.first).length) continue;
      keep.add('r' + row.first);
      this.#place('r' + row.first, () => this.#rowButton(row.first), 8, row.y + row.h - 32, null, 24);
    }
    for (const [key, node] of this.#tiles) if (!keep.has(key)) { node.remove(); this.#tiles.delete(key); }
    this.#showScrub();
    this.onMove();
  }

  #place(key, make, x, y, w, h) {
    let node = this.#tiles.get(key);
    if (!node) { this.#tiles.set(key, node = make()); this.grid.append(node); }
    node.style.transform = `translate(${x}px, ${y}px)`;
    node.style.height = h + 'px';
    if (w) node.style.width = w + 'px';
  }

  #box(i) {
    const { lib } = this, inside = this.stacks.get(i), count = inside.length.toLocaleString();
    const button = el('button.tile.shots', { title: 'Open the screenshots of this month', tabIndex: i === this.focus ? 0 : -1 });
    button.dataset.i = i;
    button.setAttribute('aria-label', `Screenshots of ${monthName(lib.taken[inside[0]])}, ${count}`);
    const shown = inside.filter(v => lib.thumbed[v]);
    button.append(...shown.slice(0, shown.length < 4 ? 1 : 4).map(v => el('img', { src: `/thumb?id=${lib.id[v]}`, alt: '', decoding: 'async', draggable: false })),
      el('strong', {}, 'Screenshots', el('small', { textContent: count })), el('span.check', {}, icon('check')));
    this.#mark(button, i);
    return button;
  }

  #tile(i) {
    if (this.stacks.has(i)) return this.#box(i);
    const { lib } = this, v = this.view[i], video = lib.video[v];
    const label = `${video ? 'Video' : 'Photo'}, ${dayName(lib.taken[v])}`;
    const button = el('button.tile', { title: dayName(lib.taken[v]), tabIndex: i === this.focus ? 0 : -1 });
    button.dataset.i = i;
    button.setAttribute('aria-label', label);
    if (lib.thumbed[v]) button.append(el('img', { src: `/thumb?id=${lib.id[v]}`, alt: '', decoding: 'async', draggable: false }));
    else button.append(el('span.blank', { textContent: 'No preview' }));
    if (video) button.append(el('span.length', { textContent: clock(lib.duration[v]) }));
    if (lib.extra) button.append(el('span.copy' + (lib.extra[v] ? '' : '.stays'), { title: `${lib.extra[v] ? 'Copy' : 'Stays'} in ${lib.folder[v]}` }, el('strong', { textContent: lib.extra[v] ? 'Copy' : 'Stays' }), el('span', { textContent: lib.folder[v] })));
    button.append(el('span.check', {}, icon('check')));
    this.#mark(button, i);
    return button;
  }

  #rowButton(i) {
    const button = el('button.pickrow', { title: 'Select this row  R', tabIndex: -1 }, icon('check'), 'Row');
    button.setAttribute('aria-label', 'Select this row');
    button.dataset.i = i;
    this.#mark(button, i);
    return button;
  }

  /** Places of all photos in the same row. Leaves out the screenshots box: nobody sees what is in it. */
  rowItems(i = this.focus) { const { first, count } = this.#rowOf(i); return Array.from({ length: count }, (_, k) => first + k).filter(k => !this.stacks.has(k)); }

  id(i = this.focus) { return this.lib?.id[this.view[i]]; }
  /** The same, as a list: a box stands for everything in it. */
  ids(i) { return (this.stacks.get(i) ?? [this.view[i]]).map(v => this.lib.id[v]); }
  /** The first place with a photo, not a box, from i on in steps of 1 or -1. Or undefined. */
  photo(i, step) { while (this.stacks.has(i)) i += step; return this.view[i] === undefined ? undefined : i; }

  /** picked: the shared Set of selected ids. Call after changing it. */
  drawPicked() { for (const node of this.#tiles.values()) if (node.dataset.i) this.#mark(node, +node.dataset.i); }
  #mark(node, i) { node.setAttribute('aria-pressed', node.matches('.pickrow') ? this.rowItems(i).every(k => this.picked.has(this.id(k))) : this.ids(i).every(id => this.picked.has(id))); }

  // --- keyboard focus ---

  setFocus(i, { scroll = true, dom = true } = {}) {
    if (!this.view.length) return;
    const tab = on => { const b = this.#tiles.get(this.focus); if (b) b.tabIndex = on ? 0 : -1; };
    tab(false);
    this.focus = Math.min(this.view.length - 1, Math.max(0, i));
    const row = this.#rowOf(this.focus), top = row.y + this.grid.offsetTop, s = this.scroller;
    if (scroll) {
      if (top - HEADER < s.scrollTop) s.scrollTop = top - HEADER;
      else if (top + row.h > s.scrollTop + s.clientHeight) s.scrollTop = top + row.h - s.clientHeight + 8;
      this.render();
    }
    tab(true);
    if (dom) this.#tiles.get(this.focus)?.focus({ preventScroll: true });
  }

  /** The item nearest below (1) or above (-1) the focused one. */
  vertical(step) {
    const center = i => {
      const row = this.#rowOf(i);
      let x = 0;
      for (let k = row.first; k < i; k++) x += this.#ratio(k) * row.h;
      return x + this.#ratio(i) * row.h / 2;
    };
    const at = center(this.focus);
    let r = this.rows.indexOf(this.#rowOf(this.focus)) + step;
    while (this.rows[r] && !this.rows[r].count) r += step;
    const row = this.rows[r];
    if (!row) return this.focus;
    let best = row.first;
    for (let i = row.first; i < row.first + row.count; i++) if (Math.abs(center(i) - at) < Math.abs(center(best) - at)) best = i;
    return best;
  }

  months() { return this.rows.filter(r => !r.count); }
  /** Goes to the newest photo in a time span. */
  goTo({ from, to }) { const row = this.months().find(r => r.start >= from && r.start < to); if (row) this.scrollToRow(row); }
  scrollToRow(row) { this.scroller.scrollTop = row.y + this.grid.offsetTop; this.setFocus(row.first, { scroll: false }); }
  topDate() { return this.rows.length ? this.lib.taken[this.view[this.#rowAt(this.scroller.scrollTop + 1).first]] : null; }
  /** The date of the row in the middle of the screen. So that every row can get there, see probe(). */
  middleDate() {
    const s = this.scroller, y = s.scrollTop + probe(s.scrollTop, s.scrollHeight - s.clientHeight, s.clientHeight);
    return this.rows.length ? this.lib.taken[this.view[this.#rowAt(Math.max(y, this.grid.offsetTop + 1)).first]] : null;
  }

  // --- date scrubber ---

  #initScrub() {
    const { scrub, scroller } = this, bubble = scrub.querySelector('.bubble');
    const go = (e, jump) => {
      const box = scrub.getBoundingClientRect(), f = Math.min(1, Math.max(0, (e.clientY - box.top) / box.height));
      const target = f * (scroller.scrollHeight - scroller.clientHeight);
      if (jump) scroller.scrollTop = target;
      if (!this.rows.length) return;
      bubble.textContent = dayName(this.lib.taken[this.view[this.#rowAt(target).first]]);
      bubble.style.top = f * box.height + 'px';
    };
    scrub.addEventListener('pointerdown', e => { scrub.setPointerCapture(e.pointerId); go(e, true); });
    scrub.addEventListener('pointermove', e => go(e, e.buttons === 1));
  }

  #marks() {
    const marks = this.scrub.querySelector('.marks'), H = this.scrub.clientHeight;
    const months = this.months().map(r => ({ y: r.y / this.height * H, year: new Date(r.start).getUTCFullYear() }));
    const placed = [], out = [];
    const add = (node, y, room) => {
      if (placed.some(p => Math.abs(p.y - y) < Math.max(room, p.room))) return; // skip marks that would overlap
      placed.push({ y, room });
      node.style.top = y + 'px';
      out.push(node);
    };
    months.forEach((m, i) => { if (m.year !== months[i - 1]?.year) add(el('b', { textContent: m.year }), m.y, 16); });
    for (const m of months) add(el('i'), m.y, 9);
    marks.replaceChildren(...out);
  }

  #showScrub() {
    const s = this.scroller, range = s.scrollHeight - s.clientHeight;
    this.scrub.hidden = range <= 0;
    this.scrub.querySelector('.thumb').style.top = (range > 0 ? s.scrollTop / range * 100 : 0) + '%';
  }
}
