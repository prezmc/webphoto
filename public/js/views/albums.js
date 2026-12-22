import { h, icon, toast, toastError, confirmDialog, plural, dateRange, popover, postDownload, openModal, relTime } from '../ui.js';
import { get, post, put, patch, del, libraryUrls, canEdit } from '../api.js';
import { PhotoGrid } from '../components/grid.js';
import { openViewer } from '../components/viewer.js';
import { shareAlbumDialog, photoPicker, addToAlbumDialog, addPhotosToAlbum, canChangeOwner, changeOwnerDialog } from '../components/dialogs.js';
import { pickFiles, onUploaded } from '../components/upload.js';
import { coverImg, coverEditor } from '../cover.js';
import { sortBar, sortLoaded, sortAlbums, readSort, PHOTO_SORTS, ALBUM_SORTS } from '../components/sortbar.js';

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/**
 * Where the add-photos picker should offer to jump: the month or year in the album's title
 * ("January 2016", "Summer 2019"), used straight away; otherwise the month of its newest photo.
 */
export function albumJump(album) {
  if (album.date) {
    const [year, mm] = album.date.split('-');
    const m = +mm;
    return { year, month: mm, label: `${MONTH_NAMES[m - 1][0].toUpperCase()}${MONTH_NAMES[m - 1].slice(1)} ${year}`, apply: true };
  }
  const t = album.title || '';
  const my = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+((?:19|20)\d{2})\b/i);
  if (my) {
    const m = MONTH_NAMES.findIndex((n) => n.startsWith(my[1].toLowerCase().slice(0, 3))) + 1;
    if (m) return { year: my[2], month: String(m).padStart(2, '0'), label: `${MONTH_NAMES[m - 1][0].toUpperCase()}${MONTH_NAMES[m - 1].slice(1)} ${my[2]}`, apply: true };
  }
  const y = t.match(/\b((?:19|20)\d{2})\b/);
  if (y) return { year: y[1], month: '', label: y[1], apply: true };
  if (album.lastAt) {
    const d = new Date(album.lastAt);
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    return { year: String(d.getUTCFullYear()), month, label: `Album’s dates (${MONTH_NAMES[d.getUTCMonth()].slice(0, 3).replace(/^./, (c) => c.toUpperCase())} ${d.getUTCFullYear()})` };
  }
  return null;
}

/** '1998-03-12' → "Mar 12, 1998" (in the reader's own format). */
const fullDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

const VIS_BADGE = { link: ['link', 'Link'], public: ['globe', 'Public'] };

/** sel (your own albums only): { has(id), toggle(id), active() } — while any are selected, clicks select. showOwner: name the owner. */
function albumCard(a, ctx, sel = null, showOwner = false) {
  const vis = VIS_BADGE[a.visibility];
  const on = !!sel?.has(a.id);
  return h('div.album-card', {
    class: on ? 'selected' : '',
    onClick: (e) => {
      if (sel && (e.target.closest('.check') || sel.active())) return sel.toggle(a.id);
      ctx.navigate(`/albums/${a.id}`);
    },
  },
    h('div.cover',
      sel ? h('button.check', { class: on ? 'on' : '', title: 'Select', 'aria-label': `Select ${a.title}` }, icon('check')) : null,
      a.cover ? coverImg(libraryUrls.img, a.cover, a.coverFrame) : h('div.ph', icon('image')),
      h('div.vis', vis ? h('span.badge', icon(vis[0]), vis[1]) : null, a.role === 'owner' && a.memberCount ? h('span.badge', icon('users'), a.memberCount) : null)),
    h('h3', a.title),
    h('div.meta', [plural(a.count, 'item'), a.role !== 'owner' ? `Shared by ${a.ownerName}` : dateRange(a.firstAt, a.lastAt), a.role === 'owner' && showOwner && a.ownerName].filter(Boolean).join(' · ')));
}

