import { h, icon, toast, toastError, openModal, confirmDialog, bytes, relTime, realDate, plural, switchEl } from '../ui.js';
import { get, post, patch, del } from '../api.js';

export async function adminView(ctx) {
  let tab = new URLSearchParams(location.search).get('tab') || (location.hash === '#watch' ? 'library' : 'overview');
  const body = h('div');
  const seg = h('div.seg', [['overview', 'Overview'], ['users', 'Users'], ['library', 'Import'], ['audit', 'Audit log']].map(([k, l]) =>
    h('button', { class: tab === k ? 'on' : '', onClick: (e) => { tab = k; history.replaceState(null, '', `/admin?tab=${k}`); for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); draw(); } }, l)));
  ctx.content.append(h('div.page-head', h('div.grow', h('h1', 'Administration'), h('p', 'Storage, caching, users and security.')), seg), body);
  let timer = null;
  ctx.onCleanup(() => clearInterval(timer));

  async function draw() {
    clearInterval(timer);
    body.replaceChildren(h('div.loading-more', h('div.spinner')));
    try {
      if (tab === 'overview') await overview();
      else if (tab === 'users') await users();
      else if (tab === 'library') await importTab();
      else await auditTab();
    } catch (e) { body.replaceChildren(h('p.muted', e.message)); }
  }

  async function overview() {
    const s = await get('/api/admin/status');
    const st = s.storage, c = s.cache;
    const dot = st.online ? (st.writable ? 'dot' : 'dot warn') : 'dot bad';
    const used = st.disk ? st.disk.total - st.disk.free : 0;
    const prewarmText = (w) => {
      if (!w?.enabled) return 'Rendered on first view (PREWARM_PREVIEWS=false)';
      const state = w.paused === 'cache-full' ? 'paused — cache nearly full' : w.pending || w.backfilling ? 'pre-generating in background' : 'all caught up';
      return `${state} · ${w.done.toLocaleString()} made${w.failed ? `, ${w.failed} failed` : ''}${w.pending ? ` · ${w.pending} queued` : ''}`;
    };
    const hitRate = (x) => (x.hits + x.misses ? `${Math.round((x.hits / (x.hits + x.misses)) * 100)}%` : '—');
    body.replaceChildren(h('div.stack', { style: { gap: '18px' } },
      h('div.stats',
        h('div.stat', h('div.k', 'Photos'), h('div.v', s.library.photos.toLocaleString()), h('div.muted.small', `${bytes(s.library.bytes)} · ${s.library.trashed} in trash`)),
        h('div.stat', h('div.k', 'Albums'), h('div.v', s.library.albums)),
        h('div.stat', h('div.k', 'Users'), h('div.v', s.library.users)),
        h('div.stat', h('div.k', 'Uptime'), h('div.v', fmtDuration(s.uptime)), h('div.muted.small', { title: s.builtAt ? `Built ${new Date(s.builtAt).toLocaleString()}` : '' }, `v${s.version} · build ${s.commit}${s.builtAt ? ` · ${new Date(s.builtAt).toLocaleDateString()}` : ''}`))),
      h('div.grid-2',
        h('section.card',
          h('div.row', icon('server'), h('h3.grow', 'NAS storage'), h('span', { class: dot })),
          h('div.kv', h('span.k', 'Status'), h('span', st.online ? (st.writable ? 'Online, writable' : 'Online, read-only') : 'Offline'),
            h('span.k', 'Detail'), h('span', st.reason),
            h('span.k', 'Mount path'), h('span.mono', st.root),
            h('span.k', 'Last check'), h('span', relTime(st.checkedAt))),
          st.disk ? h('div', h('div.meter', h('div', { style: { width: `${(used / st.disk.total) * 100}%` } })), h('div.muted.small', `${bytes(used)} used of ${bytes(st.disk.total)} · ${bytes(st.disk.free)} free`)) : null,
          h('div', h('button.btn.sm', { onClick: async () => { await post('/api/admin/storage/check'); draw(); } }, icon('refresh'), 'Check now'))),
        h('section.card',
          h('div.row', icon('activity'), h('h3.grow', 'Cache')),
          h('div.kv',
            h('span.k', 'Disk cache'), h('span', `${bytes(c.disk.bytes)} / ${bytes(c.disk.max)} · ${c.disk.entries.toLocaleString()} files`),
            h('span.k', 'Disk hit rate'), h('span', hitRate(c.disk)),
            h('span.k', 'Memory cache'), h('span', `${bytes(c.memory.bytes)} / ${bytes(c.memory.max)} · ${c.memory.entries} items`),
            h('span.k', 'Memory hit rate'), h('span', hitRate(c.memory)),
            h('span.k', 'Renders'), h('span', `${c.renders.toLocaleString()} · queue ${c.queue.active}/${c.queue.limit} active, ${c.queue.queued} waiting`),
            h('span.k', 'Previews'), h('span', prewarmText(c.prewarm)),
            h('span.k', 'Cache path'), h('span.mono', c.dir)),
          h('div.meter', h('div', { style: { width: `${Math.min(100, (c.disk.bytes / c.disk.max) * 100)}%` } })),
          h('div', h('button.btn.sm', { onClick: async () => {
            if (!(await confirmDialog({ title: 'Clear the cache?', message: 'Thumbnails and previews will be regenerated from the NAS on demand.', confirmLabel: 'Clear cache' }))) return;
            await post('/api/admin/cache/clear'); toast('Cache cleared'); draw();
          } }, icon('trash'), 'Clear cache')))),
      h('div.grid-2', smartCard(s.smart), facesCard(s.faces)),
      mediaCard(s.media),
      h('section.card',
        h('div.row', icon('shield'), h('h3.grow', 'Security')),
        h('div.kv',
          h('span.k', 'Secure cookies'), h('span', s.settings.cookieSecure ? 'On (HTTPS)' : 'Off — set COOKIE_SECURE=true behind HTTPS'),
          h('span.k', 'Session length'), h('span', `${s.settings.sessionDays} days (sliding)`),
          h('span.k', 'Trash retention'), h('span', `${s.settings.trashDays} days`),
          h('span.k', 'Max upload'), h('span', `${s.settings.maxUploadMB} MB per file`))),
    ));
  }

  async function users() {
    const { users } = await get('/api/admin/users');
    const addBtn = h('button.btn.primary', { onClick: () => userDialog() }, icon('plus'), 'Add user');
    body.replaceChildren(h('section.card', { style: { padding: '8px 8px 4px' } },
      h('div.row', { style: { padding: '10px 12px' } }, h('h3.grow', plural(users.length, 'user')), addBtn),
      h('table.tbl',
        h('thead', h('tr', h('th', 'User'), h('th', 'Role'), h('th', 'Photos'), h('th', '2FA'), h('th', 'Last sign-in'), h('th', 'Active'), h('th', ''))),
        h('tbody', users.map((u) => h('tr',
          h('td', h('div', { style: { fontWeight: 600 } }, u.displayName), h('div.muted.small', `@${u.username}`)),
          h('td', h('select.input', { style: { height: '34px', width: '110px' }, onChange: (e) => update(u, { role: e.target.value }) },
            h('option', { value: 'user', selected: u.role === 'user' }, 'User'), h('option', { value: 'admin', selected: u.role === 'admin' }, 'Admin'))),
          h('td', `${u.photos.toLocaleString()} · ${bytes(u.bytes)}`),
          h('td', u.totpEnabled ? h('span.badge.ok', 'On') : h('span.badge', 'Off')),
          h('td.muted', u.lastLoginAt ? relTime(u.lastLoginAt) : 'Never'),
          h('td', switchEl(!u.disabled, (v) => update(u, { disabled: !v }))),
          h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
            h('button.btn.sm', { onClick: () => resetPw(u) }, 'Reset password'),
            u.totpEnabled ? h('button.btn.sm.ghost', { onClick: () => update(u, { resetTotp: true }) }, 'Reset 2FA') : null,
            u.id !== ctx.user.id ? h('button.icon-btn', { title: 'Delete user', onClick: () => removeUser(u) }, icon('trash')) : null)))))));
  }
  async function update(u, changes) {
    try { await patch(`/api/admin/users/${u.id}`, changes); toast('User updated'); } catch (e) { toastError(e); }
    draw();
  }
  function resetPw(u) {
    const pw = h('input.input', { type: 'password', placeholder: 'New password (min 8 characters)' });
    openModal({ title: `Reset password for ${u.displayName}`, body: h('div.stack', h('p.muted', { style: { margin: 0 } }, 'They will be signed out everywhere.'), pw),
      actions: [{ label: 'Cancel' }, { label: 'Reset', primary: true, onClick: async () => { await patch(`/api/admin/users/${u.id}`, { password: pw.value }); toast('Password reset'); } }] });
  }
  async function removeUser(u) {
    if (!(await confirmDialog({ title: `Delete ${u.displayName}?`, message: 'Their library entries and albums are removed from WebPhoto. Original files on the NAS are kept.', confirmLabel: 'Delete user', danger: true }))) return;
    try { await del(`/api/admin/users/${u.id}`); toast('User deleted'); draw(); } catch (e) { toastError(e); }
  }
  function userDialog() {
    const f = { username: h('input.input'), displayName: h('input.input'), password: h('input.input', { type: 'password' }), role: h('select.input', h('option', { value: 'user' }, 'User'), h('option', { value: 'admin' }, 'Administrator')) };
    openModal({
      title: 'Add user',
      body: h('div.stack', h('div.grid-2', h('div.field', h('label', 'Username'), f.username), h('div.field', h('label', 'Display name'), f.displayName)),
        h('div.grid-2', h('div.field', h('label', 'Password'), f.password), h('div.field', h('label', 'Role'), f.role))),
      actions: [{ label: 'Cancel' }, { label: 'Create user', primary: true, onClick: async () => {
        await post('/api/admin/users', { username: f.username.value.trim(), displayName: f.displayName.value.trim(), password: f.password.value, role: f.role.value });
        toast('User created'); draw();
      } }],
    });
  }

  async function importTab() {
    const [{ users }, { job }] = await Promise.all([get('/api/admin/users'), get('/api/admin/scan')]);
    const pathIn = h('input.input', { placeholder: 'e.g. Photos/Family  (relative to the NAS share)' });
    const owner = h('select.input', users.map((u) => h('option', { value: u.id, selected: u.id === ctx.user.id }, `${u.displayName} (@${u.username})`)));
    const status = h('div');
    const drawJob = (j) => {
      if (!j) return status.replaceChildren(h('p.muted.small', 'No scan has run yet.'));
      status.replaceChildren(h('div.kv',
        h('span.k', 'Status'), h('span', j.running ? h('span.row', h('div.spinner', { style: { width: '14px', height: '14px' } }), 'Scanning…') : j.error ? `Failed: ${j.error}` : `Finished ${relTime(j.finishedAt)}`),
        h('span.k', 'Folder'), h('span.mono', j.path || '/'),
        h('span.k', 'Found'), h('span', j.found.toLocaleString()),
        h('span.k', 'Imported'), h('span', j.imported.toLocaleString()),
        h('span.k', 'Skipped'), h('span', `${j.skipped.toLocaleString()} (already indexed or duplicate)`),
        h('span.k', 'Failed'), h('span', j.failed.toLocaleString()),
        j.current ? h('span.k', 'Current') : null, j.current ? h('span.mono', j.current) : null));
    };
    drawJob(job);
    const poll = () => { timer = setInterval(async () => { try { const r = await get('/api/admin/scan'); drawJob(r.job); if (!r.job?.running) clearInterval(timer); } catch {} }, 1500); };
    if (job?.running) poll();
    body.replaceChildren(h('div.stack', { style: { gap: '18px' } },
      h('section.card.stack',
        h('div.row', icon('folder'), h('h3.grow', 'Import existing photos from the NAS')),
        h('p.muted', { style: { margin: 0 } }, 'Index photos that are already on the share without moving or copying them. Files stay where they are; deleting them in WebPhoto only removes them from the library.'),
        h('div.grid-2', h('div.field', h('label', 'Folder'), pathIn), h('div.field', h('label', 'Add to library of'), owner)),
        h('div', h('button.btn.primary', { onClick: async () => {
          try { const r = await post('/api/admin/scan', { path: pathIn.value.trim(), ownerId: +owner.value }); drawJob(r.job); poll(); } catch (e) { toastError(e); }
        } }, icon('refresh'), 'Start scan'))),
      h('section.card', h('h3', 'Last scan'), status),
      await watchCard(users)));
  }

  async function watchCard(users) {
    const { folders } = await get('/api/admin/watch');
    const pathIn = h('input.input', { placeholder: 'e.g. PhotoSync/Alex  or  Syncthing/Camera' });
    const owner = h('select.input', users.map((u) => h('option', { value: u.id, selected: u.id === ctx.user.id }, `${u.displayName} (@${u.username})`)));
    const every = h('select.input', [[15, 'Every 15 minutes'], [60, 'Every hour'], [360, 'Every 6 hours'], [1440, 'Daily']].map(([v, l]) => h('option', { value: v }, l)));
    const el = h('section.card.stack', { id: 'watch' },
      h('div.row', icon('history'), h('h3.grow', 'Auto-import folders')),
      h('p.muted', { style: { margin: 0 } }, 'Folders on the NAS that phone-sync apps (PhotoSync, Syncthing, FolderSync, your NAS vendor’s app…) write into. New files are imported in place on a schedule.'),
      folders.length ? h('table.tbl', h('thead', h('tr', h('th', 'Folder'), h('th', 'Owner'), h('th', 'Every'), h('th', 'Last run'), h('th', ''))),
        h('tbody', folders.map((f) => h('tr',
          h('td.mono', f.path || '/'), h('td', f.ownerName), h('td', f.intervalMin >= 60 ? `${f.intervalMin / 60} h` : `${f.intervalMin} min`),
          h('td.muted.small', f.lastRunAt ? `${relTime(f.lastRunAt)} · ${f.lastResult || ''}` : 'Not yet'),
          h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
            h('button.btn.sm', { onClick: async () => { await post(`/api/admin/watch/${f.id}/run`); toast('Import started'); setTimeout(draw, 1500); } }, 'Run now'),
            h('button.icon-btn', { title: 'Remove', onClick: async () => { await del(`/api/admin/watch/${f.id}`); draw(); } }, icon('trash'))))))) : null,
      h('div.grid-2', h('div.field', h('label', 'Folder on the NAS'), pathIn), h('div.grid-2', h('div.field', h('label', 'Owner'), owner), h('div.field', h('label', 'Check'), every))),
      h('div', h('button.btn', { onClick: async () => {
        try { await post('/api/admin/watch', { path: pathIn.value.trim(), ownerId: +owner.value, intervalMin: +every.value }); toast('Folder added'); draw(); } catch (e) { toastError(e); }
      } }, icon('plus'), 'Add folder')));
    if (location.hash === '#watch') setTimeout(() => el.scrollIntoView({ behavior: 'smooth' }), 100);
    return el;
  }

  async function auditTab() {
    const { entries } = await get('/api/admin/audit?limit=300');
    body.replaceChildren(h('section.card', { style: { padding: '6px 8px' } }, h('table.tbl',
      h('thead', h('tr', h('th', 'When'), h('th', 'User'), h('th', 'Action'), h('th', 'Detail'), h('th', 'IP'))),
      h('tbody', entries.map((e) => h('tr',
        h('td.muted', { title: realDate(e.at), style: { whiteSpace: 'nowrap' } }, relTime(e.at)),
        h('td', e.user || '—'),
        h('td', h('span', { class: `badge ${/failed|deleted/.test(e.action) ? 'bad' : ''}` }, e.action)),
        h('td.small', e.detail || ''),
        h('td.mono', e.ip || '')))))));
  }

  draw();
}

