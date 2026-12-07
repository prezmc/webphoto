// Duplicate finder: groups of the same picture (or burst shots), keep one, trash the rest.
import { h, icon, toast, toastError, plural, bytes, longDate, confirmDialog } from '../ui.js';
import { get, post, libraryUrls } from '../api.js';
import { openViewer } from '../components/viewer.js';

export async function duplicatesView(ctx) {
  const wrap = h('div');
  ctx.content.append(
    h('div.page-head', h('div.grow', h('h1', 'Duplicates'),
      h('p', 'The same picture saved more than once, and burst shots that look almost identical. Pick the one to keep; the others go to the trash, and the kept photo picks up their albums, favourite, caption and location.'))),
    wrap);
  await load();

  async function load() {
    let data;
    try { data = await get('/api/duplicates'); } catch (e) { return toastError(e); }
    const { groups, progress } = data;
    const banner = progress.pending
      ? h('div.banner.info', icon('copy'), h('span', `Still checking ${plural(progress.pending, 'photo')} of ${progress.total.toLocaleString()} — more duplicates may appear. `),
        h('button.btn.sm.ghost', { onClick: () => { wrap.replaceChildren(); load(); } }, icon('refresh'), 'Refresh'))
      : null;
    if (!groups.length) {
      wrap.replaceChildren(...[banner, h('div.empty', h('div.art', icon('copy')), h('h2', 'No duplicates found'),
        h('p', progress.pending ? 'Nothing yet — check back once all photos have been checked.' : 'Every photo in your library is unique.'))].filter(Boolean));
      return;
    }
    const dupCount = groups.filter((g) => g.kind === 'duplicate').length;
    const copies = (n) => `${n.toLocaleString()} ${n === 1 ? 'copy' : 'copies'}`;
    const extra = groups.reduce((n, g) => n + g.photos.length - 1, 0);
    const bulk = h('button.btn.primary', { onClick: async () => {
      const dups = groups.filter((g) => g.kind === 'duplicate');
      const n = dups.reduce((s, g) => s + g.photos.length - 1, 0);
      if (!(await confirmDialog({ title: `Clean up ${plural(dups.length, 'group')}?`, message: `Keeps the suggested photo in each group of duplicates and moves the other ${copies(n)} to the trash. Similar shots are left for you to review.`, confirmLabel: 'Clean up' }))) return;
      try {
        const r = await post('/api/duplicates/resolve', { groups: dups.map((g) => ({ keep: g.keep, trash: g.photos.map((p) => p.id).filter((id) => id !== g.keep) })) });
        toast(`${plural(r.trashed, 'photo')} moved to trash`);
        wrap.replaceChildren(); load();
      } catch (e) { toastError(e); }
    } }, icon('check'), `Keep suggested in all ${plural(dupCount, 'duplicate group')}`);
    wrap.replaceChildren(...[
      banner,
      h('div.row', { style: { marginBottom: '18px', flexWrap: 'wrap', gap: '12px' } },
        h('div.grow.muted', `${plural(groups.length, 'group')} · ${copies(extra)} you could remove`),
        dupCount ? bulk : null),
      h('div.stack', { style: { gap: '18px' } }, groups.map(groupCard)),
    ].filter(Boolean));
  }

  function groupCard(g) {
    let keep = g.keep;
    const card = h('section.card.dup-group');
    const draw = () => {
      const others = g.photos.filter((p) => p.id !== keep);
      card.replaceChildren(
        h('div.row', h('h3.grow', g.kind === 'duplicate' ? 'Same photo' : 'Similar shots'),
          h('span.muted.small', 'Click a photo to keep it')),
        h('div.dup-row', g.photos.map((p, i) => {
          const kept = p.id === keep;
          return h('div.dup-item', { class: kept ? 'keep' : 'drop', onClick: () => { keep = p.id; draw(); } },
            h('div.dup-thumb',
              h('img', { src: libraryUrls.img(p, 'thumb'), alt: '', loading: 'lazy' }),
              h('span.dup-badge', kept ? 'Keep' : 'Trash'),
              h('button.icon-btn.dup-zoom', { title: 'View', onClick: (e) => { e.stopPropagation(); openViewer({ photos: g.photos, index: i, urls: libraryUrls, mode: 'library', userId: ctx.user.id }); } }, icon('zoom'))),
            h('div.dup-meta',
              h('div', `${p.origWidth} × ${p.origHeight} · ${bytes(p.size)}`),
              h('div.muted', longDate(p.takenAt)),
              h('div.muted', [p.favorite ? '♥ favourite' : null, p.albums ? plural(p.albums, 'album') : null, p.gps ? 'has location' : null, p.description ? 'caption' : null].filter(Boolean).join(' · ') || ' '),
              h('div.muted.mono.small', { title: p.filename }, p.filename)));
        })),
        h('div.row', { style: { gap: '10px', flexWrap: 'wrap' } },
          h('button.btn.primary.sm', { onClick: async () => {
            try {
              const r = await post('/api/duplicates/resolve', { keep, trash: others.map((p) => p.id) });
              toast(`${plural(r.trashed, 'photo')} moved to trash`); card.remove();
            } catch (e) { toastError(e); }
          } }, icon('check'), `Keep 1, trash ${others.length}`),
          h('button.btn.sm.ghost', { onClick: async () => {
            try { await post('/api/duplicates/dismiss', { ids: g.photos.map((p) => p.id) }); toast('Marked as not duplicates'); card.remove(); } catch (e) { toastError(e); }
          } }, icon('x'), 'Not duplicates')));
    };
    draw();
    return card;
  }
}
