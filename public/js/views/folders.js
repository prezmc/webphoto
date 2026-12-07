// Folder view: browse the library the way it is laid out on the NAS.
import { h, icon, plural } from '../ui.js';
import { get, libraryUrls } from '../api.js';
import { libraryView } from './library.js';

export async function foldersView(ctx, at) {
  const r = await get(`/api/photos/folders?path=${encodeURIComponent(at)}`);
  const parts = r.path ? r.path.split('/') : [];
  const link = (p) => `/folders${p ? `?path=${encodeURIComponent(p)}` : ''}`;
  const crumbs = h('div.folder-crumbs',
    h('a', { href: link(''), 'data-link': '' }, icon('server'), ' NAS'),
    ...parts.flatMap((name, i) => [' / ', i === parts.length - 1 ? h('b', name) : h('a', { href: link(parts.slice(0, i + 1).join('/')), 'data-link': '' }, name)]));
  const header = h('div.page-head', h('div.grow', h('h1', parts.at(-1) || 'Folders'),
    h('p', [r.folders.length && plural(r.folders.length, 'folder'), r.photoCount && plural(r.photoCount, 'item')].filter(Boolean).join(' · ') || 'Empty')));
  const cards = r.folders.length ? h('div.folder-grid', r.folders.map((f) => h('a.folder-card', { href: link(f.path), 'data-link': '' },
    h('div.cover', { style: { backgroundImage: `url("${libraryUrls.img({ id: f.coverId, version: f.coverVersion }, 'thumb')}")` } }),
    h('div.meta', h('b', f.name), h('span.muted.small', plural(f.count, 'item')))))) : null;
  if (!r.folders.length && !r.photoCount && !r.path) {
    ctx.content.append(header, h('div.empty', h('div.art', icon('folder')), h('h2', 'No folders yet'), h('p', 'Photos appear here by the folder they are stored in on the NAS.')));
    return;
  }
  libraryView(ctx, 'folder', '', {
    header: h('div', crumbs, header),
    below: cards,
    filters: { folder: r.path || '/', direct: '1' },
    quietEmpty: r.folders.length > 0,
  });
}