function smartCard(sm) {
  if (!sm?.enabled) {
    return h('section.card',
      h('div.row', icon('sparkles'), h('h3.grow', 'Smart search'), h('span.badge', 'Off')),
      h('p.muted', { style: { margin: '6px 0 0' } }, 'Run the webphoto-ml container and set ML_URL to enable local AI search (“dog on the beach”). Photos never leave your network.'));
  }
  const pct = sm.total ? Math.round((sm.indexed / sm.total) * 100) : 100;
  const dot = sm.ready ? 'dot' : sm.reachable ? 'dot warn' : 'dot bad';
  return h('section.card',
    h('div.row', icon('sparkles'), h('h3.grow', 'Smart search (local AI)'), h('span', { class: dot })),
    h('div.kv',
      h('span.k', 'Status'), h('span', sm.ready ? (sm.indexing ? 'Ready · indexing new photos' : 'Ready') : sm.error || 'Starting'),
      h('span.k', 'Model'), h('span.mono', sm.model || '—'),
      h('span.k', 'Service'), h('span.mono', sm.url),
      h('span.k', 'Indexed'), h('span', `${sm.indexed.toLocaleString()} of ${sm.total.toLocaleString()} photos (${pct}%)`),
      sm.failures ? h('span.k', 'Failures') : null, sm.failures ? h('span', `${sm.failures} · ${sm.lastError || ''}`) : null),
    h('div.meter', h('div', { style: { width: `${pct}%` } })),
    h('div', h('button.btn.sm', { onClick: async () => {
      if (!(await confirmDialog({ title: 'Rebuild the search index?', message: 'All photos will be re-analysed by the ML service in the background. Search keeps working on text until it finishes.', confirmLabel: 'Rebuild' }))) return;
      try { await post('/api/admin/smart/rebuild'); toast('Re-indexing started'); } catch (e) { toastError(e); }
    } }, icon('refresh'), 'Rebuild index')));
}

