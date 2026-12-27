import { h, icon, openModal, toast, toastError, switchEl, copyText, plural, downloadUrl } from '../ui.js';
import { get, post, put } from '../api.js';
import { PhotoGrid } from './grid.js';
import { libraryUrls } from '../api.js';
import { facets } from './filters.js';
import { applyFrame } from '../cover.js';

/** Pick an album (or create one) and add photos to it. */
export async function addToAlbumDialog(ids, { onDone } = {}) {
  let albums = [];
  try { albums = (await get('/api/albums')).albums.filter((a) => a.role !== 'viewer'); } catch (e) { return toastError(e); }
  const input = h('input.input', { placeholder: 'New album title' });
  let busy = false; // one add at a time, however often it's clicked
  const create = async () => {
    const title = input.value.trim();
    if (!title) return input.focus();
    if (busy) return;
    busy = true;
    try {
      const { album } = await post('/api/albums', { title, photoIds: ids.slice(0, 1000) });
      if (ids.length > 1000) await addPhotosToAlbum(album.id, ids.slice(1000));
      m.close();
      toast(`Added to “${album.title}”`);
      onDone?.(album);
    } catch (e) { toastError(e); } finally { busy = false; }
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && create());
  const list = h('div.list', albums.map((a) => h('div.list-item', {
    onClick: async (e) => {
      if (busy) return;
      busy = true;
      e.currentTarget.classList.add('busy');
      try {
        const added = await addPhotosToAlbum(a.id, ids);
        m.close();
        toast(added ? `Added ${plural(added, 'photo')} to “${a.title}”` : `Already in “${a.title}”`);
        onDone?.(a);
      } catch (err) { toastError(err); } finally { busy = false; list.querySelector('.busy')?.classList.remove('busy'); }
    },
  },
  h('div.thumb', a.cover ? applyFrame(h('img', { src: libraryUrls.img(a.cover, 'thumb'), alt: '' }), a.coverFrame) : icon('album')),
  h('div.grow', h('div', { style: { fontWeight: 600 } }, a.title), h('div.muted.small', plural(a.count, 'item'))))));
  const m = openModal({
    title: `Add ${plural(ids.length, 'photo')} to album`,
    body: h('div.stack',
      h('div.row', input, h('button.btn.primary', { onClick: create }, icon('plus'), 'Create')),
      albums.length ? h('div.label', 'Your albums') : null,
      list),
  });
}

/** Export/resize dialog: original, or a rendered copy at a chosen size/format. */
export function exportDialog(photo) {
  const state = { size: 'original', w: Math.min(photo.width, 2048), format: 'jpeg', q: 90, edits: true };
  const sizes = [
    ['original', 'Original file', `${photo.origWidth || photo.width} × ${photo.origHeight || photo.height}${photo.edited ? ' · unedited' : ''}`],
    ['full', 'Full resolution', `${photo.width} × ${photo.height}${photo.edited ? ' · with edits' : ''}`],
    ['2048', 'Large', '2048 px long edge'],
    ['1080', 'Social', '1080 px long edge'],
    ['custom', 'Custom size', 'Choose width'],
  ];
  const opts = h('div.stack');
  const custom = h('div.row', h('input.input', { type: 'number', min: 16, max: 16384, value: state.w, style: { width: '140px' }, onInput: (e) => { state.w = +e.target.value; } }), h('span.muted', 'px wide'));
  const formatSeg = h('div.seg', ['jpeg', 'webp', 'png', 'avif'].map((f) => h('button', { class: f === state.format ? 'on' : '', onClick: (e) => { state.format = f; for (const b of formatSeg.children) b.classList.toggle('on', b === e.currentTarget); } }, f.toUpperCase())));
  const qLabel = h('b', String(state.q));
  const quality = h('div.slider', h('div.sl', h('span', 'Quality'), qLabel),
    h('input', { type: 'range', min: 40, max: 100, value: state.q, onInput: (e) => { state.q = +e.target.value; qLabel.textContent = state.q; } }));
  const renderOpts = h('div.stack', h('div.label', 'Format'), formatSeg, quality);
  const draw = () => {
    opts.replaceChildren(...sizes.map(([k, label, sub]) => h('div.option', { class: state.size === k ? 'on' : '', onClick: () => { state.size = k; draw(); } },
      h('div.ico', icon(k === 'original' ? 'file' : k === 'custom' ? 'sliders' : 'image')), h('div', h('b', label), h('span.muted.small', sub)))));
    custom.classList.toggle('hidden', state.size !== 'custom');
    renderOpts.classList.toggle('hidden', state.size === 'original');
  };
  draw();
  openModal({
    title: 'Download',
    body: h('div.stack', opts, custom, renderOpts),
    actions: [
      { label: 'Cancel' },
      {
        label: 'Download', primary: true,
        onClick: () => {
          if (state.size === 'original') return downloadUrl(libraryUrls.original(photo));
          const w = state.size === 'custom' ? state.w : state.size === 'full' ? 0 : +state.size;
          const qs = new URLSearchParams({ format: state.format, q: state.q });
          if (w) { qs.set('w', w); qs.set('h', w); }
          if (state.size === 'custom') qs.delete('h');
          downloadUrl(`/api/photos/${photo.id}/export?${qs}`);
          toast('Preparing download…');
        },
      },
    ],
  });
}

