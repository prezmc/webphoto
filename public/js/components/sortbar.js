// Sort order and date range for a page of photos or albums. The choice lives in the
// address bar (?sort=oldest&from=2019-06-01&to=2019-08-31), so it survives reloads and
// can be bookmarked, and changing it doesn't reload the page.
import { h, icon } from '../ui.js';

export const PHOTO_SORTS = [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['added', 'Recently added']];
export const ALBUM_SORTS = [['newest', 'Newest photos'], ['oldest', 'Oldest photos'], ['recent', 'Recently updated'], ['title', 'Title A–Z'], ['count', 'Most photos']];

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
const dayStart = (d) => Date.parse(`${d}T00:00:00Z`);
const DAY = 86400000;

/** { sort, from, to } from the address bar; sort falls back to defaultSort. */
export function readSort(sorts, defaultSort) {
  const q = new URLSearchParams(location.search);
  const sort = sorts.some(([k]) => k === q.get('sort')) ? q.get('sort') : defaultSort;
  return { sort, from: isDate(q.get('from')) ? q.get('from') : '', to: isDate(q.get('to')) ? q.get('to') : '' };
}

/** Whether a capture time (stored as wall-clock UTC) falls in the from/to day range. */
export function inRange(t, { from, to }) {
  if (!from && !to) return true;
  if (t == null) return false;
  return (!from || t >= dayStart(from)) && (!to || t < dayStart(to) + DAY);
}

/** Sort and filter photos already loaded (albums, people, shared galleries). */
export function sortPhotos(photos, st) {
  // An album's own order: p.pos is each photo's place in it (set when the album loads or is rearranged).
  if (st.sort === 'custom') return photos.filter((p) => inRange(p.takenAt, st)).sort((a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity));
  const key = st.sort === 'added' ? (p) => p.addedAt || 0 : (p) => p.takenAt || 0;
  const dir = st.sort === 'oldest' ? 1 : -1;
  return photos.filter((p) => inRange(p.takenAt, st))
    .sort((a, b) => (key(a) - key(b)) * dir || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * dir);
}

/** Sort and filter albums: a date range keeps albums whose photos overlap it. */
export function sortAlbums(albums, st) {
  const f = st.from ? dayStart(st.from) : -Infinity, t = st.to ? dayStart(st.to) + DAY : Infinity;
  const list = st.from || st.to ? albums.filter((a) => a.firstAt != null && a.lastAt >= f && a.firstAt < t) : [...albums];
  const by = {
    recent: (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
    newest: (a, b) => (b.lastAt ?? -Infinity) - (a.lastAt ?? -Infinity),
    oldest: (a, b) => (a.firstAt ?? Infinity) - (b.firstAt ?? Infinity),
    title: (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }),
    count: (a, b) => (b.count || 0) - (a.count || 0),
  }[st.sort] || (() => 0);
  return list.sort(by);
}

/**
 * The control: a Sort menu, then From/To dates (dates: false to leave them out, e.g. when
 * the search filters already have them). onChange(state) runs after the URL is updated.
 */
export function sortBar({ state, sorts, defaultSort, onChange, dates = true }) {
  let st = { ...state };
  const sel = h('select.input', { 'aria-label': 'Sort order', onChange: () => set({ sort: sel.value }) },
    sorts.map(([k, l]) => h('option', { value: k, selected: k === st.sort }, l)));
  const from = h('input.input', { type: 'date', 'aria-label': 'From date', title: 'From', value: st.from, onChange: () => set({ from: from.value }) });
  const to = h('input.input', { type: 'date', 'aria-label': 'To date', title: 'To', value: st.to, onChange: () => set({ to: to.value }) });
  const clear = h('button.btn.sm.ghost', { onClick: () => set({ from: '', to: '' }) }, icon('x'), 'All dates');

  function set(changes) {
    st = { ...st, ...changes };
    // Picked the wrong way round: swap rather than show nothing.
    if (st.from && st.to && st.from > st.to) st = { ...st, from: st.to, to: st.from };
    sel.value = st.sort; from.value = st.from; to.value = st.to;
    const q = new URLSearchParams(location.search);
    for (const [k, v] of [['sort', st.sort === defaultSort ? '' : st.sort], ['from', st.from], ['to', st.to]]) v ? q.set(k, v) : q.delete(k);
    const qs = q.toString();
    history.replaceState(history.state, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
    clear.classList.toggle('hidden', !(st.from || st.to));
    el.classList.toggle('dated', !!(st.from || st.to));
    onChange({ ...st });
  }
  clear.classList.toggle('hidden', !(st.from || st.to));
  const el = h('div.sortbar', { class: st.from || st.to ? 'dated' : '' },
    h('label.sb-field', icon('sort'), sel),
    ...(dates ? [h('label.sb-field', icon('calendar'), from), h('span.muted', '–'), to, clear] : []));
  el.set = set; // change the sort or dates from elsewhere, as if picked here
  return el;
}

/**
 * Sorting for a PhotoGrid whose photos are all loaded. Photos the date range hides are
 * kept aside, so removing or adding photos in between doesn't lose any.
 * Returns { el: the control, empty: "nothing in these dates" message, apply() }.
 */
export function sortLoaded(grid, { sorts = PHOTO_SORTS, defaultSort = 'newest', dates = true, groupable = false, onApply } = {}) {
  let st = readSort(sorts, defaultSort);
  if (!dates) st = { ...st, from: '', to: '' };
  let hidden = [];
  const empty = h('div.empty.hidden', h('div.art', icon('calendar')), h('h2', 'Nothing from these dates'), h('p', 'Try a wider date range.'));
  function apply() {
    const pool = [...grid.photos, ...hidden];
    grid.photos = sortPhotos(pool, st);
    const shown = new Set(grid.photos.map((p) => p.id));
    hidden = pool.filter((p) => !shown.has(p.id));
    if (groupable) grid.grouped = st.sort !== 'added';
    empty.classList.toggle('hidden', grid.photos.length > 0 || !pool.length);
    grid.render();
    onApply?.({ shown: grid.photos.length, total: pool.length, filtered: !!(st.from || st.to), sort: st.sort });
  }
  const el = sortBar({ state: st, sorts, defaultSort, dates, onChange: (s) => { st = s; grid.clearSelection(); apply(); } });
  return { el, empty, apply, set: (changes) => el.set(changes) };
}