function facesCard(f) {
  if (!f?.enabled) {
    return h('section.card',
      h('div.row', icon('face'), h('h3.grow', 'Face grouping'), h('span.badge', 'Off')),
      h('p.muted', { style: { margin: '6px 0 0' } }, 'Uses the same webphoto-ml container as smart search. Set FACES=false on WebPhoto to turn it off.'));
  }
  const pct = f.total ? Math.round((f.scanned / f.total) * 100) : 100;
  return h('section.card',
    h('div.row', icon('face'), h('h3.grow', 'Face grouping (local AI)'), h('span', { class: f.ready ? 'dot' : 'dot warn' })),
    h('div.kv',
      h('span.k', 'Status'), h('span', f.ready ? (f.indexing ? 'Ready · scanning' : 'Ready') : f.error || 'Loading models'),
      h('span.k', 'Model'), h('span.mono', f.model || '—'),
      h('span.k', 'Scanned'), h('span', `${f.scanned.toLocaleString()} of ${f.total.toLocaleString()} (${pct}%)`),
      h('span.k', 'Found'), h('span', `${plural(f.faces, 'face')} · ${plural(f.people, 'group')}`),
      f.failures ? h('span.k', 'Failures') : null, f.failures ? h('span', `${f.failures} · ${f.lastError || ''}`) : null),
    h('div.meter', h('div', { style: { width: `${pct}%` } })),
    h('div.row',
      h('button.btn.sm', { onClick: async () => { await post('/api/admin/faces/regroup'); toast('Faces regrouped'); } }, icon('refresh'), 'Regroup'),
      h('button.btn.sm.ghost', { onClick: async () => {
        if (!(await confirmDialog({ title: 'Rescan all photos for faces?', message: 'Names and groups you confirmed are kept where faces match again.', confirmLabel: 'Rescan' }))) return;
        await post('/api/admin/faces/rescan'); toast('Rescan started');
      } }, 'Rescan')));
}

