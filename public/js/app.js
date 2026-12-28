import { h, icon, clear, popover, toastError, bytes, initials, plural } from './ui.js';
import { get, post, library } from './api.js';
import './scrolling.js';
import { libraryView } from './views/library.js';
import { albumsView, albumView } from './views/albums.js';
import { settingsView } from './views/settings.js';
import { adminView } from './views/admin.js';
import { shareView, exploreView } from './views/public.js';
import { authView } from './views/auth.js';
import { mfaSetupView } from './views/mfa-setup.js';
import { mapView } from './views/map.js';
import { peopleView, personView } from './views/people.js';
import { lockedView } from './views/locked.js';
import { backupView } from './views/backup.js';
import { duplicatesView } from './views/duplicates.js';
import { foldersView } from './views/folders.js';
import { filterBar, readFilters } from './components/filters.js';
import { pickFiles, installDropZone, onUploaded } from './components/upload.js';
import { onImportChange, dismissImport, watchNasImport } from './import-tracker.js';
import { updateIndicator } from './updates.js';
import { applyLook, updateThemeColor } from './themes.js';

const root = document.getElementById('app');
const app = { user: null, appName: 'WebPhoto', status: {}, defaultTheme: 'classic' };
let shell = null;         // persistent layout while signed in
let cleanups = [];
let dropTarget = {};
let currentCtx = null;

// ---------------- Theme ----------------
// Light/dark mode is per device (localStorage; boot.js applies it before first paint).
// The theme ("look") is per account, on the server, which also writes it into the page HTML.
const mq = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  let t = 'system';
  try { t = localStorage.getItem('wp.theme') || 'system'; } catch {}
  document.documentElement.dataset.theme = t === 'system' ? (mq.matches ? 'dark' : 'light') : t;
  updateThemeColor();
}
app.setTheme = (t) => { try { localStorage.setItem('wp.theme', t); } catch {} applyTheme(); };
mq.addEventListener('change', applyTheme);
applyTheme();
/** The theme this visitor should see: their own choice, or the site default. */
app.look = () => app.user?.theme || app.defaultTheme || 'classic';
app.applyLook = () => applyLook(app.look());

app.setUser = (u) => { app.user = u; app.applyLook(); if (shell) shell.updateUser(); };

// ---------------- Routing ----------------
export function navigate(path, { replace = false } = {}) {
  if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
  route();
}
window.addEventListener('popstate', () => route());
window.addEventListener('wp:navigate', (e) => navigate(e.detail));
window.addEventListener('wp:unauthorized', () => { if (app.user) { app.user = null; shell = null; app.applyLook(); navigate('/login', { replace: true }); } });
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || a.target === '_blank') return;
  e.preventDefault();
  document.querySelector('.app')?.classList.remove('nav-open');
  navigate(a.getAttribute('href'));
});
document.addEventListener('keydown', (e) => {
  if (document.querySelector('.overlay, .viewer, .editor')) return;
  if (e.target.matches('input, textarea, [contenteditable="true"]')) return;
  if (currentCtx?.onKey?.(e)) { e.preventDefault(); return; }
  if (e.key === '/' && shell) { e.preventDefault(); shell.search.focus(); }
});

function runCleanups() { for (const fn of cleanups) { try { fn(); } catch {} } cleanups = []; }

