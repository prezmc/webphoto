// Pages that work without signing in: shared album links and the public gallery.
import { h, icon, toastError, plural, dateRange, downloadUrl, initials } from '../ui.js';
import { get, post, shareUrls, track, renamedLanding } from '../api.js';
import { PhotoGrid } from '../components/grid.js';
import { openViewer } from '../components/viewer.js';
import { coverImg } from '../cover.js';
import { sortBar, sortLoaded, sortAlbums, readSort, ALBUM_SORTS } from '../components/sortbar.js';

function topbar(app, user, extra) {
  return h('header.public-top',
    h('a.brand', { href: user ? '/explore' : '/', 'data-link': '' }, h('div.logo'), app.appName),
    h('div.spacer'), extra,
    user ? h('a.btn.sm', { href: '/', 'data-link': '' }, 'Open library') : h('a.btn.sm', { href: '/login', 'data-link': '' }, 'Sign in'));
}

/** A shared album: by secret token (/s/<token>) or, for public galleries, by name (/g/<slug>). */
export async function shareView(root, app, token, slug) {
  const main = h('main.public-main');
  root.append(h('div', topbar(app, app.user), main));
  let data;
  try {
    if (slug) token = (await get(`/api/public/g/${encodeURIComponent(slug)}`)).token;
    data = await get(`/api/public/albums/${token}`);
  } catch (e) {
    if (e.data?.needPassword) return passwordGate(main, e.data, token, () => { root.replaceChildren(); shareView(root, app, token, slug); });
    main.append(h('div.empty', h('div.art', icon('link')), h('h2', e.status === 410 ? 'Link expired' : slug ? 'Gallery not found' : 'Link unavailable'), h('p', e.message)));
    return;
  }
  const { album, photos, galleries } = data;
  // Old token links to a public gallery show its readable address instead.
  if (album.slug && location.pathname !== `/g/${album.slug}`) {
    renamedLanding(location.pathname, `/g/${album.slug}`);
    history.replaceState(null, '', `/g/${album.slug}`);
  }
  if (!app.user) track('album', { token });
  document.title = `${album.title} · ${app.appName}`;
  const urls = shareUrls(token);
  const grid = new PhotoGrid({
    urls, grouped: false, selectable: false, showFavorites: false,
    onOpen: (i) => openViewer({ photos: grid.photos, index: i, urls, mode: 'public', allowDownload: album.allowDownload,
      onShow: app.user ? null : (p) => track('photo', { token, photoId: p.id }) }),
  });
  // Photos come in the album's own order (arranged by hand, or oldest first).
  photos.forEach((p, i) => { p.pos = i; });
  grid.photos = photos;
  // Dates only when the owner shows them on this album.
  const hasDates = photos.some((p) => p.takenAt != null);
  const sorts = [...(album.customOrder ? [['custom', 'Album order']] : []), ['oldest', 'Oldest first'], ['newest', 'Newest first']];
  const sorter = hasDates ? sortLoaded(grid, { sorts, defaultSort: album.customOrder ? 'custom' : 'oldest' }) : null;
  sorter?.apply();
  const pager = galleries ? galleryPager(root, app, album, galleries) : null;
  main.append(
    h('div.album-hero',
      pager ? h('div.hero-title', h('h1', album.title), pager) : h('h1', album.title),
      album.description ? h('p.desc', album.description) : null,
      h('div.meta',
        h('span.row', h('div.avatar', { style: { width: '26px', height: '26px', fontSize: '11px' } }, initials(album.ownerName)), album.ownerName),
        h('span', plural(photos.length, 'photo')),
        album.firstAt ? h('span', dateRange(album.firstAt, album.lastAt)) : null,
        h('div.spacer'),
        album.allowDownload && photos.length ? h('button.btn.sm', { onClick: () => downloadUrl(`/api/public/albums/${token}/zip`) }, icon('download'), 'Download all') : null)),
    ...[sorter && photos.length > 1 ? sorter.el : null, sorter?.empty, grid.el].filter(Boolean));
  requestAnimationFrame(() => grid.render());
}

/**
 * A public gallery's way around: "Galleries › <title>" in the top bar, and a small pager
 * by the title to the newer and older galleries (Public galleries' order), also on ← / →.
 */
