// Admin → Analytics: what visitors (not signed in) look at, how often, and where they come from.
import { h, icon, toast, toastError, confirmDialog, plural, switchEl } from '../ui.js';
import { get, put, del } from '../api.js';

const SOURCES = {
  direct: ['Direct', 'Typed, bookmarked or from an app'],
  internal: ['Within WebPhoto', 'Clicked through from another WebPhoto page'],
  website: ['Other websites', 'A link on another site'],
  search: ['Search engines', 'Google, Bing, DuckDuckGo…'],
  social: ['Social media', 'Facebook, Instagram, Reddit…'],
  embed: ['Embedded on websites', 'The WordPress plugin'],
  private: ['Private browsers', 'Asked not to be tracked (DNT / GPC): counted only'],
};
const DEVICES = { desktop: 'Desktop', mobile: 'Phone', tablet: 'Tablet' };
const METRICS = [
  ['views', 'Views', 'Album pages, photos opened and website showings'],
  ['visitors', 'Visitors', 'Unique visitors per day'],
  ['photo', 'Photos opened', 'Photos opened in the viewer or a website lightbox'],
  ['embed', 'Website showings', 'Albums shown on other websites'],
  ['downloads', 'Downloads', 'Photos and zips downloaded'],
];
const PRESETS = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '12 months']];

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return dayOf(new Date(y, m - 1, d + n, 12)); };
const asDate = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, 12); };
const fmtDay = (day, opts = { month: 'short', day: 'numeric' }) => asDate(day).toLocaleDateString(undefined, opts);
const num = (n) => (n ?? 0).toLocaleString();
const countryName = (() => { try { const d = new Intl.DisplayNames(undefined, { type: 'region' }); return (c) => d.of(c) || c; } catch { return (c) => c; } })();
const flag = (c) => String.fromCodePoint(...[...c].map((ch) => 0x1f1a5 + ch.charCodeAt(0)));
const viewsOf = (d) => d.album + d.photo + d.embed + d.explore;