async function route() {
  runCleanups();
  document.querySelector('.popover')?.remove();
  const path = location.pathname;
  const q = new URLSearchParams(location.search);
  document.title = app.appName;

  // Public pages (no sign-in needed)
  let m;
  if ((m = path.match(/^\/s\/([\w-]+)$/))) { shell = null; clear(root); return shareView(root, app, m[1]); }
  if ((m = path.match(/^\/g\/([\w-]+)$/))) { shell = null; clear(root); return shareView(root, app, null, m[1]); }
  if (path === '/explore') { shell = null; clear(root); return exploreView(root, app); }

  if (app.status.setupRequired) {
    if (path !== '/setup') return navigate('/setup', { replace: true });
    shell = null; clear(root);
    return authView(root, app, { setup: true, onDone: (u) => { app.status.setupRequired = false; app.user = u; navigate('/', { replace: true }); } });
  }
  if (!app.user) {
    // Visitors land on the public galleries; everything else needs signing in.
    if (path === '/') { shell = null; clear(root); return exploreView(root, app, { home: true }); }
    if (path !== '/login') {
      sessionStorage.setItem('wp.next', path + location.search);
      return navigate('/login', { replace: true });
    }
    shell = null; clear(root);
    return authView(root, app, { setup: false, onDone: async (u) => { app.user = u; app.applyLook(); try { const st = await get('/api/auth/status'); app.status.smartSearch = st.smartSearch; app.status.faces = st.faces; library.id = st.libraryId ?? null; } catch {} navigate(sessionStorage.getItem('wp.next') || '/', { replace: true }); sessionStorage.removeItem('wp.next'); } });
  }
  if (path === '/login' || path === '/setup') return navigate('/', { replace: true });
  // An administrator requires two-step sign-in and this account hasn't set it up yet.
  if (app.user.mfaSetupRequired) {
    shell = null; clear(root);
    return mfaSetupView(root, app, { onDone: () => navigate(sessionStorage.getItem('wp.next') || '/', { replace: true }) });
  }

  if (!shell) shell = buildShell();
  shell.setActive(path);
  shell.setSelection(null);
  dropTarget = {};
  clear(shell.content);
  shell.main.scrollTop = 0;
  shell.search.value = path === '/search' ? q.get('q') || '' : '';

  const ctx = currentCtx = {
    user: app.user,
    status: app.status,
    main: shell.main,
    content: shell.content,
    navigate,
    reload: () => route(),
    setSelection: shell.setSelection,
    setDropTarget: (t) => { dropTarget = t; },
    onCleanup: (fn) => cleanups.push(fn),
    onKey: null,
  };
  try {
    if (path === '/') return libraryView(ctx, 'library');
    if (path === '/favorites') return libraryView(ctx, 'favorites');
    if (path === '/archive') return libraryView(ctx, 'archive');
    if (path === '/videos') return libraryView(ctx, 'videos');
    if (path === '/map') return await mapView(ctx);
    if (path === '/people') return await peopleView(ctx);
    if ((m = path.match(/^\/people\/([\w-]+)$/))) return await personView(ctx, m[1]);
    if (path === '/locked') return await lockedView(ctx);
    if (path === '/backup') return await backupView(ctx);
    if (path === '/trash') return libraryView(ctx, 'trash');
    if (path === '/duplicates') return await duplicatesView(ctx);
    if (path === '/search') {
      const filters = readFilters(q);
      return libraryView(ctx, 'search', q.get('q') || '', { filters, below: filterBar(ctx, q.get('q') || '', filters) });
    }
    if (path === '/folders') return await foldersView(ctx, q.get('path') || '');
    if (path === '/albums') return await albumsView(ctx);
    if ((m = path.match(/^\/albums\/([\w-]+)$/))) return await albumView(ctx, m[1]);
    if (path === '/settings') return await settingsView(ctx, app);
    if (path === '/admin' && app.user.role === 'admin') return await adminView(ctx);
    ctx.content.append(h('div.empty', h('div.art', icon('compass')), h('h2', 'Page not found'), h('a.btn', { href: '/', 'data-link': '' }, 'Go to Photos')));
  } catch (e) { toastError(e); }
}

