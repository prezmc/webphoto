// Search filter bar: tag, person, place, camera, type, dates, favourites.
// State lives in the URL (/search?q=…&tag=…&country=…), so results can be bookmarked.
import { h, icon } from '../ui.js';
import { get } from '../api.js';

export const FILTER_KEYS = ['tag', 'person', 'country', 'city', 'camera', 'type', 'from', 'to', 'fav'];

let facetCache = null, facetAt = 0;
export async function facets() {
  if (!facetCache || Date.now() - facetAt > 60000) { facetCache = await get('/api/photos/facets'); facetAt = Date.now(); }
  return facetCache;
}

/** Current filters from a query string → { key: value } (only the ones that are set). */
export function readFilters(qs) {
  const out = {};
  for (const k of FILTER_KEYS) if (qs.get(k)) out[k] = qs.get(k);
  return out;
}

export function filterBar(ctx, q, current) {
  const bar = h('div.filter-bar', h('div.spinner'));
  const go = (changes) => {
    const next = { ...current, ...changes };
    if ('country' in changes && changes.country !== current.country) delete next.city;
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    for (const k of FILTER_KEYS) if (next[k]) qs.set(k, next[k]);
    const sort = new URLSearchParams(location.search).get('sort'); // keep the chosen order
    if (sort) qs.set('sort', sort);
    ctx.navigate(`/search${qs.toString() ? `?${qs}` : ''}`, { replace: true });
  };
  const select = (key, label, options) => {
    if (!options.length && !current[key]) return null;
    const el = h('select.input', { 'aria-label': label, onChange: (e) => go({ [key]: e.target.value }) },
      h('option', { value: '' }, label),
      options.map(([v, text]) => h('option', { value: v, selected: String(v) === String(current[key] || '') }, text)));
    if (current[key]) el.classList.add('on');
    return el;
  };
  const n = (x) => ` (${x.count.toLocaleString()})`;
  facets().then((f) => {
    const cities = f.cities.filter((c) => !current.country || c.country === current.country);
    bar.replaceChildren(...[icon('filter'),
      select('tag', 'Tag', f.tags.map((t) => [t.id, `#${t.name}${n(t)}`])),
      select('person', 'Person', f.people.map((p) => [p.id, `${p.name}${n(p)}`])),
      select('country', 'Country', f.countries.map((c) => [c.name, `${c.name}${n(c)}`])),
      select('city', 'Town / city', cities.map((c) => [c.name, `${c.name}${current.country ? '' : `, ${c.country}`}${n(c)}`])),
      select('camera', 'Camera', f.cameras.map((c) => [c.name, `${c.name}${n(c)}`])),
      select('type', 'Type', [['photo', 'Photos'], ['video', 'Videos'], ['live', 'Live Photos']]),
      h('input.input', { type: 'date', title: 'From', 'aria-label': 'From date', value: current.from || '', onChange: (e) => go({ from: e.target.value }) }),
      h('span.muted', '–'),
      h('input.input', { type: 'date', title: 'To', 'aria-label': 'To date', value: current.to || '', onChange: (e) => go({ to: e.target.value }) }),
      h('button.chip', { class: current.fav ? 'on' : '', onClick: () => go({ fav: current.fav ? '' : '1' }) }, icon('heart'), ' Favorites'),
      Object.keys(current).length ? h('button.btn.sm.ghost', { onClick: () => go(Object.fromEntries(FILTER_KEYS.map((k) => [k, '']))) }, 'Clear filters') : null].filter(Boolean));
  }).catch(() => bar.replaceChildren());
  return bar;
}