export async function albumsView(ctx) {
  const wrap = h('div');
  ctx.content.append(h('div.page-head',
    h('div.grow', h('h1', 'Albums'), h('p', 'Organise, share and publish collections.')),
    h('button.btn.primary', { onClick: createAlbum }, icon('plus'), 'New album')), wrap);

  async function createAlbum() {
    const title = h('input.input', { placeholder: 'Summer in Lisbon', 'aria-label': 'Title' });
    const date = h('input.input', { type: 'date', 'aria-label': 'Album date', max: '9999-12-31' });
    const create = async () => {
      const t = title.value.trim();
      if (!t) { title.focus(); toast('Give the album a title'); return false; }
      const { album } = await post('/api/albums', { title: t, ...(date.value ? { date: date.value } : {}) });
      ctx.navigate(`/albums/${album.id}`);
    };
    const m = openModal({
      title: 'New album',
      body: h('div.stack',
        h('div.field', h('label', 'Title'), title),
        h('div.field', h('label', 'Date ', h('span.muted', '(optional)')), date,
          h('p.muted.small', 'When the photos were taken. Albums sort by this date instead of their photos’ dates — handy for old or scanned photos.'))),
      actions: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: create }],
    });
    title.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      try { if ((await create()) !== false) m.close(); } catch (err) { toastError(err); }
    });
  }

  try {
    const { albums } = await get('/api/albums');
    if (!albums.length) {
      wrap.append(h('div.empty', h('div.art', icon('album')), h('h2', 'No albums yet'), h('p', 'Group photos into albums to share them with family, friends or the world.'),
        h('button.btn.primary', { onClick: createAlbum }, icon('plus'), 'Create an album')));
      return;
    }
    const list = h('div');
    // Select albums to change who can see them in one go.
    const selected = new Set();
    let order = readSort(ALBUM_SORTS, 'newest');
    const sel = {
      has: (id) => selected.has(id),
      active: () => selected.size > 0,
      toggle: (id) => { selected.has(id) ? selected.delete(id) : selected.add(id); redraw(); },
    };
    const redraw = () => { draw(order); showSelection(); };
    function showSelection() {
      if (!selected.size) return ctx.setSelection(null);
      const picked = albums.filter((a) => selected.has(a.id));
      const mine = picked.filter((a) => canChangeOwner(a, ctx.user));
      ctx.setSelection({
        count: selected.size,
        onClear: () => { selected.clear(); redraw(); },
        onSelectAll: () => { for (const a of sortAlbums(albums, order)) if (a.role === 'owner') selected.add(a.id); redraw(); },
        actions: [
          { icon: 'globe', label: 'Make public', onClick: () => setVisibility('public') },
          { icon: 'link', label: 'Share via link', onClick: () => setVisibility('link') },
          { icon: 'lock', label: 'Make private', onClick: () => setVisibility('private') },
          mine.length && { icon: 'user', label: 'Change owner…', onClick: () => changeOwnerDialog(mine, ctx.user, {
            skipped: picked.length - mine.length, onChange: () => { selected.clear(); redraw(); },
          }) },
        ].filter(Boolean),
      });
    }
    async function setVisibility(visibility, list = albums.filter((a) => selected.has(a.id)), { undo = true } = {}) {
      const change = list.filter((a) => a.visibility !== visibility);
      const words = { public: 'public', link: 'shared via link', private: 'private' }[visibility];
      if (!change.length) return toast(`${list.length === 1 ? 'It’s' : 'They’re all'} already ${words}`);
      const n = plural(change.length, 'album');
      if (undo && visibility === 'public' && !(await confirmDialog({
        title: `Make ${n} public?`,
        message: 'Anyone can view them, without signing in, and they’re listed under Public galleries. Visitors see the photos, dates and captions; locations, camera details and file names stay hidden unless you changed that in an album’s Share settings. An album with a password keeps it.',
        confirmLabel: 'Make public',
      }))) return;
      if (undo && visibility === 'private' && change.some((a) => a.visibility !== 'private') && !(await confirmDialog({
        title: `Make ${n} private?`,
        message: 'Links to them stop working, and public ones leave Public galleries. Sharing them again later gives them new links. People you invited as members keep access.',
        confirmLabel: 'Make private', danger: true,
      }))) return;
      const before = change.map((a) => ({ a, visibility: a.visibility }));
      let done = 0, failed = 0;
      for (const a of change) {
        try { const r = await put(`/api/albums/${a.id}/sharing`, { visibility }); Object.assign(a, r.album); done++; } catch { failed++; }
      }
      selected.clear();
      redraw();
      const msg = `${done === 1 ? '1 album is' : `${done} albums are`} now ${words}${failed ? ` · ${failed} couldn’t be changed` : ''}`;
      toast(msg, undo && done ? { action: { label: 'Undo', onClick: async () => {
        for (const { a, visibility: v } of before) {
          try { const r = await put(`/api/albums/${a.id}/sharing`, { visibility: v }); Object.assign(a, r.album); } catch {}
        }
        redraw();
      } } } : undefined);
    }
    ctx.onKey = (e) => { if (e.key === 'Escape' && selected.size) { selected.clear(); redraw(); return true; } return false; };

    const draw = (st) => {
      const sorted = sortAlbums(albums, st);
      const mine = sorted.filter((a) => a.role === 'owner');
      const shared = sorted.filter((a) => a.role !== 'owner');
      const dated = st.from || st.to;
      // Name the owners once the albums aren't all yours.
      const showOwner = mine.some((a) => a.ownerId !== ctx.user.id);
      list.replaceChildren(...[
        h('div.album-grid',
          dated ? null : h('div.album-card.album-new', { onClick: createAlbum }, h('div.cover', icon('plus')), h('h3', 'New album'), h('div.meta', ' ')),
          mine.map((a) => albumCard(a, ctx, sel, showOwner))),
        dated && !sorted.length ? h('div.empty', h('div.art', icon('calendar')), h('h2', 'No albums from these dates'), h('p', 'Albums show up here when any of their photos fall in the range.')) : null,
        shared.length ? h('div.section-title', 'Shared with you') : null,
        shared.length ? h('div.album-grid', shared.map((a) => albumCard(a, ctx))) : null].filter(Boolean));
      list.classList.toggle('albums-selecting', selected.size > 0);
    };
    wrap.append(albums.length > 1 ? sortBar({ state: order, sorts: ALBUM_SORTS, defaultSort: 'newest', onChange: (st) => { order = st; draw(order); } }) : h('div'), list);
    draw(order);
  } catch (e) { toastError(e); }
}