function mediaCard(m) {
  const yes = (v, extra) => (v ? h('span.badge.ok', icon('check'), extra || 'Installed') : h('span.badge.bad', 'Missing'));
  return h('section.card',
    h('div.row', icon('video'), h('h3.grow', 'Media support')),
    h('div.kv',
      h('span.k', 'JPEG, PNG, WebP, AVIF, GIF, TIFF'), h('span', h('span.badge.ok', icon('check'), 'Built in')),
      h('span.k', 'HEIC / HEIF (iPhone)'), h('span', h('span.badge.ok', icon('check'), 'Built in')),
      h('span.k', 'Camera RAW'), h('span', h('span.badge.ok', icon('check'), 'Embedded preview'), ' ', m?.dcraw ? h('span.badge.ok', 'dcraw fallback') : null),
      h('span.k', 'Video (ffmpeg)'), h('span', yes(m?.ffmpeg && m?.ffprobe)),
      h('span.k', 'Video cache'), h('span', m?.videoCache ? `${bytes(m.videoCache.bytes)} / ${bytes(m.videoCache.max)} · ${m.videoCache.count} converted${m.videoCache.transcoding ? ` · ${m.videoCache.transcoding} converting now` : ''}` : '—')));
}

function fmtDuration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const hh = Math.floor(m / 60);
  return hh < 48 ? `${hh}h ${m % 60}m` : `${Math.floor(hh / 24)}d`;
}
