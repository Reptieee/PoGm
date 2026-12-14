import { api, bytes, clock, el, fullDate, icon } from './api.js';
import { placeName } from './places.js';

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];

/** Full-window view of one item. Moving on swaps the content, the dialog stays open. */
export class Viewer {
  index = 0; showInfo = false; rate = 1;

  /** The app sets onTag(ids), onColor(hex), onTagClick(name), onFoundClick(name) and onClose(). */
  constructor(dialog, grid, onInfo) {
    Object.assign(this, { dialog, grid, onInfo });
    this.stage = dialog.querySelector('.stage');
    this.info = dialog.querySelector('#info');
    this.note = dialog.querySelector('.note');
    this.speed = dialog.querySelector('#speed');
    this.speed.append(...SPEEDS.map(s => el('option', { value: s, textContent: `${s}×` })));
    this.speed.addEventListener('change', () => { this.#setSpeed(+this.speed.value); this.stage.querySelector('video')?.focus(); });
    dialog.addEventListener('close', () => { if (dialog.open) return; this.stage.replaceChildren(); this.grid.setFocus(this.index); this.onClose(); }); // also stops a video
    dialog.addEventListener('click', e => {
      const action = e.target.closest('[data-view]')?.dataset.view;
      if (action) this.run(action);
      else if (e.target === this.stage) dialog.close();
      else if (e.target.matches('.stage img')) this.#zoom(e);
    });
  }

  run(action) {
    if (action === 'close') this.dialog.close();
    if (action === 'prev') this.show(this.grid.photo(this.index - 1, -1));
    if (action === 'next') this.show(this.grid.photo(this.index + 1, 1));
    if (action === 'info') { this.showInfo = !this.showInfo; this.onInfo(this.showInfo); this.#details(); }
  }

  /** Stays the same for the next videos, until PoGm is reloaded. */
  #setSpeed(rate) {
    this.rate = rate;
    this.speed.value = rate;
    const video = this.stage.querySelector('video');
    if (video) video.defaultPlaybackRate = video.playbackRate = rate; // the default survives a change of source
  }

  #id(i) { return this.grid.lib.id[this.grid.view[i]]; }

  show(i) {
    const { lib, view } = this.grid, prev = this.grid.photo(i - 1, -1), next = this.grid.photo(i + 1, 1);
    if (view[i] === undefined) return;
    this.index = i;
    const id = this.#id(i), v = view[i], url = '/original?id=' + id;
    this.note.textContent = '';
    this.stage.classList.remove('zoomed');
    this.speed.hidden = !lib.video[v];
    if (lib.video[v]) {
      const video = el('video', { src: url, controls: true, autoplay: true, loop: lib.duration[v] < 10, poster: `/thumb?id=${id}` });
      video.onerror = () => this.#failed(video, id, async () => {
        this.note.textContent = 'Converting while playing. You cannot skip ahead in this video.';
        video.onerror = () => { this.note.textContent = 'This video cannot be played.'; };
        video.src = '/converted?id=' + id;
      });
      this.stage.replaceChildren(video);
      this.#setSpeed(this.rate);
    } else {
      // The thumbnail shows at once, stretched to the final size, until the full picture has loaded.
      const img = el('img', { src: lib.thumbed[v] ? `/thumb?id=${id}` : url, alt: '', draggable: false });
      this.stage.style.setProperty('--ratio', lib.ratio[v]);
      this.stage.replaceChildren(img);
      const full = el('img', { src: url, alt: `Photo, ${fullDate(lib.taken[v])}`, draggable: false });
      full.decode().then(() => { if (this.index === i && img.isConnected) img.replaceWith(full); })
        .catch(() => { if (this.index === i) this.#failed(img, id, () => { this.note.textContent = 'This picture cannot be shown.'; }); });
      for (const n of [next, prev]) if (view[n] != null && !lib.video[view[n]]) new Image().src = '/original?id=' + this.#id(n);
    }
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.querySelector('.prev').disabled = prev === undefined;
    this.dialog.querySelector('.next').disabled = next === undefined;
    this.#details();
  }

  async #failed(node, id, otherwise) {
    const { online } = await api('media?id=' + id).catch(() => ({}));
    if (!node.isConnected) return;
    if (online === false) this.note.textContent = 'Preview only. Connect the drive that holds this file to see it in full.';
    else otherwise();
  }

  #zoom(e) {
    const img = e.target, box = img.getBoundingClientRect();
    const fx = (e.clientX - box.left) / box.width, fy = (e.clientY - box.top) / box.height;
    if (!this.stage.classList.toggle('zoomed')) return;
    const { stage } = this; // scroll so the clicked point stays in the middle
    stage.scrollTo(fx * stage.scrollWidth - stage.clientWidth / 2, fy * stage.scrollHeight - stage.clientHeight / 2);
  }