/** Album sharing: private / link / public, password, expiry, downloads, members. */
export async function shareAlbumDialog(album, { onChange } = {}) {
  let users = [], members = [];
  try {
    [users, members] = await Promise.all([get('/api/auth/users').then((r) => r.users), get(`/api/albums/${album.id}/members`).then((r) => r.members)]);
  } catch (e) { return toastError(e); }
  const state = {
    visibility: album.visibility,
    passwordOn: album.hasPassword,
    password: '',
    expires: album.expiresAt ? new Date(album.expiresAt).toISOString().slice(0, 10) : '',
    allowDownload: album.allowDownload,
  };
  const body = h('div.stack');
  const save = async (extra = {}) => {
    const payload = { visibility: state.visibility, allowDownload: state.allowDownload, expiresAt: state.expires ? Date.parse(`${state.expires}T23:59:59`) : null, ...extra };
    if (!state.passwordOn) payload.password = null;
    else if (state.password) payload.password = state.password;
    const r = await put(`/api/albums/${album.id}/sharing`, payload);
    Object.assign(album, r.album);
    state.password = '';
    onChange?.(album);
    draw();
    return r.album;
  };
  const link = () => (album.visibility === 'public' && album.slug ? `${location.origin}/g/${album.slug}` : album.shareToken ? `${location.origin}/s/${album.shareToken}` : '');

  const VIS = [
    ['private', 'lock', 'Private', 'Only you and people you add below'],
    ['link', 'link', 'Anyone with the link', 'Not listed; viewable by anyone who has the link'],
    ['public', 'globe', 'Public gallery', 'Listed on the home page for everyone, with a readable link'],
  ];
  const META = [
    ['date', 'Date taken', 'When each photo was taken, and the album’s date range'],
    ['caption', 'Captions', 'Descriptions you’ve added to photos'],
    ['filename', 'File names', 'Otherwise photos are shown and downloaded as photo-001.jpg …'],
    ['camera', 'Camera & settings', 'Camera, lens, aperture, shutter speed, ISO'],
    ['location', 'Location', 'GPS coordinates, with a link to a map'],
  ];
  const metaSection = () => {
    const m = album.shareMeta || {};
    return h('div.stack',
      h('div.label', 'Details shown to viewers'),
      ...META.map(([k, label, sub]) => h('div.row', h('div.grow', h('b', label), h('div.muted.small', sub)),
        switchEl(!!m[k], (v) => put(`/api/albums/${album.id}/sharing`, { shareMeta: { [k]: v } })
          .then((r) => { Object.assign(album, r.album); onChange?.(album); if (k === 'location') draw(); }).catch(toastError)))),
      album.allowDownload ? h('div.muted.small', m.location ? 'Visitors’ downloads keep what the camera recorded in the file, including where it was taken.'
        : 'Visitors’ downloads and videos have their location and other camera details removed. Admins who are signed in still download the originals.') : null);
  };
  const draw = () => {
    const opts = VIS.map(([k, ic, label, sub]) => h('div.option', {
      class: state.visibility === k ? 'on' : '',
      onClick: async () => { if (state.visibility === k) return; state.visibility = k; try { await save(); } catch (e) { toastError(e); } },
    }, h('div.ico', icon(ic)), h('div', h('b', label), h('span.muted.small', sub))));

    const shared = state.visibility !== 'private' && album.shareToken;
    const linkSection = shared ? h('div.stack',
      h('div.link-box', h('input', { value: link(), readOnly: true, onFocus: (e) => e.target.select() }),
        h('button.btn.sm.primary', { onClick: () => copyText(link()) }, icon('link'), 'Copy')),
      h('div.row', h('div.grow', h('b', 'Password protect'), h('div.muted.small', album.hasPassword ? 'A password is set' : 'Viewers must enter a password')),
        switchEl(state.passwordOn, (v) => { state.passwordOn = v; if (!v && album.hasPassword) save().catch(toastError); draw(); })),
      state.passwordOn ? h('div.row',
        h('input.input', { type: 'password', placeholder: album.hasPassword ? 'Enter a new password to change it' : 'Share password', value: state.password, onInput: (e) => { state.password = e.target.value; } }),
        h('button.btn', { onClick: () => save().then(() => toast('Password saved')).catch(toastError) }, 'Set')) : null,
      h('div.row', h('div.grow', h('b', 'Allow downloads'), h('div.muted.small', 'Let viewers download full-size photos and videos')),
        switchEl(state.allowDownload, (v) => { state.allowDownload = v; save().catch(toastError); })),
      h('div.row', h('div.grow', h('b', 'Link expires'), h('div.muted.small', 'Leave empty to never expire')),
        h('input.input', { type: 'date', value: state.expires, style: { width: '170px' }, onChange: (e) => { state.expires = e.target.value; save().catch(toastError); } })),
      metaSection(),
      h('button.btn.sm.ghost', { style: { alignSelf: 'flex-start' }, onClick: () => save({ regenerate: true }).then(() => toast('New link created — the old link no longer works')).catch(toastError) }, icon('refresh'), 'Reset link'),
    ) : null;

    const others = users.filter((u) => !members.some((m) => m.userId === u.id) && u.displayName !== album.ownerName);
    const memberSection = h('div.stack',
      h('div.label', 'Shared with people on this server'),
      members.length ? h('div.list', members.map((m) => h('div.list-item', { style: { cursor: 'default' } },
        h('div.avatar', { style: { width: '32px', height: '32px', fontSize: '12px' } }, m.displayName.slice(0, 1).toUpperCase()),
        h('div.grow', h('div', m.displayName), h('div.muted.small', `@${m.username}`)),
        h('select.input', { style: { width: '140px', height: '34px' }, onChange: (e) => { m.role = e.target.value; saveMembers(); } },
          h('option', { value: 'viewer', selected: m.role === 'viewer' }, 'Can view'),
          h('option', { value: 'contributor', selected: m.role === 'contributor' }, 'Can add')),
        h('button.icon-btn', { title: 'Remove', onClick: () => { members = members.filter((x) => x !== m); saveMembers(); } }, icon('x'))))) : h('div.muted.small', 'Not shared with anyone yet.'),
      others.length ? h('select.input', { onChange: (e) => {
        const u = users.find((x) => x.id === +e.target.value);
        if (u) { members.push({ userId: u.id, username: u.username, displayName: u.displayName, role: 'viewer' }); saveMembers(); }
      } }, h('option', { value: '' }, '+ Add a person…'), others.map((u) => h('option', { value: u.id }, `${u.displayName} (@${u.username})`))) : null);

    body.replaceChildren(...[h('div.stack', opts), linkSection, h('hr', { style: { border: 0, borderTop: '1px solid var(--border)', width: '100%' } }), memberSection].filter(Boolean));
  };
  const saveMembers = async () => {
    try { await put(`/api/albums/${album.id}/members`, { members }); draw(); } catch (e) { toastError(e); }
  };
  draw();
  openModal({ title: `Share “${album.title}”`, body, size: 'wide', actions: [{ label: 'Done', primary: true }] });
}