export async function analyticsTab(body) {
  let preset = +(sessionStorage.getItem('wp.an.preset') || 30);
  let range = null; // custom { from, to }
  let metric = sessionStorage.getItem('wp.an.metric') || 'views';
  const today = dayOf(new Date());
  const content = h('div.stack', { style: { gap: '18px' } });

  const fromIn = h('input.input.an-date', { type: 'date', max: today, 'aria-label': 'From' });
  const toIn = h('input.input.an-date', { type: 'date', max: today, 'aria-label': 'To' });
  const presetSeg = h('div.seg', PRESETS.map(([n, l]) => h('button', { class: !range && preset === n ? 'on' : '', onClick: () => {
    preset = n; range = null; sessionStorage.setItem('wp.an.preset', n); load();
  } }, l)));
  const onDates = () => { if (fromIn.value && toIn.value && fromIn.value <= toIn.value) { range = { from: fromIn.value, to: toIn.value }; load(); } };
  fromIn.addEventListener('change', onDates);
  toIn.addEventListener('change', onDates);
  const filters = h('div.an-filters', presetSeg, h('div.row.an-custom', fromIn, h('span.muted', '–'), toIn));
  body.replaceChildren(h('div.stack', { style: { gap: '18px' } }, filters, content));

  async function load() {
    const to = range?.to || today;
    const from = range?.from || addDays(to, -(preset - 1));
    fromIn.value = from; toIn.value = to;
    for (const [i, b] of [...presetSeg.children].entries()) b.classList.toggle('on', !range && PRESETS[i][0] === preset);
    content.replaceChildren(h('div.loading-more', h('div.spinner')));
    let d;
    try { d = await get(`/api/admin/analytics?from=${from}&to=${to}`); } catch (e) { content.replaceChildren(h('p.muted', e.message)); return; }
    draw(d);
  }

  function draw(d) {
    const t = d.totals, p = d.previousTotals;
    const views = t.album + t.photo + t.embed + t.explore;
    const prevViews = p.album + p.photo + p.embed + p.explore;
    const empty = !views && !t.downloads;
    content.replaceChildren(...[
      !d.settings.enabled ? h('div.an-note', icon('info'), 'Analytics is turned off: nothing new is being recorded. Turn it on under Settings below.') : null,
      h('div.stats.an-stats',
        stat('Views', views, prevViews, 'Album pages, photos opened and website showings'),
        stat('Visitors', t.visitors, p.visitors, 'Unique visitors, counted once a day'),
        stat('Photos opened', t.photo, p.photo),
        stat('Albums viewed', t.album, p.album, 'Album pages opened on WebPhoto'),
        stat('Website showings', t.embed, p.embed, 'Albums shown on another website'),
        stat('Downloads', t.downloads, p.downloads)),
      overTime(d),
      empty ? h('section.card', h('div.empty', { style: { padding: '28px 0' } }, h('div.art', icon('activity')), h('h2', 'No visits in these dates'),
        h('p', 'Views are counted when someone who isn’t signed in opens a shared album or public gallery, opens a photo, downloads, or sees an album on a website using the WordPress plugin.')))
        : null,
      empty ? null : h('div.grid-2', topPhotos(d.topPhotos), topAlbums(d.topAlbums)),
      empty ? null : h('div.grid-2',
        listCard('Where visitors come from', 'compass', d.sources.map((r) => ({ label: SOURCES[r.k]?.[0] || r.k, hint: SOURCES[r.k]?.[1], n: r.n })),
          'Views of WebPhoto’s own pages, by how the visitor arrived.'),
        listCard('Referring sites', 'link', d.referrers.map((r) => ({ label: r.host, hint: SOURCES[r.source]?.[0], n: r.n })),
          null, 'No visits from links on other sites yet.')),
      empty ? null : h('div.grid-2',
        websitesCard(d),
        h('div.stack', { style: { gap: '14px' } },
          listCard('Devices', 'monitor', d.devices.map((r) => ({ label: DEVICES[r.k] || r.k, n: r.n }))),
          listCard('Countries', 'globe', d.countries.map((r) => ({ label: `${flag(r.k)}  ${countryName(r.k)}`, n: r.n })),
            null, d.geo.available ? 'No countries recorded yet.' : 'Country lookup isn’t installed on this server.'))),
      settingsCard(d),
    ].filter(Boolean));
  }

  function stat(label, n, prev, hint) {
    let delta = null;
    if (prev || n) {
      const diff = n - prev;
      const txt = !prev ? 'new' : `${diff >= 0 ? '+' : '−'}${Math.abs(Math.round((diff / prev) * 100))}%`;
      delta = h('span.an-delta', { title: `${num(prev)} in the previous period` }, diff === 0 ? 'same as before' : `${txt} vs previous`);
    }
    return h('div.stat', { title: hint || '' }, h('div.k', label), h('div.v', num(n)), h('div.muted.small', delta || 'nothing in the previous period'));
  }

  // ---- views over time: one series at a time (no dual axis), with hover and a table view ----
  function overTime(d) {
    const days = d.days;
    const val = (x) => (metric === 'views' ? viewsOf(x) : x[metric] || 0);
    const meta = METRICS.find((m) => m[0] === metric) || METRICS[0];
    const max = Math.max(1, ...days.map(val));
    const step = niceStep(max);
    const top = Math.ceil(max / step) * step;
    const ticks = []; for (let v = 0; v <= top; v += step) ticks.push(v);
    const tip = h('div.an-tip.hidden');
    const bars = h('div.an-bars', { style: { gap: days.length > 120 ? '0' : days.length > 45 ? '1px' : '2px' } }, days.map((x) => {
      const v = val(x);
      return h('div.an-col', {
        onPointerenter: (e) => {
          tip.replaceChildren(h('b', fmtDay(x.day, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })), h('div', `${num(v)} ${meta[1].toLowerCase()}`),
            metric === 'views' ? h('div.muted', `${num(x.album)} album · ${num(x.photo)} photo · ${num(x.embed)} website`) : null);
          tip.classList.remove('hidden');
          const col = e.currentTarget.getBoundingClientRect(), box = bars.getBoundingClientRect();
          tip.style.left = `${Math.min(Math.max(col.left - box.left + col.width / 2, 70), box.width - 70)}px`;
        },
        onPointerleave: () => tip.classList.add('hidden'),
      }, h('div.an-bar', { style: { height: v ? `max(2px, ${(v / top) * 100}%)` : '0' } }));
    }));
    const labelEvery = Math.ceil(days.length / (window.innerWidth < 700 ? 4 : 7));
    const xAxis = h('div.an-x', days.map((x, i) => (i % labelEvery === 0
      ? h('span', { style: { left: `${((i + 0.5) / days.length) * 100}%` } }, fmtDay(x.day)) : null)).filter(Boolean));
    const plot = h('div.an-plot',
      h('div.an-grid', ticks.slice().reverse().map((v) => h('div', h('span', num(v))))),
      bars, tip);
    let asTable = false;
    const area = h('div', plot, xAxis);
    const tableBtn = h('button.btn.sm', { onClick: () => {
      asTable = !asTable;
      tableBtn.replaceChildren(icon(asTable ? 'activity' : 'list'), asTable ? 'Chart' : 'Table');
      area.replaceChildren(...(asTable ? [h('div.an-table', h('table.tbl', h('thead', h('tr', h('th', 'Day'), ...METRICS.map((m) => h('th.num', m[1])))),
        h('tbody', days.slice().reverse().map((x) => h('tr', h('td', fmtDay(x.day, { weekday: 'short', month: 'short', day: 'numeric' })),
          ...METRICS.map((m) => h('td.num', num(m[0] === 'views' ? viewsOf(x) : x[m[0]]))))))))] : [plot, xAxis]));
    } }, icon('list'), 'Table');
    const seg = h('div.seg.sm', METRICS.map(([k, l, hint]) => h('button', { class: k === metric ? 'on' : '', title: hint, onClick: () => {
      metric = k; sessionStorage.setItem('wp.an.metric', k); card.replaceWith(overTime(d));
    } }, l)));
    const card = h('section.card',
      h('div.row', { style: { flexWrap: 'wrap' } }, h('h3.grow', `${meta[1]} per day`), seg, tableBtn),
      h('p.muted.small', { style: { margin: 0 } }, meta[2]),
      area);
    return card;
  }

  function topPhotos(rows) {
    return h('section.card',
      h('div.row', icon('image'), h('h3.grow', 'Most-opened photos')),
      rows.length ? h('div.an-photos', rows.map((r, i) => h(r.gone ? 'div.an-photo' : 'a.an-photo', {
        href: r.gone ? undefined : (r.albumId && !r.gone ? `/albums/${r.albumId}` : undefined), 'data-link': '',
        title: [r.filename, r.albumTitle && `in ${r.albumTitle}`].filter(Boolean).join(' '),
      },
      r.gone ? h('div.ph', icon('image')) : h('img', { src: `/api/photos/${r.id}/img/thumb?v=${r.version}`, alt: r.filename || '', loading: 'lazy' }),
      h('span.an-rank', String(i + 1)),
      h('span.an-count', icon('eye'), num(r.views)))))
        : h('p.muted', 'No photos opened yet.'));
  }

  function topAlbums(rows) {
    return h('section.card', { style: { padding: '16px 8px 6px' } },
      h('div.row', { style: { padding: '0 10px' } }, icon('album'), h('h3.grow', 'Albums')),
      rows.length ? h('div.an-scroll', h('table.tbl.an-albums',
        h('thead', h('tr', h('th', 'Album'), h('th.num', { title: 'Album page opened on WebPhoto' }, 'Page'), h('th.num', { title: 'Photos opened' }, 'Photos'),
          h('th.num', { title: 'Shown on other websites' }, 'Websites'), h('th.num', 'Downloads'))),
        h('tbody', rows.map((r) => h('tr',
          h('td', r.gone ? h('span.muted', 'Deleted album') : h('a', { href: `/albums/${r.id}`, 'data-link': '' }, r.title),
            !r.gone && !r.shared ? h('span.muted.small', ' · no longer shared') : null),
          h('td.num', num(r.albumViews)), h('td.num', num(r.photoViews)), h('td.num', num(r.embedViews)), h('td.num', num(r.downloads)))))))
        : h('p.muted', { style: { padding: '0 10px' } }, 'No album views yet.'));
  }

  function websitesCard(d) {
    const pages = d.pages.length ? h('div', { style: { marginTop: '6px' } }, h('div.label', { style: { margin: '4px 0 6px' } }, 'Pages'),
      barList(d.pages.map((r) => ({ label: `${r.host}${r.path}`, n: r.n })))) : null;
    return h('section.card',
      h('div.row', icon('globe'), h('h3.grow', 'Websites showing your albums')),
      d.websites.length
        ? h('div', barList(d.websites.map((r) => ({ label: r.host, hint: `${num(r.shown)} showings · ${num(r.opened)} photos opened`, n: r.shown + r.opened }))), pages)
        : h('p.muted', { style: { margin: 0 } }, 'Albums shown with the WordPress plugin appear here, with the site and page.'));
  }

  function listCard(title, ic, rows, sub, emptyText = 'Nothing yet.') {
    return h('section.card',
      h('div.row', icon(ic), h('h3.grow', title)),
      sub ? h('p.muted.small', { style: { margin: 0 } }, sub) : null,
      rows.length ? barList(rows) : h('p.muted', { style: { margin: 0 } }, emptyText));
  }

  function barList(rows) {
    const max = Math.max(1, ...rows.map((r) => r.n));
    const total = rows.reduce((s, r) => s + r.n, 0);
    return h('div.an-list', rows.map((r) => h('div.an-item', { title: `${r.label}: ${num(r.n)} (${Math.round((r.n / total) * 100)}%)` },
      h('div.an-fill', { style: { width: `${(r.n / max) * 100}%` } }),
      h('span.an-label', r.label, r.hint ? h('span.muted.small', ` · ${r.hint}`) : null),
      h('span.an-n', num(r.n)))));
  }

  function settingsCard(d) {
    const s = d.settings;
    const save = async (patch) => {
      try { await put('/api/admin/analytics/settings', patch); toast('Saved'); load(); } catch (e) { toastError(e); }
    };
    const keep = h('select.input', { style: { width: 'auto' }, onChange: (e) => save({ retentionDays: +e.target.value }) },
      [30, 90, 180, 365, 730].map((n) => h('option', { value: n, selected: n === s.retentionDays }, n >= 365 ? plural(n / 365, 'year') : `${n} days`)));
    if (![30, 90, 180, 365, 730].includes(s.retentionDays)) keep.prepend(h('option', { value: s.retentionDays, selected: true }, `${s.retentionDays} days`));
    return h('section.card',
      h('div.row', icon('shield'), h('h3.grow', 'Analytics settings'), switchEl(s.enabled, (on) => save({ enabled: on }))),
      h('p.muted', { style: { margin: 0 } },
        'Only visitors who aren’t signed in are counted; your family’s own browsing never is. No IP addresses are stored: a visitor is a code made from their address and browser that changes every day, so they can be counted once a day but not followed. Browsers that ask not to be tracked (Do Not Track or Global Privacy Control) are counted as a view and nothing more. Bots and link previews are ignored.'),
      h('div.kv',
        h('span.k', { style: { alignSelf: 'center' } }, 'Keep details for'), h('div.row', keep, h('span.muted.small', 'then only daily totals per photo, album and source are kept')),
        h('span.k', 'Oldest detail'), h('span', d.oldestEvent ? fmtDay(d.oldestEvent, { year: 'numeric', month: 'short', day: 'numeric' }) : '—'),
        h('span.k', 'Countries'), h('span', d.geo.available
          ? ['Looked up on this server, never online', d.geo.builtAt && `(database from ${fmtDay(d.geo.builtAt, { year: 'numeric', month: 'short' })})`].filter(Boolean).join(' ')
          : 'Not available: no country database is installed')),
      h('div.row', { style: { flexWrap: 'wrap' } },
        h('button.btn.sm', { onClick: async () => {
          if (!(await confirmDialog({ title: 'Delete all analytics?', message: 'Every recorded view, download and daily total is deleted. This can’t be undone.', confirmLabel: 'Delete analytics', danger: true }))) return;
          try { await del('/api/admin/analytics'); toast('Analytics deleted'); load(); } catch (e) { toastError(e); }
        } }, icon('trash'), 'Delete all analytics'),
        h('div.spacer'),
        d.geo.available ? h('a.muted.small', { href: 'https://db-ip.com', target: '_blank', rel: 'noopener noreferrer' }, 'IP Geolocation by DB-IP') : null));
  }

  await load();
}

function niceStep(max) {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * mag);
}