// ---------------- Shell ----------------
/** Sidebar card for a Google Photos import, on every page while it runs (and once it ends). */
function importIndicator() {
  const n = (x) => (x || 0).toLocaleString();
  const el = h('div.import-pill.hidden', { role: 'button', tabIndex: 0, title: 'Open the import in Admin', onClick: () => navigate('/admin?tab=library') });
  onImportChange((c) => {
    el.classList.toggle('hidden', !c);
    if (!c) return;
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
    const title = c.running ? (c.phase === 'reading' ? 'Reading Google export…' : `Importing from Google · ${pct}%`)
      : c.error ? 'Google import failed' : c.stopped ? 'Google import stopped' : 'Google import finished';
    const sub = c.running ? (c.total ? `${n(c.done)} of ${n(c.total)}${c.kind === 'nas' ? ' · on the NAS' : ' · keep this tab open'}` : '')
      : `${n(c.imported)} new${c.failed ? ` · ${n(c.failed)} failed` : ''}`;
    el.classList.toggle('done', !c.running);
    el.replaceChildren(...[
      c.running ? h('div.spinner') : icon(c.error || c.stopped ? 'x' : 'check'),
      h('div.ip-body', h('div.ip-title', title), sub ? h('div.ip-sub', sub) : null, c.running ? h('div.bar', h('div', { style: { width: `${pct}%` } })) : null),
      c.running ? null : h('button.icon-btn.ip-close', { title: 'Dismiss', onClick: (e) => { e.stopPropagation(); dismissImport(); } }, icon('x')),
    ].filter(Boolean));
  });
  watchNasImport();
  return el;
}