/** May this person change who the album is shown as belonging to? (The server decides; this hides the option.) */
export const canChangeOwner = (album, user) => album.role === 'owner' && (user.role === 'admin' || (album.ownerId != null && album.ownerId === user.id));

/**
 * Change who albums are shown as belonging to, and optionally who their photos are recorded
 * as added by. skipped: how many selected albums this person can't change. Updates the given
 * album objects in place; onChange() runs after the change and after an undo.
 */
export async function changeOwnerDialog(albums, user, { skipped = 0, onChange } = {}) {
  let users;
  try { ({ users } = await get('/api/auth/users')); } catch (e) { return toastError(e); }
  const one = albums.length === 1;
  const current = albums.every((a) => a.ownerId === albums[0].ownerId) ? albums[0].ownerId : null;
  const who = h('select.input', { 'aria-label': 'New owner' },
    h('option', { value: '' }, 'Choose a person…'),
    users.map((u) => h('option', { value: u.id }, `${u.displayName} (@${u.username})${u.id === current ? ' · owner now' : ''}`)));
  const photos = switchEl(false);
  const photosBox = photos.querySelector('input');
  photosBox.setAttribute('aria-label', 'Also change who added the photos');
  const progress = h('p.muted.small.hidden', { role: 'status' });
  let running = false, stopped = false;

  const change = async () => {
    const to = users.find((u) => u.id === +who.value);
    if (!to) { who.focus(); toast('Choose the new owner'); return false; }
    const withPhotos = photosBox.checked;
    const list = albums.filter((a) => withPhotos || a.ownerId !== to.id);
    if (!list.length) { toast(`${one ? 'It already belongs' : 'They all already belong'} to ${to.displayName}`); return false; }
    const undos = [];
    let failed = 0, photoCount = 0, error = null;
    running = true;
    for (const [i, a] of list.entries()) {
      if (stopped) break;
      if (!one) { progress.textContent = `Changing ${i + 1} of ${list.length}…`; progress.classList.remove('hidden'); }
      try {
        const r = await put(`/api/albums/${a.id}/owner`, { userId: to.id, photos: withPhotos });
        Object.assign(a, r.album);
        photoCount += r.photosChanged;
        undos.push({ a, token: r.undo });
      } catch (e) { failed++; error = e; }
    }
    running = false;
    progress.classList.add('hidden');
    if (!undos.length) { if (error) throw error; return; }
    onChange?.();
    const left = list.length - undos.length - failed;
    const msg = [`${undos.length === 1 ? '1 album now belongs' : `${undos.length.toLocaleString()} albums now belong`} to ${to.displayName}`,
      withPhotos && `${plural(photoCount, 'photo')} updated`,
      failed && `${failed} couldn’t be changed`, left && `stopped with ${left} to go`].filter(Boolean).join(' · ');
    toast(msg, { duration: 10000, action: { label: 'Undo', onClick: async () => {
      let bad = 0;
      // Newest first, so a photo in several of the albums ends up as it started.
      for (const { a, token } of undos.reverse()) {
        try { Object.assign(a, (await post('/api/albums/owner/undo', { token })).album); } catch { bad++; }
      }
      onChange?.();
      toast(bad ? `${plural(bad, 'album')} couldn’t be changed back` : 'Owner changed back', bad ? { type: 'error' } : undefined);
    } } });
  };

  openModal({
    title: one ? 'Change owner' : `Change owner of ${plural(albums.length, 'album')}`,
    body: h('div.stack',
      h('div.field', h('label', 'New owner'), who,
        h('p.muted.small', `Their name is shown on ${one ? 'the album' : 'the albums'}, including shared and public pages. Everyone here can still see and edit ${one ? 'it' : 'them'} as before.`)),
      h('div.row', h('div.grow', h('b', 'Also change who added the photos'),
        h('div.muted.small', `${user.role === 'admin' ? `Every photo in ${one ? 'this album' : 'these albums'}, whoever added it,` : `The photos you added to WebPhoto in ${one ? 'this album' : 'these albums'}`} will say “Added by” the new owner, and count towards their photos and storage in Admin. This also shows in any other album the photos are in. Photos in locked folders aren’t touched.`)), photos),
      skipped ? h('p.muted.small', `${plural(skipped, 'selected album')} ${skipped === 1 ? 'isn’t' : 'aren’t'} yours, so ${skipped === 1 ? 'it' : 'they'} won’t change.`) : null,
      progress),
    actions: [{ label: 'Cancel' }, { label: 'Change owner', primary: true, onClick: change }],
    onClose: () => { if (running) stopped = true; },
  });
}

