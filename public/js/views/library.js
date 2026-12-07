import { h, icon, toast, toastError, confirmDialog, plural, postDownload } from '../ui.js';
import { get, post, libraryUrls } from '../api.js';
import { PhotoGrid } from '../components/grid.js';
import { openViewer } from '../components/viewer.js';
import { addToAlbumDialog, tagDialog } from '../components/dialogs.js';
import { pickFiles, onUploaded } from '../components/upload.js';
import { memoriesStrip } from '../components/memories.js';
import { sortBar, readSort, PHOTO_SORTS } from '../components/sortbar.js';

const VIEWS = {
  library: { empty: ['image', 'Your library is empty', 'Upload photos to get started — or drag them anywhere onto this page.'] },
  favorites: { title: 'Favorites', empty: ['heart', 'No favorites yet', 'Tap the heart on any photo to add it here.'] },
  archive: { title: 'Archive', sub: 'Archived photos are hidden from Photos but stay in albums and search.', empty: ['archive', 'Nothing archived', 'Archive photos to tidy up your library without deleting them.'] },
  trash: { title: 'Trash', empty: ['trash', 'Trash is empty', 'Deleted photos stay here for a while before being removed for good.'] },
  search: { empty: ['search', 'No results', 'Try a file name, camera, album name, person, description or a year like 2024.'] },
  videos: { title: 'Videos', empty: ['video', 'No videos yet', 'Upload videos from your phone or camera — they play right here.'] },
  folder: { empty: ['folder', 'No photos directly in this folder', 'Open a subfolder above.'] },
};

/**
 * opts.filters: extra /api/photos query params (search filters, folder);
 * opts.header: element shown instead of the usual page heading;
 * opts.quietEmpty: don't show the empty-state message.
 */
