// People: face groups found by the local AI.
import { h, icon, toast, toastError, plural, openModal, popover, confirmDialog } from '../ui.js';
import { get, post, patch, libraryUrls } from '../api.js';
import { PhotoGrid } from '../components/grid.js';
import { openViewer } from '../components/viewer.js';
import { sortLoaded } from '../components/sortbar.js';

const faceUrl = (pe) => `/api/people/${pe.id}/thumb?v=${pe.updatedAt || 0}`;

export async function peopleView(ctx) {
  const showHidden = new URLSearchParams(location.search).get('hidden') === '1';
  const wrap = h('div');
  ctx.content.append(h('div.page-head',
    h('div.grow', h('h1', showHidden ? 'Hidden people' : 'People'), h('p', 'Faces are found and grouped on your server — nothing leaves your network.')),
    h('a.btn', { href: showHidden ? '/people' : '/people?hidden=1', 'data-link': '' }, icon(showHidden ? 'face' : 'eyeoff'), showHidden ? 'Show people' : 'Hidden')), wrap);
  let data;
  try { data = await get(`/api/people${showHidden ? '?hidden=1' : ''}`); } catch (e) { return toastError(e); }
  const list = showHidden ? data.people.filter((p) => p.hidden) : data.people;
  const st = data.status;
  const progress = st.enabled && st.scanned < st.total
    ? h('div.banner.info', icon('face'), h('span', `Looking for faces… ${st.scanned.toLocaleString()} of ${plural(st.total, 'item')} scanned.`)) : null;
  if (!st.enabled) {
    wrap.append(h('div.empty', h('div.art', icon('face')), h('h2', 'Face grouping is off'), h('p', 'It needs the WebPhoto ML service (ML_URL). An administrator can enable it — see the README.')));
    return;
  }
  if (!list.length) {
    wrap.append(progress, h('div.empty', h('div.art', icon('face')), h('h2', showHidden ? 'Nobody hidden' : 'No people yet'),
      h('p', showHidden ? 'People you hide appear here.' : st.ready ? 'When the same face appears in two or more photos, it shows up here.' : `Face models are loading${st.error ? `: ${st.error}` : '…'}`)));
    return;
  }
  // One-click hide (or show again) for faces you don't care about.
  const toggleHidden = async (e, pe, card) => {
    e.preventDefault(); e.stopPropagation();
    try {
      await patch(`/api/people/${pe.id}`, { hidden: !pe.hidden });
      card.remove();
      toast(pe.hidden ? 'Shown in People' : 'Hidden — find it under Hidden');
    } catch (x) { toastError(x); }
  };
  wrap.append(progress, h('div.people-grid', list.map((pe) => {
    const card = h('a.person', { href: `/people/${pe.id}`, 'data-link': '' },
    h('button.person-hide', { title: pe.hidden ? 'Show in People' : 'Hide from People', onClick: (e) => toggleHidden(e, pe, card) }, icon(pe.hidden ? 'eye' : 'eyeoff')),
    h('div.face', h('img', { src: faceUrl(pe), alt: '', loading: 'lazy' })),
    h('div.pname', pe.name || h('span.muted', 'Add a name')),
    h('div.pcount', plural(pe.count, 'item')));
    return card;
  })));
}