/**
 * Add photos to an album, a batch at a time, so a big selection is never cut short or
 * sent as one huge request. onProgress(done, total) before each batch. Returns how many
 * were new to the album.
 */
export async function addPhotosToAlbum(albumId, ids, onProgress) {
  const BATCH = 1000;
  let added = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    onProgress?.(i, ids.length);
    added += (await post(`/api/albums/${albumId}/photos`, { ids: ids.slice(i, i + BATCH) })).added || 0;
  }
  return added;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Choose photos from the library (used to add photos to an album), with search, filters,
 * a jump to any month and newest/oldest order. The selection is kept while the filters
 * change. albumId: offer to hide photos already in that album. onConfirm(ids, progress):
 * does the work with the dialog still open (busy button, errors keep the selection);
 * without it the promise resolves to the chosen ids. jump: { year, month, label, apply } a
 * one-click jump to the album's own dates (apply: start there).
 */
export async function photoPicker({ title = 'Select photos', confirmLabel = 'Add', albumId = null, jump = null, onConfirm = null } = {}) {
  return new Promise((resolve) => {
    const st = { q: '', sort: 'newest', year: jump?.apply ? jump.year : '', month: jump?.apply ? jump.month : '', type: '', fav: false, person: '', place: '', hideIn: !!albumId };
    let cursor = null, done = false, loading = false, gen = 0, busy = false;
    const countEl = h('span.picker-count.muted', 'None selected');
    const clearSel = h('button.btn.sm.ghost.hidden', { onClick: () => grid.clearSelection() }, 'Clear');
    const showCount = () => {
      const n = grid.selected.size;
      countEl.textContent = n ? `${n.toLocaleString()} selected` : 'None selected';
      clearSel.classList.toggle('hidden', !n);
      if (addBtn && !busy) { addBtn.disabled = !n; addBtn.textContent = n ? `${confirmLabel} ${n.toLocaleString()}` : confirmLabel; }
    };
    const grid = new PhotoGrid({ urls: libraryUrls, grouped: true, onSelect: showCount });
    grid.alwaysSelect = true; // a click selects; there's no viewer here

    // ---- Filters ----
    const search = h('input.input', { type: 'search', placeholder: 'Search places, people, tags, file names, years…', 'aria-label': 'Search photos' });
    let typing = null;
    search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => set({ q: search.value.trim() }), 350); });
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(typing); set({ q: search.value.trim() }); } });
    const sortSel = h('select.input', { 'aria-label': 'Sort order', onChange: () => set({ sort: sortSel.value }) },
      h('option', { value: 'newest' }, 'Newest first'), h('option', { value: 'oldest' }, 'Oldest first'));
    const yearSel = h('select.input', { 'aria-label': 'Jump to year', onChange: () => set({ year: yearSel.value, month: yearSel.value ? st.month : '' }) }, h('option', { value: '' }, 'Any year'));
    const monthSel = h('select.input', { 'aria-label': 'Jump to month', onChange: () => set({ month: monthSel.value }) },
      h('option', { value: '' }, 'Any month'), MONTHS.map((m, i) => h('option', { value: pad2(i + 1) }, m)));
    const typeSel = h('select.input', { 'aria-label': 'Type', onChange: () => set({ type: typeSel.value }) },
      h('option', { value: '' }, 'Photos & videos'), h('option', { value: 'photo' }, 'Photos'), h('option', { value: 'video' }, 'Videos'));
    const personSel = h('select.input.hidden', { 'aria-label': 'Person', onChange: () => set({ person: personSel.value }) }, h('option', { value: '' }, 'Anyone'));
    const placeSel = h('select.input.hidden', { 'aria-label': 'Place', onChange: () => set({ place: placeSel.value }) }, h('option', { value: '' }, 'Anywhere'));
    const atJump = () => !!jump && st.year === jump.year && st.month === jump.month;
    const jumpChip = jump ? h('button.chip', { type: 'button', title: 'Go to the album’s dates', onClick: () => set(atJump() ? { year: '', month: '' } : { year: jump.year, month: jump.month }) }, icon('calendar'), ` ${jump.label}`) : null;
    const favChip = h('button.chip', { type: 'button', 'aria-pressed': 'false', onClick: () => set({ fav: !st.fav }) }, icon('heart'), ' Favorites');
    const hideChip = albumId ? h('button.chip', { type: 'button', title: 'Leave out photos that are already in this album', onClick: () => set({ hideIn: !st.hideIn }) }, 'Hide ones already in album') : null;
    const reset = h('button.btn.sm.ghost.hidden', { type: 'button', onClick: () => { search.value = ''; set({ q: '', year: '', month: '', type: '', fav: false, person: '', place: '' }); } }, icon('x'), 'Clear filters');
    const bar = h('div.picker-bar',
      h('div.picker-row', h('label.picker-search', icon('search'), search), h('label.sb-field', icon('sort'), sortSel)),
      h('div.picker-row.picker-filters', jumpChip, h('label.sb-field', icon('calendar'), yearSel), monthSel, typeSel, personSel, placeSel, favChip, hideChip, reset));
    facets().then((f) => {
      yearSel.append(...f.years.filter((y) => y.name).map((y) => h('option', { value: y.name }, y.name)));
      yearSel.value = st.year;
      if (f.people.length) { personSel.append(...f.people.map((p) => h('option', { value: p.id }, p.name))); personSel.classList.remove('hidden'); }
      const places = [...f.countries.map((c) => [`country:${c.name}`, c.name]), ...f.cities.map((c) => [`city:${c.name}`, `${c.name}, ${c.country}`])];
      if (places.length) { placeSel.append(...places.map(([v, t]) => h('option', { value: v }, t))); placeSel.classList.remove('hidden'); }
    }).catch(() => {});

    function set(changes) {
      const next = { ...st, ...changes };
      if (Object.keys(changes).every((k) => next[k] === st[k])) return;
      Object.assign(st, next);
      paint();
      reload();
    }
    function paint() {
      yearSel.value = st.year; monthSel.value = st.month; sortSel.value = st.sort; typeSel.value = st.type;
      personSel.value = st.person; placeSel.value = st.place;
      monthSel.disabled = !st.year;
      jumpChip?.classList.toggle('on', atJump()); jumpChip?.setAttribute('aria-pressed', String(atJump()));
      favChip.classList.toggle('on', st.fav); favChip.setAttribute('aria-pressed', String(st.fav));
      hideChip?.classList.toggle('on', st.hideIn); hideChip?.setAttribute('aria-pressed', String(st.hideIn));
      for (const [el, v] of [[yearSel, st.year], [typeSel, st.type], [personSel, st.person], [placeSel, st.place]]) el.classList.toggle('on', !!v);
      reset.classList.toggle('hidden', !(st.q || st.year || st.type || st.fav || st.person || st.place));
    }

    // ---- Results ----
    const sentinel = h('div.sentinel');
    const more = h('div.loading-more', h('div.spinner'));
    const empty = h('div.empty.hidden', h('div.art', icon('search')), h('h2', 'No photos match'), h('p', 'Try other words or fewer filters.'));
    const endNote = h('div.picker-end.muted.small.hidden');
    const body = h('div.picker', bar, empty, grid.el, more, endNote, sentinel);

    function query() {
      const qs = new URLSearchParams({ limit: 200, sort: st.sort });
      if (st.q) qs.set('q', st.q);
      if (st.year) {
        // Jump: newest first starts at the end of that month (or year) and goes back; oldest first starts at its beginning.
        const y = +st.year, m = st.month ? +st.month : 0;
        if (st.sort === 'oldest') qs.set('from', `${y}-${pad2(m || 1)}-01`);
        else {
          const last = m ? new Date(Date.UTC(y, m, 0)).getUTCDate() : 31;
          qs.set('to', `${y}-${pad2(m || 12)}-${pad2(last)}`);
        }
      }
      if (st.type) qs.set('type', st.type);
      if (st.fav) qs.set('fav', '1');
      if (st.person) qs.set('person', st.person);
      if (st.place) { const [k, ...v] = st.place.split(':'); qs.set(k, v.join(':')); }
      if (albumId && st.hideIn) qs.set('notInAlbum', albumId);
      if (cursor) qs.set('cursor', cursor);
      return qs;
    }
    const root = () => m.modal.querySelector('.modal-body');
    async function load() {
      if (loading || done) return;
      loading = true;
      const mine = gen;
      more.classList.remove('hidden');
      try {
        const r = await get(`/api/photos?${query()}`);
        if (mine !== gen) return; // the filters changed while this page loaded
        grid.append(r.photos);
        cursor = r.nextCursor;
        done = !cursor;
        empty.classList.toggle('hidden', grid.photos.length > 0);
        endNote.textContent = grid.photos.length ? `${grid.photos.length.toLocaleString()} ${grid.photos.length === 1 ? 'photo' : 'photos'}${st.year && st.sort !== 'oldest' ? ' from then and earlier' : st.year ? ' from then on' : ''}` : '';
        endNote.classList.toggle('hidden', !done || !grid.photos.length);
      } catch (e) {
        if (mine === gen) { toastError(e); done = true; }
      } finally {
        if (mine === gen) {
          loading = false;
          more.classList.toggle('hidden', done);
          // The observer only fires when the sentinel comes into view; if a page didn't push it
          // out of view, keep going (otherwise loading stalls until you scroll back and forth).
          nearEnd();
        }
      }
    }
    function nearEnd() {
      const box = root();
      if (!done && !loading && box && sentinel.getBoundingClientRect().top < box.getBoundingClientRect().bottom + 1200) load();
    }
    function reload() {
      gen++; cursor = null; done = false; loading = false;
      grid.photos = []; grid.tiles.clear(); grid.anchor = null;
      empty.classList.add('hidden'); endNote.classList.add('hidden');
      grid.render();
      const box = root(); if (box) box.scrollTop = 0;
      load();
    }

    // ---- Dialog ----
    let result = null;
    const confirm = async () => {
      const ids = [...grid.selected];
      if (!ids.length) return false;
      if (!onConfirm) { result = ids; return; }
      busy = true;
      addBtn.textContent = 'Adding…';
      m.modal.classList.add('busy');
      try {
        await onConfirm(ids, (n, total) => { if (total > 1000) addBtn.textContent = `Adding ${n.toLocaleString()} of ${total.toLocaleString()}…`; });
        result = ids;
      } catch (e) {
        throw new Error(`Couldn’t add the photos: ${e.message}. They’re still selected, so you can try again.`);
      } finally { busy = false; m.modal.classList.remove('busy'); showCount(); }
    };
    const m = openModal({
      title, body, size: 'xwide picker-modal',
      closeOnBackdrop: false, // a stray click outside shouldn't throw away a selection
      actions: [{ label: 'Cancel' }, { label: confirmLabel, primary: true, onClick: confirm }],
      onClose: () => { gen++; clearTimeout(typing); cancelAnimationFrame(scrollRaf); io.disconnect(); grid.destroy(); resolve(result); },
    });
    const foot = m.modal.querySelector('.modal-foot');
    const addBtn = foot.querySelector('.btn.primary');
    foot.prepend(countEl, clearSel, h('div.spacer'));
    showCount();
    paint();
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && load(), { root: root(), rootMargin: '1200px' });
    io.observe(sentinel);
    // The observer can miss a fast fling to the bottom (it never saw the sentinel leave), so check on scroll too.
    let scrollRaf = 0;
    root().addEventListener('scroll', () => { if (!scrollRaf) scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; nearEnd(); }); }, { passive: true });
    requestAnimationFrame(() => { grid.render(); load(); });
  });
}