function buildShell() {
  clear(root);
  const navItem = (path, ic, label) => h('a.nav-item', { href: path, 'data-link': '', 'data-path': path, 'data-label': label }, icon(ic), label);
  const adminLink = navItem('/admin', 'shield', 'Admin');
  const peopleLink = navItem('/people', 'face', 'People');
  const meter = h('div.storage-meter');
  const sidebar = h('nav.sidebar',
    h('a.brand', { href: '/', 'data-link': '', style: { color: 'inherit' } }, h('div.logo'), app.appName),
    navItem('/', 'image', 'Photos'),
    navItem('/albums', 'album', 'Albums'),
    peopleLink,
    navItem('/map', 'map', 'Places'),
    navItem('/folders', 'folder', 'Folders'),
    navItem('/favorites', 'heart', 'Favorites'),
    navItem('/videos', 'video', 'Videos'),
    navItem('/explore', 'compass', 'Public galleries'),
    h('div.nav-sep'),
    navItem('/locked', 'lock', 'Locked folder'),
    navItem('/archive', 'archive', 'Archive'),
    navItem('/trash', 'trash', 'Trash'),
    navItem('/duplicates', 'copy', 'Duplicates'),
    h('div.nav-sep'),
    navItem('/backup', 'cloud', 'Backup'),
    navItem('/settings', 'sliders', 'Settings'),
    adminLink,
    app.user.role === 'admin' ? updateIndicator(adminLink, () => navigate('/admin')) : null,
    app.user.role === 'admin' ? importIndicator() : null,
    meter);

  const search = h('input', { type: 'search', placeholder: app.status.smartSearch ? 'Search anything — “dog on the beach”, “snowy mountains”, 2024…' : 'Search your photos', 'aria-label': 'Search' });
  const searchForm = h('form.search', {
    onSubmit: (e) => { e.preventDefault(); const v = search.value.trim(); if (v) navigate(`/search?q=${encodeURIComponent(v)}`); else navigate('/'); },
  }, icon('search'), search,
    h('a.icon-btn.filter-btn', { href: '/search', 'data-link': '', title: 'Filter by tag, person, place, camera, date…', 'aria-label': 'Filters' }, icon('filter')));
  const avatar = h('button.avatar', { title: 'Account' });
  avatar.addEventListener('click', () => popover(avatar, [
    { icon: 'sliders', label: 'Settings', onClick: () => navigate('/settings') },
    app.user.role === 'admin' && { icon: 'shield', label: 'Administration', onClick: () => navigate('/admin') },
    { icon: document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', label: document.documentElement.dataset.theme === 'dark' ? 'Light mode' : 'Dark mode', onClick: () => app.setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark') },
    '-',
    { icon: 'logout', label: 'Sign out', onClick: async () => { await post('/api/auth/logout').catch(() => {}); app.user = null; shell = null; app.applyLook(); navigate('/'); } },
  ], { header: h('div', h('div', { style: { fontWeight: 650 } }, app.user.displayName), h('div.muted.small', `@${app.user.username}`)) }));

  const appEl = h('div.app');
  const topbar = h('header.topbar',
    h('button.icon-btn.menu-btn', { onClick: () => appEl.classList.toggle('nav-open') }, icon('menu')),
    searchForm, h('div.spacer'),
    h('button.btn', { onClick: () => pickFiles(dropTarget || {}) }, icon('upload'), h('span', 'Upload')),
    avatar);
  const selBar = h('div.selection-bar.hidden');
  const banner = h('div.banner.hidden');
  const content = h('div.content');
  const main = h('main.main', topbar, selBar, banner, content);
  appEl.append(sidebar, main);
  appEl.addEventListener('click', (e) => { if (e.target === appEl) appEl.classList.remove('nav-open'); });
  root.append(appEl);

  function setSelection(sel) {
    selBar.classList.toggle('hidden', !sel);
    if (!sel) return clear(selBar);
    selBar.replaceChildren(
      h('button.icon-btn', { title: 'Clear selection (Esc)', onClick: sel.onClear }, icon('x')),
      h('span.count', `${sel.count} selected`),
      h('button.btn.sm.ghost', { onClick: sel.onSelectAll }, 'Select all'),
      h('div.spacer'),
      ...sel.actions.map((a) => h('button.icon-btn', { title: a.label, 'aria-label': a.label, onClick: a.onClick }, icon(a.icon))));
  }

  async function refreshStorage() {
    try {
      const [st, me] = await Promise.all([get('/api/storage'), get('/api/photos/stats')]);
      const dotCls = st.online ? (st.writable ? 'dot' : 'dot warn') : 'dot bad';
      meter.replaceChildren(
        h('div.row', { style: { gap: '8px', color: 'var(--text-2)', fontWeight: 600 } }, h('span', { class: dotCls }), st.online ? (st.writable ? 'NAS connected' : 'NAS read-only') : 'NAS offline'),
        h('div', { style: { marginTop: '6px' } }, `${plural(me.count - (me.trashed || 0), 'photo')} · ${bytes(me.bytes)}`));
      banner.classList.toggle('hidden', st.online && st.writable);
      if (!(st.online && st.writable)) {
        banner.replaceChildren(icon('server'), h('span', st.online
          ? 'Photo storage is read-only — uploads and edits are paused.'
          : `Photo storage (NAS) is offline${st.reason ? `: ${st.reason}` : ''}. Cached photos are still viewable.`));
      }
    } catch {}
  }
  refreshStorage();
  const timer = setInterval(refreshStorage, 60000);
  const off = onUploaded((p, info) => { if (info?.batchDone) refreshStorage(); });

  function updateUser() {
    avatar.textContent = initials(app.user.displayName);
    adminLink.classList.toggle('hidden', app.user.role !== 'admin');
    peopleLink.classList.toggle('hidden', !app.status.faces);
  }
  updateUser();

  return {
    main, content, search, setSelection, updateUser,
    setActive(path) {
      for (const a of sidebar.querySelectorAll('.nav-item')) {
        const p = a.dataset.path;
        a.classList.toggle('active', p === '/' ? path === '/' : path.startsWith(p));
      }
    },
    destroy() { clearInterval(timer); off(); },
  };
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

installDropZone(() => (app.user && shell ? dropTarget || null : null));

// ---------------- Boot ----------------
(async () => {
  try {
    const s = await get('/api/auth/status');
    app.appName = s.appName;
    app.user = s.user;
    library.id = s.libraryId ?? null;
    app.status = { setupRequired: s.setupRequired, smartSearch: s.smartSearch, faces: s.faces };
    app.defaultTheme = s.defaultTheme || 'classic';
    app.applyLook(); // normally already in place from the server-rendered page
  } catch (e) {
    root.append(h('div.empty', h('h2', 'Cannot reach the server'), h('p', e.message)));
    return;
  }
  route();
})();
