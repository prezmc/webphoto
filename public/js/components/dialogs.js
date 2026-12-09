import { h, icon, openModal, toast, toastError, switchEl, copyText, plural, downloadUrl } from '../ui.js';
import { get, post, put } from '../api.js';
import { PhotoGrid } from './grid.js';
import { libraryUrls } from '../api.js';
import { applyFrame } from '../cover.js';

/** Pick an album (or create one) and add photos to it. */
export async function addToAlbumDialog(ids, { onDone } = {}) {
  let albums = [];
  try { albums = (await get('/api/albums')).albums.filter((a) => a.role !== 'viewer'); } catch (e) { return toastError(e); }
  const input = h('input.input', { placeholder: 'New album title' });
  const create = async () => {
    const title = input.value.trim();
    if (!title) return input.focus();
    try {
      const { album } = await post('/api/albums', { title, photoIds: ids });
      m.close();
      toast(`Added to “${album.title}”`);
      onDone?.(album);
    } catch (e) { toastError(e); }
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && create());
  const list = h('div.list', albums.map((a) => h('div.list-item', {
    onClick: async () => {
      try {
        const r = await post(`/api/albums/${a.id}/photos`, { ids });
        m.close();
        toast(r.added ? `Added ${plural(r.added, 'photo')} to “${a.title}”` : `Already in “${a.title}”`);
        onDone?.(a);
      } catch (e) { toastError(e); }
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
          .then((r) => { Object.assign(album, r.album); onChange?.(album); }).catch(toastError)))),
      album.allowDownload ? h('div.muted.small', 'Downloads (and videos) are the original files, which keep everything the camera embedded in them, including location if it was recorded. Photos viewed on the page never include it.') : null);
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
      h('div.row', h('div.grow', h('b', 'Allow downloads'), h('div.muted.small', 'Let viewers download original files')),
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

/** Choose photos from the library (used to add photos to an album). */
export async function photoPicker({ title = 'Select photos', confirmLabel = 'Add' } = {}) {
  return new Promise((resolve) => {
    let picked = [];
    let cursor = null, loading = false;
    const countEl = h('span.muted', 'None selected');
    const grid = new PhotoGrid({ urls: libraryUrls, grouped: true, onSelect: (ids) => { picked = ids; countEl.textContent = ids.length ? `${ids.length} selected` : 'None selected'; } });
    grid.onOpen = (i) => { grid.selected.add(grid.photos[i].id); grid.refreshSelection(); };
    const sentinel = h('div.sentinel');
    const body = h('div', grid.el, sentinel);
    const load = async () => {
      if (loading || cursor === undefined) return;
      loading = true;
      try {
        const r = await get(`/api/photos?limit=200${cursor ? `&cursor=${cursor}` : ''}`);
        grid.append(r.photos);
        cursor = r.nextCursor || undefined;
      } catch (e) { toastError(e); } finally { loading = false; }
    };
    let result = null;
    const m = openModal({
      title, body, size: 'xwide',
      actions: [{ label: 'Cancel' }, { label: confirmLabel, primary: true, onClick: () => { result = picked; } }],
      onClose: () => { io.disconnect(); grid.destroy(); resolve(result); },
    });
    m.modal.querySelector('.modal-foot').prepend(countEl, h('div.spacer'));
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && load(), { root: m.modal.querySelector('.modal-body'), rootMargin: '600px' });
    io.observe(sentinel);
    requestAnimationFrame(() => grid.render());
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