  async refresh() { if (this.dialog.open) await this.#details(); }

  async #details() {
    this.info.hidden = !this.showInfo;
    if (!this.showInfo) return;
    const id = this.#id(this.index);
    const m = await api('media?id=' + id).catch(e => ({ problem: e.message }));
    if (id !== this.#id(this.index)) return; // the user already moved on
    if (m.problem) return this.info.replaceChildren(el('p', { textContent: m.problem }));
    const x = m.exif, shutter = x.ExposureTime < 1 ? `1/${Math.round(1 / x.ExposureTime)} s` : `${x.ExposureTime} s`;
    const rows = {
      'What Qwen saw': m.seen?.about,
      'Words in it': m.seen?.words,
      Taken: fullDate(m.taken),
      Size: [m.width && `${m.width} × ${m.height}`, bytes(m.size)].filter(Boolean).join(', '),
      Length: m.duration && clock(m.duration),
      Camera: [x.Make, x.Model].filter(Boolean).join(' '),
      Lens: x.LensModel,
      Exposure: [x.ExposureTime && shutter, x.FNumber && `f/${x.FNumber}`, x.ISO && `ISO ${x.ISO}`, x.FocalLength && `${Math.round(x.FocalLength)} mm`].filter(Boolean).join(', '),
      Place: m.place && placeName(m.place),
      Location: x.latitude != null && `${x.latitude.toFixed(5)}, ${x.longitude.toFixed(5)}`,
      Description: x.ImageDescription,
      Artist: x.Artist,
      Folder: m.folder,
      'Copy of': m.copyOf,
      Drive: m.online ? 'Connected' : 'Not connected',
      Problem: m.error,
    };
    const leave = run => () => { this.dialog.close(); run(); };
    const colors = m.colors.map(c => {
      const b = el('button.swatch', { title: `Find more with ${c.hex}`, onclick: leave(() => this.onColor(c.hex)) });
      b.setAttribute('aria-label', `Find more with ${c.hex}`);
      b.style.setProperty('--c', c.hex);
      b.style.flexGrow = c.share;
      return b;
    });
    this.info.replaceChildren(el('h2', { textContent: m.name }),
      el('div.tags', {}, ...m.tags.map(t => el('button.chip', { textContent: '#' + t, onclick: leave(() => this.onTagClick(t)) })),
        ...m.found.map(t => el('button.chip.auto', { textContent: '#' + t, title: 'Found by Qwen', onclick: leave(() => this.onFoundClick(t)) })),
        el('button.chip', { title: 'Edit tags  #', onclick: () => this.onTag([id]) }, icon('gear'), 'Edit tags')),
      el('div.palette', {}, ...colors.slice(0, 10)), el('dl', {},
      ...Object.entries(rows).filter(([, value]) => value).flatMap(([k, value]) => [el('dt', { textContent: k }), el('dd', { textContent: value })])));
  }

  /** Returns true if the key was used. */
  key(e) {
    const action = { ArrowLeft: 'prev', h: 'prev', ArrowRight: 'next', l: 'next', i: 'info' }[e.key];
    const video = this.stage.querySelector('video'), step = { '<': -1, '>': 1 }[e.key];
    if (step && video) this.#setSpeed(SPEEDS[SPEEDS.indexOf(this.rate) + step] ?? this.rate);
    else if (e.key === ' ' && video && e.target !== video && !e.target.matches('button')) video.paused ? video.play() : video.pause();
    else if (action && !(e.target === video && e.key.startsWith('Arrow'))) this.run(action); // in a focused video, arrows seek
    else return false;
    return true;
  }
}
