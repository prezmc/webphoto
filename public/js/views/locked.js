// Locked folder: PIN-protected photos, hidden from everything else.
import { h, icon, toast, toastError, plural, confirmDialog } from '../ui.js';
import { get, post, libraryUrls } from '../api.js';
import { PhotoGrid } from '../components/grid.js';
import { sortLoaded } from '../components/sortbar.js';
import { openViewer } from '../components/viewer.js';

function pinInput(placeholder = 'PIN') {
  return h('input.input.pin', { type: 'password', inputMode: 'numeric', autocomplete: 'off', placeholder, maxLength: 12, pattern: '[0-9]*' });
}

export async function lockedView(ctx) {
  let st;
  try { st = await get('/api/locked'); } catch (e) { return toastError(e); }
  const wrap = h('div');
  ctx.content.append(wrap);
  if (!st.hasPin) return setup();
  if (!st.unlocked) return gate();
  return open();

  function card(title, sub, ...body) {
    wrap.replaceChildren(h('div.lock-card',
      h('div.lock-ico', icon('lock')), h('h1', title), h('p.muted', sub), ...body));
  }

  function setup() {
    const pin = pinInput('New PIN (4–12 digits)'), pin2 = pinInput('Repeat PIN');
    const pw = h('input.input', { type: 'password', placeholder: 'Your account password', autocomplete: 'current-password' });
    const err = h('div.form-error');
    card('Set up your locked folder',
      'Photos you move here are hidden from Photos, albums, search, memories, the map and people — and need a PIN to view.',
      h('form.stack', { onSubmit: async (e) => {
        e.preventDefault(); err.textContent = '';
        if (pin.value !== pin2.value) { err.textContent = 'PINs do not match'; return; }
        try { await post('/api/locked/pin', { pin: pin.value, password: pw.value }); toast('Locked folder is ready'); ctx.reload(); } catch (x) { err.textContent = x.message; }
      } }, pin, pin2, pw, err, h('button.btn.primary', { type: 'submit' }, icon('lock'), 'Set up locked folder')));
    setTimeout(() => pin.focus(), 50);
  }

  function gate() {
    const pin = pinInput('Enter PIN');
    const err = h('div.form-error');
    card('Locked folder', `${plural(st.count, 'item')} · enter your PIN to view`,
      h('form.stack', { onSubmit: async (e) => {
        e.preventDefault(); err.textContent = '';
        try { await post('/api/locked/unlock', { pin: pin.value }); ctx.reload(); } catch (x) { err.textContent = x.message; pin.select(); }
      } }, pin, err, h('button.btn.primary', { type: 'submit' }, icon('unlock'), 'Unlock')));
    setTimeout(() => pin.focus(), 50);
  }

  async function open() {
    const grid = new PhotoGrid({
      urls: libraryUrls, grouped: true, showFavorites: false,
      onOpen: (i) => openViewer({ photos: grid.photos, index: i, urls: libraryUrls, mode: 'locked', userId: ctx.user.id, onRemove: () => grid.render() }),
      onSelect: (ids) => ids.length ? ctx.setSelection({
        count: ids.length, onClear: () => grid.clearSelection(), onSelectAll: () => grid.selectAll(),
        actions: [
          { icon: 'unlock', label: 'Move out of locked folder', onClick: async () => {
            const list = [...ids];
            try { await post('/api/photos/batch', { action: 'unlock', ids: list }); grid.remove(list); grid.clearSelection(); toast(`Moved ${plural(list.length, 'item')} back to Photos`); } catch (e) { toastError(e); }
          } },
          { icon: 'trash', label: 'Delete forever', onClick: async () => {
            const list = [...ids];
            if (!(await confirmDialog({ title: `Delete ${plural(list.length, 'item')} forever?`, message: 'Items in the locked folder skip the trash. This cannot be undone.', confirmLabel: 'Delete forever', danger: true }))) return;
            try { await post('/api/photos/batch', { action: 'delete', ids: list }); grid.remove(list); grid.clearSelection(); } catch (e) { toastError(e); }
          } },
        ],
      }) : ctx.setSelection(null),
    });
    const sorter = sortLoaded(grid, { sorts: [['newest', 'Newest first'], ['oldest', 'Oldest first']], groupable: true });
    const lockNow = async () => { await post('/api/locked/lock').catch(() => {}); };
    wrap.replaceChildren(
      h('div.page-head', h('div.grow', h('h1', icon('lock'), ' Locked folder'), h('p', 'Hidden from everywhere else. Locks again automatically after a few minutes or when you leave.')),
        h('button.btn', { onClick: async () => { await lockNow(); ctx.navigate('/'); } }, icon('lock'), 'Lock now')),
      sorter.el, sorter.empty, grid.el);
    try {
      const r = await get('/api/photos?view=locked&limit=500');
      grid.photos = r.photos;
      sorter.apply();
      if (!r.photos.length) wrap.append(h('div.empty', h('div.art', icon('lock')), h('h2', 'Nothing here yet'), h('p', 'Select photos in your library and choose “Move to locked folder” (the lock icon).')));
    } catch (e) { toastError(e); }
    // Re-lock when leaving the page.
    ctx.onCleanup(() => { grid.destroy(); lockNow(); });
    ctx.onKey = (e) => { if (e.key === 'Escape' && grid.selected.size) { grid.clearSelection(); return true; } return false; };
    // When the unlock window runs out, go back to the PIN screen.
    const t = setTimeout(() => { if (location.pathname === '/locked') ctx.reload(); }, Math.max(5000, (st.unlockedUntil || 0) - Date.now()));
    ctx.onCleanup(() => clearTimeout(t));
  }
}