function galleryPager(root, app, album, g) {
  const home = app.user ? '/explore' : '/';
  root.querySelector('.public-top .brand')?.after(
    h('span.crumb-sep'),
    h('nav.crumbs', { 'aria-label': 'Breadcrumb' },
      h('a', { href: home, 'data-link': '' }, 'Galleries'), icon('right'), h('span', { 'aria-current': 'page' }, album.title)));
  const href = (x) => (x.slug ? `/g/${x.slug}` : `/s/${x.token}`);
  const link = (x, dir) => x && h('a.gal-step', {
    href: href(x), 'data-link': '', title: `${dir === 'newer' ? 'Newer' : 'Older'} gallery: ${x.title}`,
    'aria-label': `${dir === 'newer' ? 'Newer' : 'Older'} gallery: ${x.title}`,
  }, dir === 'newer' ? [icon('left'), h('span', x.title)] : [h('span', x.title), icon('right')]);
  const newer = link(g.newer, 'newer'), older = link(g.older, 'older');
  if (!newer && !older) return null;
  const nav = h('nav.gal-pager', { 'aria-label': `Other galleries (${g.position} of ${g.total})` },
    ...[newer, newer && older ? h('span.gal-sep', { 'aria-hidden': 'true' }) : null, older].filter(Boolean));
  // ← / → step through galleries, except while a photo, dialog or text field has the keys.
  const onKey = (e) => {
    if (!nav.isConnected) return document.removeEventListener('keydown', onKey);
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (document.querySelector('.viewer, .modal, .modal-backdrop')) return;
    const to = e.key === 'ArrowLeft' ? newer : e.key === 'ArrowRight' ? older : null;
    if (to) { e.preventDefault(); to.click(); }
  };
  document.addEventListener('keydown', onKey);
  return nav;
}

function passwordGate(main, info, token, onUnlocked) {
  const input = h('input.input', { type: 'password', placeholder: 'Password', autocomplete: 'off' });
  const err = h('div.form-error');
  const form = h('form', {
    onSubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try { await post(`/api/public/albums/${token}/unlock`, { password: input.value }); onUnlocked(); } catch (x) { err.textContent = x.message; }
    },
  }, input, err, h('button.btn.primary', { type: 'submit' }, 'View album'));
  main.append(h('div.auth-wrap', { style: { minHeight: 'calc(100vh - 64px)', background: 'none' } },
    h('div.auth-card', h('div.logo'), h('h1', info.title || 'Protected album'), h('p.sub', `Shared by ${info.ownerName || 'someone'} · enter the password to view`), form)));
  setTimeout(() => input.focus(), 50);
}

/** The public home page (signed-out visitors at "/") and /explore. */
export async function exploreView(root, app, { home = false } = {}) {
  let albums;
  try { ({ albums } = await get('/api/public/explore')); } catch (e) { albums = []; toastError(e); }
  // A private server with nothing public: send visitors straight to sign-in.
  if (home && !albums.length) { window.dispatchEvent(new CustomEvent('wp:navigate', { detail: '/login' })); return; }
  const main = h('main.public-main');
  root.append(h('div', topbar(app, app.user), main));
  if (!app.user) track('explore');
  main.append(h('div.page-head', h('div.grow', h('h1', home ? 'Galleries' : 'Public galleries'), h('p', 'Photo galleries shared on this server.'))));
  try {
    if (!albums.length) {
      main.append(h('div.empty', h('div.art', icon('compass')), h('h2', 'No public galleries yet'), h('p', 'Albums set to “Public gallery” will appear here.')));
      return;
    }
    const card = (a) => h('a.album-card', { href: a.slug ? `/g/${a.slug}` : `/s/${a.token}`, 'data-link': '', style: { color: 'inherit' } },
      h('div.cover',
        a.cover && !a.locked ? coverImg(shareUrls(a.token).img, a.cover, a.coverFrame) : h('div.ph', icon(a.locked ? 'lock' : 'image'))),
      h('h3', a.title),
      h('div.meta', [a.ownerName, plural(a.count, 'photo'), dateRange(a.firstAt, a.lastAt)].filter(Boolean).join(' · ')));
    const list = h('div');
    const draw = (st) => {
      // Newest/oldest use the server's order: it knows the dates of albums that don't show them.
      const plain = !st.from && !st.to;
      const sorted = plain && st.sort === 'newest' ? [...albums] : plain && st.sort === 'oldest' ? [...albums].reverse() : sortAlbums(albums, st);
      list.replaceChildren(sorted.length ? h('div.album-grid', sorted.map(card))
        : h('div.empty', h('div.art', icon('calendar')), h('h2', 'No galleries from these dates'), h('p', 'Try a wider date range.')));
    };
    const sorts = ALBUM_SORTS;
    const state = readSort(sorts, 'newest');
    main.append(...[albums.length > 1 ? sortBar({ state, sorts, defaultSort: 'newest', dates: albums.some((a) => a.firstAt), onChange: draw }) : null, list].filter(Boolean));
    draw(state);
  } catch (e) { toastError(e); }
}
