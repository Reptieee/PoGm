import { api, el, monthName } from './api.js';
import { tagName } from './organize.js';
import { findPlaces, placeName } from './places.js';

/** The time a request means, as { from, to, label }. null: it names none. undefined: there are no photos from then. taken: newest first. */
export function period({ month, year }, taken) {
  if (!month && !year) return null;
  if (!year) { // "go to May" means the last May with photos
    const last = taken.find(t => new Date(t).getUTCMonth() === month - 1);
    if (last === undefined) return undefined;
    year = new Date(last).getUTCFullYear();
  }
  const from = Date.UTC(year, month ? month - 1 : 0), to = month ? Date.UTC(year, month) : Date.UTC(year + 1, 0);
  return taken.some(t => t >= from && t < to) ? { from, to, label: month ? monthName(from) : String(year) } : undefined;
}

/** Ids of the photos a request means. */
export function matching(lib, kind, when) {
  const fits = { videos: i => lib.video[i], photos: i => !lib.video[i], screenshots: i => lib.shot[i] }[kind] ?? (() => true);
  return lib.id.filter((_, i) => fits(i) && (!when || (lib.taken[i] >= when.from && lib.taken[i] < when.to)));
}

/**
 * "Ask Qwen". Qwen only turns a sentence into a request. This says in plain words what would happen, and does it once the user agrees.
 * app: what the page can do. See where it is made in app.js.
 */
export class Helper {
  #turn = 0;

  constructor(dialog, app) {
    Object.assign(this, { dialog, app });
    this.input = dialog.querySelector('input');
    this.note = dialog.querySelector('[role=status]');
    this.go = dialog.querySelector('.cta');
    dialog.querySelector('form').addEventListener('submit', e => { e.preventDefault(); this.#ask(this.input.value.trim()); });
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.addEventListener('close', () => { this.#turn++; this.#busy(false); }); // an answer that comes later is ignored
  }

  open() {
    const newest = this.app.newest(), month = newest == null ? 'March 2022' : monthName(newest);
    this.dialog.querySelector('.examples').replaceChildren(...[`Go to ${month}`, `Select all pictures from ${month}`, `Delete all screenshots from ${month}`, 'Show me dogs', 'Show photos from America']
      .map(text => el('button.chip', { type: 'button', textContent: text, onclick: () => { this.input.value = text; this.input.focus(); } })));
    this.note.textContent = '';
    this.input.value = '';
    this.dialog.showModal();
    this.input.focus();
  }

  #busy(on) { this.go.disabled = on; this.go.classList.toggle('busy', on); this.go.textContent = on ? 'Thinking' : 'Ask'; }

  async #ask(text) {
    if (!text || this.go.disabled) return;
    const turn = ++this.#turn;
    this.#busy(true);
    this.note.textContent = 'Qwen is reading your question.';
    const slow = setTimeout(() => { this.note.textContent = 'Qwen is starting. The first time can take a minute from a USB stick, after that it is quick.'; }, 3000);
    let answer = '';
    try {
      const order = await api('ask', { text });
      if (turn === this.#turn) answer = await this.#suggest(order, text, () => turn === this.#turn);
    } catch (e) { answer = e.message; }
    clearTimeout(slow);
    if (turn !== this.#turn) return;
    this.note.textContent = answer;
    this.#busy(false);
  }

  /** Asks the user. Returns a text instead if there is nothing to agree to. open(): false once the user closed the window. */
  async #suggest(order, text, open) {
    const { app } = this, { action, kind, showing, selected } = order;
    if (action === 'unknown') return 'I can go to a month, search, and select, tag, collect or delete photos. Try one of the examples.';
    const picked = selected && app.picked();
    if (selected && !picked.size) return 'No photos are selected. Close this, select some with the round checks, then ask again.';
    const place = order.place && findPlaces(app.places(), order.place)[0]?.key;
    if (order.place && !place) return `I found no photos from "${order.place}".`;
    const lib = await app.find({ place, shows: showing });
    if (!open()) return '';
    const when = period(order, lib.taken);

    const noun = n => ({ videos: 'video', photos: 'photo', screenshots: 'screenshot' }[kind] ?? 'photo or video').replace(/$/, n === 1 ? '' : 's').replace('photo or videos', n ? 'photos and videos' : 'photos or videos');
    const asked = [order.month && new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(Date.UTC(2020, order.month - 1)), order.year || ''].filter(Boolean).join(' ');
    const about = [selected && 'that you selected', showing && `showing "${showing}"`, asked && `from ${when?.label ?? asked}`, place && `in ${placeName(place)}`].filter(Boolean).join(' ');
    const ids = (when === undefined ? [] : matching(lib, kind, when)).filter(id => !selected || picked.has(id)), what = `${ids.length.toLocaleString()} ${noun(ids.length)} ${about}`.trim();
    if (action === 'jump' && !asked) return 'Which month should I go to?';
    if (!about && kind === 'all' && ['tag', 'collect'].includes(action) && !/\b(all|every\w*|whole)\b/i.test(text)) return 'Which photos? Say what is in them, such as "tag photos with a cat as pets", or name a month or a place. You can also select some and write "tag the selected photos as pets".';
    if (!ids.length) return `I found no ${noun(0)} ${about}`.trim() + '.' + (showing && app.unread() ? ` Qwen has not read ${app.unread().toLocaleString()} of your photos yet.` : '');
    if (action === 'jump') return this.#agree(`Go to ${when.label}?`, `${what}.`, 'Go there', () => app.show({}, 'all', when));

    const see = () => app.show({ place, shows: showing }, kind, when), pick = async () => { await see(); app.pick(ids); };
    const guess = showing ? '\n\nQwen can be wrong about what is in a photo. Look at them first.' : '';
    if (action === 'search') return this.#agree(`Show ${what}?`, 'This only changes what you see.', 'Show them', see);
    if (action === 'select') return this.#agree(`Select ${what}?`, 'This only selects them. You decide what happens next.', 'Select them', pick);
    if (action === 'delete') {
      // A small model sometimes drops half of the request. Then this is what is left.
      if (!about && kind !== 'screenshots') return `I understood "delete all ${noun(0)}". I do not do that. Name a month, a place, or what is in the photos.`;
      await app.remove(ids, `Qwen understood: delete ${what}.${guess}`, pick);
      return '';
    }
    if (action === 'tag') {
      const tag = tagName(order.name);
      return tag ? this.#agree(`Add #${tag} to ${what}?`, 'You can remove the tag at any time.' + guess, 'Add the tag', () => app.tag(ids, tag), pick) : 'Which tag should I add?';
    }
    const name = order.name.trim(), album = app.albums().find(a => a.name.toLowerCase() === name.toLowerCase());
    if (!name) return 'Into which collection?';
    return this.#agree(`Add ${what} to "${album?.name ?? name}"?`, (album ? 'That collection already exists.' : 'This makes a new collection.') + ' Your files stay where they are.' + guess, 'Add them', () => app.collect(ids, album?.id, name), pick);
  }

  /** look: shows the photos instead, if the user wants to check first. */
  #agree(title, text, label, run, look) {
    const then = fn => async () => { await fn(); this.app.closeAsk(); this.dialog.close(); };
    this.app.ask(title, text, ['Cancel', () => this.app.closeAsk()], ...(look ? [['Show them first', then(look)]] : []), [label, then(run)]);
    return '';
  }
}