export function libraryView(ctx, view, q = '', opts = {}) {
  const cfg = VIEWS[view];
  let cursor = null, loading = false, done = false, gen = 0;
  // Sort order and dates. A text search is ranked by best match unless another order is picked;
  // the search filter bar has its own dates.
  const sorts = q ? [['relevance', 'Best match'], ...PHOTO_SORTS] : PHOTO_SORTS;
  const defaultSort = q ? 'relevance' : 'newest';
  let order = readSort(sorts, defaultSort);
  const ownDates = view !== 'search';
  if (!ownDates) order = { ...order, from: '', to: '' };

  const grid = new PhotoGrid({
    urls: libraryUrls,
    grouped: order.sort !== 'added',
    showFavorites: view !== 'favorites',
    onOpen: (i) => openViewer({
      photos: grid.photos, index: i, urls: libraryUrls, mode: 'library', userId: ctx.user.id,
      onUpdate: (p) => {
        if ((view === 'favorites' && !p.favorite) || (view === 'archive' && !p.archived) || (view === 'library' && p.archived)) {
          grid.photos = grid.photos.filter((x) => x.id !== p.id);
        }
        grid.tiles.delete(p.id); grid.render();
      },
      onRemove: () => grid.render(),
      onRestore: () => reload(),
    }),
    onSelect: (ids) => showSelection(ids),
  });

  const filtered = opts.filters && Object.keys(opts.filters).length;
  const title = view === 'search' ? (q ? `Results for “${q}”` : filtered ? 'Filtered photos' : 'Search') : cfg.title;
  const sub = view === 'trash' ? `Photos in trash are deleted forever after ${ctx.status?.trashDays || 30} days.` : cfg.sub;
  const subEl = h('p', sub || '');
  if (!sub) subEl.classList.add('hidden');
  const head = opts.header ? h('div', opts.header, subEl) : title || view === 'trash' ? h('div.page-head',
    h('div.grow', h('h1', title), subEl),
    view === 'trash' ? h('button.btn', { onClick: emptyTrash }, icon('trash'), 'Empty trash') : null) : null;
  const emptyEl = h('div.empty.hidden', h('div.art', icon(cfg.empty[0])), h('h2', cfg.empty[1]), h('p', cfg.empty[2]),
    view === 'library' ? h('button.btn.primary', { onClick: () => pickFiles() }, icon('upload'), 'Upload photos') : null);
  const datedEmpty = h('div.empty.hidden', h('div.art', icon('calendar')), h('h2', 'Nothing from these dates'), h('p', 'Try a wider date range.'));
  const more = h('div.loading-more', h('div.spinner'));
  const sentinel = h('div.sentinel');
  const memEl = view === 'library' ? memoriesStrip(ctx) : null;
  const sorter = sortBar({ state: order, sorts, defaultSort, dates: ownDates, onChange: (st) => { order = st; reload(); } });
  ctx.content.append(...[head || h('div', { style: { height: '8px' } }), memEl, opts.below, sorter, emptyEl, datedEmpty, grid.el, more, sentinel].filter(Boolean));

  async function load() {
    if (loading || done) return;
    loading = true;
    const mine = gen;
    more.classList.remove('hidden');
    try {
      const qs = new URLSearchParams({ view: view === 'folder' ? 'library' : view, limit: 200 });
      if (q) qs.set('q', q);
      for (const [k, v] of Object.entries(opts.filters || {})) qs.set(k, v);
      if (order.sort !== 'relevance' && (q || order.sort !== 'newest')) qs.set('sort', order.sort);
      if (order.from) qs.set('from', order.from);
      if (order.to) qs.set('to', order.to);
      if (cursor) qs.set('cursor', cursor);
      const r = await get(`/api/photos?${qs}`);
      if (mine !== gen) return; // the order changed while this page loaded
      grid.grouped = order.sort !== 'added';
      if (r.smart) {
        // Ranked by relevance, so show as one grid instead of grouping by day.
        grid.grouped = false;
        const similar = r.photos.length - r.exactCount;
        subEl.replaceChildren(icon('sparkles'), ' Smart search · ',
          [r.exactCount && `${plural(r.exactCount, 'exact match')} first`, similar && `${plural(similar, 'visually similar photo')}${r.exactCount ? '' : ', best matches first'}`].filter(Boolean).join(', then '));
        subEl.classList.remove('hidden');
        subEl.classList.add('smart-sub');
      }
      grid.append(r.photos);
      cursor = r.nextCursor;
      done = !cursor;
      const dated = !!(order.from || order.to);
      emptyEl.classList.toggle('hidden', grid.photos.length > 0 || !!opts.quietEmpty || dated);
      datedEmpty.classList.toggle('hidden', grid.photos.length > 0 || !dated);
    } catch (e) { if (mine === gen) { toastError(e); done = true; } } finally {
      loading = false;
      more.classList.toggle('hidden', done);
      if (!done && sentinel.getBoundingClientRect().top < ctx.main.clientHeight + 1200) load();
    }
  }
  function reload() {
    gen++; cursor = null; done = false; grid.photos = []; grid.tiles.clear(); grid.clearSelection();
    emptyEl.classList.add('hidden'); datedEmpty.classList.add('hidden');
    subEl.classList.remove('smart-sub');
    if (!sub) subEl.classList.add('hidden'); else subEl.textContent = sub;
    grid.render(); load();
  }

  const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && load(), { root: ctx.main, rootMargin: '1200px' });
  io.observe(sentinel);

  async function batch(action, ids, msg) {
    try {
      const r = await post('/api/photos/batch', { action, ids });
      grid.clearSelection();
      return r;
    } catch (e) { toastError(e); return null; } finally { if (msg) toast(msg); }
  }

  function showSelection(ids) {
    if (!ids.length) return ctx.setSelection(null);
    const removeLocal = (list) => grid.remove(list);
    const A = {
      album: { icon: 'image_plus', label: 'Add to album', onClick: () => addToAlbumDialog(ids, { onDone: () => grid.clearSelection() }) },
      tag: { icon: 'tag', label: 'Tag', onClick: () => tagDialog([...ids], { onDone: () => grid.clearSelection() }) },
      fav: { icon: 'heart', label: 'Favorite', onClick: async () => {
        const allFav = ids.every((id) => grid.photos.find((p) => p.id === id)?.favorite);
        await batch(allFav ? 'unfavorite' : 'favorite', ids);
        for (const p of grid.photos) if (ids.includes(p.id)) { p.favorite = !allFav; grid.tiles.delete(p.id); }
        if (view === 'favorites' && allFav) removeLocal(ids); else grid.render();
      } },
      download: { icon: 'download', label: 'Download', onClick: () => { postDownload('/api/photos/zip', { ids: ids.join(',') }); toast('Preparing zip…'); } },
      lock: { icon: 'lock', label: 'Move to locked folder', onClick: async () => {
        const list = [...ids];
        try {
          const r = await post('/api/photos/batch', { action: 'lock', ids: list });
          grid.clearSelection(); removeLocal(list);
          toast(`Moved ${plural(r.count, 'item')} to the locked folder`);
        } catch (e) {
          if (e.data?.needPin) toast('Set up your locked folder first', { action: { label: 'Set up', onClick: () => ctx.navigate('/locked') } });
          else toastError(e);
        }
      } },
      archive: { icon: 'archive', label: 'Archive', onClick: async () => {
        const list = [...ids]; await batch('archive', list);
        removeLocal(list);
        toast(`Archived ${plural(list.length, 'photo')}`, { action: { label: 'Undo', onClick: () => post('/api/photos/batch', { action: 'unarchive', ids: list }).then(reload) } });
      } },
      unarchive: { icon: 'archive', label: 'Unarchive', onClick: async () => { const list = [...ids]; await batch('unarchive', list, `Restored ${plural(list.length, 'photo')} to Photos`); removeLocal(list); } },
      trash: { icon: 'trash', label: 'Move to trash', onClick: async () => {
        const list = [...ids]; await batch('trash', list);
        removeLocal(list);
        toast(`Moved ${plural(list.length, 'photo')} to trash`, { action: { label: 'Undo', onClick: () => post('/api/photos/batch', { action: 'restore', ids: list }).then(reload) } });
      } },
      restore: { icon: 'restore', label: 'Restore', onClick: async () => { const list = [...ids]; await batch('restore', list, `Restored ${plural(list.length, 'photo')}`); removeLocal(list); } },
      purge: { icon: 'x', label: 'Delete forever', onClick: async () => {
        const list = [...ids];
        if (!(await confirmDialog({ title: `Delete ${plural(list.length, 'photo')} forever?`, message: 'Uploaded originals will be removed from the NAS. This cannot be undone.', confirmLabel: 'Delete forever', danger: true }))) return;
        await batch('delete', list, `Deleted ${plural(list.length, 'photo')}`); removeLocal(list);
      } },
    };
    const set = view === 'trash' ? [A.restore, A.purge]
      : view === 'archive' ? [A.album, A.tag, A.download, A.unarchive, A.trash]
      : [A.album, A.tag, A.fav, A.download, A.archive, A.lock, A.trash];
    ctx.setSelection({ count: ids.length, actions: set, onClear: () => grid.clearSelection(), onSelectAll: () => grid.selectAll() });
  }

  async function emptyTrash() {
    if (!grid.photos.length) return toast('Trash is already empty');
    if (!(await confirmDialog({ title: 'Empty trash?', message: 'All photos in trash will be permanently deleted, including their originals on the NAS.', confirmLabel: 'Empty trash', danger: true }))) return;
    try { const r = await post('/api/photos/trash/empty'); toast(`Deleted ${plural(r.count, 'photo')}`); reload(); } catch (e) { toastError(e); }
  }

  // New uploads appear in place without a reload.
  const off = onUploaded((photo, info) => {
    if (!photo || info.duplicate || view !== 'library' || order.sort !== 'newest' || order.from || order.to) return;
    if (grid.photos.some((p) => p.id === photo.id)) return;
    const i = grid.photos.findIndex((p) => p.takenAt < photo.takenAt || (p.takenAt === photo.takenAt && p.id < photo.id));
    if (i === -1 && !done) return; // belongs to a page not loaded yet
    grid.photos.splice(i === -1 ? grid.photos.length : i, 0, photo);
    emptyEl.classList.add('hidden');
    grid.render();
  });

  ctx.onCleanup(() => { io.disconnect(); grid.destroy(); off(); });
  ctx.onKey = (e) => {
    if (e.key === 'Escape' && grid.selected.size) { grid.clearSelection(); return true; }
    if ((e.metaKey || e.ctrlKey) && e.key === 'a') { grid.selectAll(); return true; }
    return false;
  };
  load();
}