/** Keep a <datalist id="wp-tag-list"> of your tags for autocomplete in tag inputs. */
let tagListAt = 0;
export async function tagSuggestions(force = false) {
  let list = document.getElementById('wp-tag-list');
  if (!list) { list = h('datalist', { id: 'wp-tag-list' }); document.body.append(list); }
  if (!force && Date.now() - tagListAt < 30000) return;
  tagListAt = Date.now();
  try {
    const { tags } = await get('/api/tags');
    list.replaceChildren(...tags.map((t) => h('option', { value: t.name })));
  } catch {}
}

/** Add tags to (or remove tags from) several photos at once. */
export async function tagDialog(ids, { onDone } = {}) {
  let tags = [];
  try { tags = (await get('/api/tags')).tags; } catch (e) { return toastError(e); }
  tagSuggestions(true);
  const input = h('input.input', { placeholder: 'Tag names, separated by commas', list: 'wp-tag-list', maxlength: 200 });
  const run = async (body, msg) => {
    try {
      await post('/api/tags/apply', { ids, ...body });
      m.close(); tagListAt = 0; toast(msg); onDone?.();
    } catch (e) { toastError(e); }
  };
  const add = () => {
    const names = input.value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!names.length) return input.focus();
    run({ add: names }, `Tagged ${plural(ids.length, 'photo')} ${names.map((n) => `#${n}`).join(' ')}`);
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && add());
  const existing = tags.length ? h('div.chips', tags.slice(0, 60).map((t) => h('span.chip.tag-chip',
    h('a', { href: '#', onClick: (e) => { e.preventDefault(); input.value = input.value.trim() ? `${input.value.replace(/,\s*$/, '')}, ${t.name}` : t.name; input.focus(); } }, `#${t.name}`),
    h('button', { title: `Remove #${t.name} from the selected photos`, onClick: () => run({ remove: [t.id] }, `Removed #${t.name} from ${plural(ids.length, 'photo')}`) }, '×')))) : null;
  const m = openModal({
    title: `Tag ${plural(ids.length, 'photo')}`,
    body: h('div.stack',
      h('div.row', input, h('button.btn.primary', { onClick: add }, icon('tag'), 'Add')),
      existing ? h('div.label', 'Your tags — click to add, × to remove from these photos') : null,
      existing),
  });
  setTimeout(() => input.focus(), 50);
}