export async function albumView(ctx, id) {
  let data;
  try { data = await get(`/api/albums/${id}`); } catch (e) {
    ctx.content.append(h('div.empty', h('div.art', icon('album')), h('h2', 'Album not found'), h('p', e.message)));
    return;
  }
  const { album } = data;
  const owner = album.role === 'owner';
  const canAdd = owner || album.role === 'contributor';
  ctx.setDropTarget(canAdd ? { albumId: album.id } : null);

  const grid = new PhotoGrid({
    urls: libraryUrls, grouped: false, selectable: canAdd || true,
    onOpen: (i) => openViewer({
      photos: grid.photos, index: i, urls: libraryUrls, mode: 'album', userId: ctx.user.id, albumId: album.id,
      onUpdate: (p) => { grid.tiles.delete(p.id); grid.render(); },
      onRemove: () => grid.render(),
      extraActions: (p, v) => [
        owner && { icon: 'image', label: 'Use as album cover', onClick: () => useAsCover(p.id) },
        (owner || p.addedBy === ctx.user.id) && { icon: 'x', label: 'Remove from album', onClick: async () => {
          try { await del(`/api/albums/${album.id}/photos`, { ids: [p.id] }); v.remove([p.id]); toast('Removed from album'); } catch (e) { toastError(e); }
        } },
      ],
    }),
    onSelect: (ids) => showSelection(ids),
    onReorder: (ids) => saveOrder(ids),
  });
  // The server sends photos in the album's own order (arranged by hand, or oldest first).
  data.photos.forEach((p, i) => { p.pos = i; });
  grid.photos = data.photos;
  let shownInfo = null;
  // "Custom order": how the album has been arranged. Editors can pick it to start arranging.
  const sorts = canAdd || album.customOrder ? [['custom', 'Custom order'], ...PHOTO_SORTS] : PHOTO_SORTS;
  const dragHint = h('p.muted.small.sort-hint.hidden', icon('sort'), 'Drag photos to rearrange them (on a touch screen, touch and hold first). Or select photos and use Move to start / Move to end.');
  // Turns on Custom order (dragging) in one click; the Sort menu still has every view.
  const arrangeBtn = h('button.btn', {
    title: 'Arrange photos by dragging them',
    onClick: () => sorter.set(arrangeBtn.classList.contains('on') ? { sort: 'oldest' } : { sort: 'custom', from: '', to: '' }),
  }, icon('sort'), 'Custom order');
  const sorter = sortLoaded(grid, {
    sorts, defaultSort: album.customOrder ? 'custom' : 'oldest',
    onApply: (info) => {
      shownInfo = info;
      updateCount();
      // Rearranging works on the whole album, so not while a date range hides some of it.
      grid.reorderable = canAdd && info.sort === 'custom' && !info.filtered && grid.photos.length > 1;
      grid.el.classList.toggle('reorderable', grid.reorderable);
      dragHint.classList.toggle('hidden', !grid.reorderable);
      arrangeBtn.classList.toggle('on', info.sort === 'custom');
      arrangeBtn.setAttribute('aria-pressed', String(info.sort === 'custom'));
    },
  });

  async function saveOrder(ids) {
    ids.forEach((id, i) => { const p = grid.photos.find((x) => x.id === id); if (p) p.pos = i; });
    try {
      await put(`/api/albums/${album.id}/order`, { ids });
      if (!album.customOrder) { album.customOrder = true; toast('Album order saved. Everyone now sees this order.'); }
    } catch (e) { toastError(e); ctx.reload(); }
  }
  function moveSelected(ids, where) {
    const s = new Set(ids);
    const anchor = where === 'start' ? grid.photos.find((p) => !s.has(p.id))?.id ?? null : null;
    grid.moveTo(ids, anchor);
    grid.clearSelection();
  }

  const titleEl = h('h1', { contentEditable: owner ? 'true' : 'false', spellcheck: false }, album.title);
  const descEl = h('p.desc', { contentEditable: owner ? 'true' : 'false', 'data-placeholder': owner ? 'Add a description' : '' }, album.description || '');
  if (owner) {
    const saveField = (el, key) => {
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && key === 'title') { e.preventDefault(); el.blur(); } e.stopPropagation(); });
      el.addEventListener('blur', async () => {
        const v = el.textContent.trim();
        if ((album[key] || '') === v) return;
        if (key === 'title' && !v) { el.textContent = album.title; return; }
        try { await patch(`/api/albums/${album.id}`, { [key]: v }); album[key] = v; toast('Saved'); } catch (e) { toastError(e); }
      });
    };
    saveField(titleEl, 'title');
    saveField(descEl, 'description');
  }
  const visBadge = h('span');
  const drawBadge = () => {
    const v = VIS_BADGE[album.visibility];
    visBadge.replaceChildren(v ? h('span.badge.accent', icon(v[0]), v[1] === 'Public' ? 'Public gallery' : 'Shared via link') : h('span.badge', icon('lock'), 'Private'));
  };
  drawBadge();
  const ownerEl = h('span');
  const drawOwner = () => { ownerEl.textContent = `${owner ? 'By' : 'Shared by'} ${album.ownerName}`; };
  drawOwner();
  const countEl = h('span');
  const updateCount = () => {
    const total = shownInfo?.filtered ? shownInfo.total - (shownInfo.shown - grid.photos.length) : grid.photos.length;
    const n = shownInfo?.filtered ? `${grid.photos.length.toLocaleString()} of ${plural(total, 'item')}` : plural(grid.photos.length, 'item');
    // Owners see the date on its own button (dateBtn) so they can change it.
    const range = owner ? '' : album.date ? fullDate(album.date) : dateRange(album.firstAt, album.lastAt);
    countEl.textContent = `${n}${range ? ` · ${range}` : ''}`;
  };
  const dateBtn = owner ? h('button.btn.sm.ghost.album-date', { onClick: () => editDate() }) : null;
  const drawDate = () => {
    if (!dateBtn) return;
    const photos = dateRange(album.photosFirstAt, album.photosLastAt);
    dateBtn.replaceChildren(icon('calendar'), album.date ? fullDate(album.date) : photos || 'Add a date');
    dateBtn.title = album.date ? `Album date${photos ? ` (photos: ${photos})` : ''}. Click to change it.` : 'Set the album’s date, so it sorts by when its photos were taken';
  };
  drawDate();
  async function editDate() {
    const input = h('input.input', { type: 'date', value: album.date || '', 'aria-label': 'Album date', max: '9999-12-31' });
    const save = async (date) => {
      const r = await patch(`/api/albums/${album.id}`, { date });
      Object.assign(album, { date: r.album.date, firstAt: r.album.firstAt, lastAt: r.album.lastAt });
      drawDate(); updateCount();
      toast(date ? 'Album date saved' : 'Album date cleared');
    };
    const photos = dateRange(album.photosFirstAt, album.photosLastAt);
    const m = openModal({
      title: 'Album date',
      body: h('div.field', h('label', 'Date'), input,
        h('p.muted.small', `Albums sort and show by this date. Leave it empty to go by the photos’ dates${photos ? ` (${photos})` : ''}.`)),
      actions: [
        { label: 'Cancel' },
        album.date && { label: 'Clear', onClick: () => save(null) },
        { label: 'Save', primary: true, onClick: () => save(input.value || null) },
      ].filter(Boolean),
    });
    input.addEventListener('keydown', async (e) => {
      e.stopPropagation();
      if (e.key !== 'Enter') return;
      try { await save(input.value || null); m.close(); } catch (err) { toastError(err); }
    });
  }
  sorter.apply();

  const moreBtn = h('button.icon-btn', { title: 'More' }, icon('more'));
  moreBtn.addEventListener('click', () => popover(moreBtn, [
    { icon: 'download', label: 'Download all', onClick: () => { postDownload(`/api/albums/${album.id}/zip`, {}); toast('Preparing zip…'); } },
    owner && album.cover && { icon: 'crop', label: 'Adjust cover…', onClick: () => adjustCover() },
    owner && album.coverChosen && { icon: 'image', label: 'Use first photo as cover', onClick: async () => {
      try { const r = await patch(`/api/albums/${album.id}`, { coverPhotoId: null }); Object.assign(album, pickCover(r.album)); toast('The cover is now the album’s first photo'); } catch (e) { toastError(e); }
    } },
    canAdd && album.customOrder && { icon: 'sort', label: 'Show oldest first again', onClick: async () => {
      if (!(await confirmDialog({ title: 'Stop using the custom order?', message: 'Everyone will see this album oldest first again. You can arrange it again any time: choose “Custom order” and drag photos.', confirmLabel: 'Oldest first' }))) return;
      try { await del(`/api/albums/${album.id}/order`); toast('Album shows oldest first'); ctx.navigate(`/albums/${album.id}`); } catch (e) { toastError(e); }
    } },
    album.shareToken && album.visibility !== 'private' && { icon: 'eye', label: 'View shared page', onClick: () => window.open(album.slug ? `/g/${album.slug}` : `/s/${album.shareToken}`, '_blank', 'noopener') },
    canChangeOwner(album, ctx.user) && { icon: 'user', label: 'Change owner…', onClick: () => changeOwnerDialog([album], ctx.user, { onChange: drawOwner }) },
    owner && '-',
    owner && { icon: 'trash', label: 'Delete album', danger: true, onClick: async () => {
      if (!(await confirmDialog({ title: 'Delete this album?', message: 'Photos stay in your library — only the album is removed.', confirmLabel: 'Delete album', danger: true }))) return;
      try { await del(`/api/albums/${album.id}`); toast('Album deleted'); ctx.navigate('/albums'); } catch (e) { toastError(e); }
    } },
  ]));

  ctx.content.append(...[
    h('div.album-hero',
      h('div.row', { style: { marginBottom: '10px' } },
        h('button.btn.sm.ghost', { onClick: () => ctx.navigate('/albums') }, icon('back'), 'Albums'),
        h('div.spacer'),
        canAdd ? h('button.btn', { onClick: addPhotos }, icon('image_plus'), 'Add photos') : null,
        canAdd && data.photos.length > 1 ? arrangeBtn : null,
        h('button.btn', { onClick: () => activityDialog() }, icon('comment'), album.commentCount ? `Activity · ${album.commentCount}` : 'Activity'),
        owner ? h('button.btn.primary', { onClick: () => shareAlbumDialog(album, { onChange: drawBadge }) }, icon('share'), 'Share') : null,
        moreBtn),
      titleEl, descEl,
      h('div.meta', countEl, dateBtn, visBadge, ownerEl, viewsBadge(album.views))),
    grid.photos.length ? null : h('div.empty', h('div.art', icon('image_plus')), h('h2', 'This album is empty'),
      h('p', canAdd ? 'Add photos from your library or drop new ones here.' : 'Nothing has been added yet.'),
      canAdd ? h('div.row', h('button.btn.primary', { onClick: addPhotos }, icon('image_plus'), 'Select photos'), h('button.btn', { onClick: () => pickFiles({ albumId: album.id }) }, icon('upload'), 'Upload')) : null),
    data.photos.length > 1 ? sorter.el : null, dragHint, sorter.empty,
    grid.el].filter(Boolean));
  requestAnimationFrame(() => grid.render());

  const pickCover = (a) => ({ cover: a.cover, coverChosen: a.coverChosen, coverFrame: a.coverFrame });
  // Choose a cover, then frame it (Cancel keeps the new cover, shown whole).
  async function useAsCover(photoId) {
    try {
      const r = await patch(`/api/albums/${album.id}`, { coverPhotoId: photoId });
      Object.assign(album, pickCover(r.album));
    } catch (e) { return toastError(e); }
    await adjustCover('Frame the new cover');
  }
  async function adjustCover(title) {
    if (!album.cover) return;
    const saved = await coverEditor(album, libraryUrls.img, { title });
    if (saved) Object.assign(album, pickCover(saved));
  }

  async function activityDialog() {
    const body = h('div.activity', h('div.loading-more', h('div.spinner')));
    const input = h('textarea.input', { rows: 2, placeholder: 'Say something about this album…' });
    input.addEventListener('keydown', (e) => e.stopPropagation());
    const m = openModal({
      title: 'Activity', size: 'wide', body: h('div.stack', body, input),
      actions: [{ label: 'Close' }, { label: 'Post comment', primary: true, onClick: async () => {
        if (!input.value.trim()) return false;
        await post(`/api/albums/${album.id}/comments`, { body: input.value });
        input.value = '';
        await load();
        return false;
      } }],
    });
    async function load() {
      const { comments, likes } = await get(`/api/albums/${album.id}/activity`);
      const items = [
        ...comments.map((c) => ({ t: c.createdAt, el: h('div.act',
          c.photoId ? h('img.act-thumb', { src: libraryUrls.img({ id: c.photoId, version: c.photoVersion }, 'thumb'), alt: '', onClick: () => openPhoto(c.photoId) }) : h('div.act-ico', icon('comment')),
          h('div.grow', h('div', h('b', c.userName), h('span.muted.small', ` · ${relTime(c.createdAt)}`)), h('div.cbody', c.body))) })),
        ...likes.map((l) => ({ t: l.createdAt, el: h('div.act',
          h('img.act-thumb', { src: libraryUrls.img({ id: l.photoId, version: l.photoVersion }, 'thumb'), alt: '', onClick: () => openPhoto(l.photoId) }),
          h('div.grow', h('div', h('b', l.userName), ' liked a photo', h('span.muted.small', ` · ${relTime(l.createdAt)}`)))) })),
      ].sort((a, b) => b.t - a.t);
      body.replaceChildren(...(items.length ? items.map((x) => x.el) : [h('p.muted', 'No activity yet. Comments and likes from everyone in this album appear here.')]));
    }
    function openPhoto(id) {
      const i = grid.photos.findIndex((p) => p.id === id);
      if (i < 0) return;
      m.close();
      grid.onOpen(i);
    }
    load().catch(toastError);
  }

  async function addPhotos() {
    const ids = await photoPicker({
      title: `Add to “${album.title}”`, albumId: album.id, jump: albumJump(album),
      // Runs with the picker still open: a busy button, and on failure the selection stays for another try.
      onConfirm: async (picked, progress) => {
        const added = await addPhotosToAlbum(album.id, picked, progress);
        const already = picked.length - added;
        toast(added ? `Added ${plural(added, 'photo')}${already ? ` (${already.toLocaleString()} already here)` : ''}` : 'Those photos are already in this album');
      },
    });
    if (ids?.length) ctx.reload();
  }

  function showSelection(ids) {
    if (!ids.length) return ctx.setSelection(null);
    const removable = ids.filter((id) => owner || grid.photos.find((p) => p.id === id)?.addedBy === ctx.user.id);
    ctx.setSelection({
      count: ids.length,
      onClear: () => grid.clearSelection(),
      onSelectAll: () => grid.selectAll(),
      actions: [
        { icon: 'image_plus', label: 'Add to another album', onClick: () => addToAlbumDialog(ids.filter((id) => canEdit(grid.photos.find((p) => p.id === id)?.ownerId, ctx.user.id))) },
        { icon: 'download', label: 'Download', onClick: () => { postDownload('/api/photos/zip', { ids: ids.join(',') }); toast('Preparing zip…'); } },
        owner && ids.length === 1 && { icon: 'image', label: 'Use as album cover', onClick: async () => {
          grid.clearSelection();
          await useAsCover(ids[0]);
        } },
        grid.reorderable && { icon: 'left', label: 'Move to start', onClick: () => moveSelected(ids, 'start') },
        grid.reorderable && { icon: 'right', label: 'Move to end', onClick: () => moveSelected(ids, 'end') },
        removable.length && { icon: 'x', label: 'Remove from album', onClick: async () => {
          try { await del(`/api/albums/${album.id}/photos`, { ids: removable }); grid.remove(removable); updateCount(); toast(`Removed ${plural(removable.length, 'photo')}`); } catch (e) { toastError(e); }
        } },
      ].filter(Boolean),
    });
  }

  const off = onUploaded((photo, info) => { if (info?.batchDone) ctx.reload(); });
  ctx.onCleanup(() => { grid.destroy(); off(); });
  ctx.onKey = (e) => { if (e.key === 'Escape' && grid.selected.size) { grid.clearSelection(); return true; } return false; };
}

/** Admins: how often visitors viewed this album, linking to Admin → Analytics. */
function viewsBadge(v) {
  if (!v) return null;
  const a = v.allTime, m = v.last30;
  const total = a.album + a.photo + a.embed;
  const tip = [`Last 30 days: ${m.album} page views, ${m.photo} photos opened, ${m.embed} website showings, ${m.downloads} downloads`,
    `All time: ${a.album} page views, ${a.photo} photos opened, ${a.embed} website showings, ${a.downloads} downloads`].join('\n');
  return h('a.row', { href: '/admin?tab=analytics', 'data-link': '', title: tip, style: { gap: '4px', color: 'inherit' } },
    icon('eye'), `${(m.album + m.photo + m.embed).toLocaleString()} visitor views in 30 days`, h('span.muted', ` · ${total.toLocaleString()} all time`));
}