export async function personView(ctx, id) {
  let data;
  try { data = await get(`/api/people/${id}`); } catch (e) {
    ctx.content.append(h('div.empty', h('div.art', icon('face')), h('h2', 'Person not found'), h('p', e.message)));
    return;
  }
  const { person } = data;
  const grid = new PhotoGrid({
    urls: libraryUrls, grouped: true,
    onOpen: (i) => openViewer({
      photos: grid.photos, index: i, urls: libraryUrls, mode: 'library', userId: ctx.user.id,
      extraActions: (p, v) => [
        { icon: 'face', label: 'Use as profile photo', onClick: () => patch(`/api/people/${person.id}`, { coverPhotoId: p.id }).then((r) => { Object.assign(person, r.person); avatar.src = faceUrl(person); toast('Profile photo updated'); }).catch(toastError) },
        { icon: 'x', label: `Not ${person.name || 'this person'}`, onClick: async () => { await removePhotos([p.id]); v.remove([p.id]); } },
      ],
    }),
    onSelect: (ids) => ids.length ? ctx.setSelection({
      count: ids.length, onClear: () => grid.clearSelection(), onSelectAll: () => grid.selectAll(),
      actions: [{ icon: 'x', label: `Not ${person.name || 'this person'}`, onClick: async () => { const list = [...ids]; await removePhotos(list); grid.remove(list); grid.clearSelection(); } }],
    }) : ctx.setSelection(null),
  });
  grid.photos = data.photos;
  const countEl = h('div.muted');
  const sorter = sortLoaded(grid, { groupable: true, onApply: ({ shown, total, filtered }) => {
    countEl.textContent = filtered ? `${shown.toLocaleString()} of ${plural(total, 'item')}` : plural(total, 'item');
  } });
  sorter.apply();

  const avatar = h('img', { src: faceUrl(person), alt: '' });
  const nameEl = h('h1.pname-edit', { contentEditable: 'true', spellcheck: false, 'data-placeholder': 'Add a name' }, person.name || '');
  nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); nameEl.blur(); } e.stopPropagation(); });
  nameEl.addEventListener('blur', async () => {
    const v = nameEl.textContent.trim();
    if (v === (person.name || '')) return;
    try {
      const r = await patch(`/api/people/${person.id}`, { name: v });
      if (r.mergedInto) { toast(`Merged with the existing “${v}”`); return ctx.navigate(`/people/${r.mergedInto}`, { replace: true }); }
      person.name = r.person.name; toast(v ? 'Name saved' : 'Name removed');
    } catch (e) { toastError(e); }
  });
  const moreBtn = h('button.icon-btn', { title: 'More' }, icon('more'));
  moreBtn.addEventListener('click', () => popover(moreBtn, [
    { icon: 'merge', label: 'Merge with…', onClick: mergeDialog },
    { icon: person.hidden ? 'eye' : 'eyeoff', label: person.hidden ? 'Show in People' : 'Hide from People', onClick: async () => {
      try { await patch(`/api/people/${person.id}`, { hidden: !person.hidden }); person.hidden = !person.hidden; toast(person.hidden ? 'Hidden from People' : 'Shown in People'); } catch (e) { toastError(e); }
    } },
  ]));

  ctx.content.append(
    h('div.person-hero',
      h('button.btn.sm.ghost', { onClick: () => ctx.navigate('/people') }, icon('back'), 'People'),
      h('div.row', { style: { gap: '18px', marginTop: '12px' } },
        h('div.face.lg', avatar),
        h('div.grow', nameEl, countEl),
        moreBtn)),
    sorter.el, sorter.empty,
    grid.el);
  requestAnimationFrame(() => grid.render());

  async function removePhotos(ids) {
    try { await post(`/api/people/${person.id}/remove`, { photoIds: ids }); toast(`Removed ${plural(ids.length, 'item')} from ${person.name || 'this person'}`); } catch (e) { toastError(e); }
  }

  async function mergeDialog() {
    let others;
    try { others = (await get('/api/people')).people.filter((p) => p.id !== person.id); } catch (e) { return toastError(e); }
    if (!others.length) return toast('No other people to merge with');
    const m = openModal({
      title: `Merge ${person.name || 'this person'} with…`, size: 'wide',
      body: h('div.people-grid.pick', others.map((o) => h('button.person', { onClick: async () => {
        if (!(await confirmDialog({ title: 'Merge these people?', message: `All photos will be grouped under ${o.name || 'the selected person'}.`, confirmLabel: 'Merge' }))) return;
        try { await post(`/api/people/${person.id}/merge`, { into: o.id }); m.close(); toast('Merged'); ctx.navigate(`/people/${o.id}`, { replace: true }); } catch (e) { toastError(e); }
      } }, h('div.face', h('img', { src: faceUrl(o), alt: '' })), h('div.pname', o.name || h('span.muted', 'Unnamed')), h('div.pcount', plural(o.count, 'item'))))),
    });
  }

  ctx.onCleanup(() => grid.destroy());
  ctx.onKey = (e) => { if (e.key === 'Escape' && grid.selected.size) { grid.clearSelection(); return true; } return false; };
}
