import { h, icon, toast, toastError, openModal, confirmDialog, bytes, relTime, realDate, plural, switchEl } from '../ui.js';
import { get, post, patch, put, del } from '../api.js';
import { computerImport, computerImportOptions, readExport } from '../components/takeout-upload.js';
import { planImport } from '../takeout-plan.js';
import { watchNasImport, onImportChange } from '../import-tracker.js';
import { loadUpdate, checkUpdate, buildDate } from '../updates.js';
import { THEMES } from '../themes.js';
import { themePreview } from './settings.js';
import { analyticsTab } from './analytics.js';

export async function adminView(ctx) {
  let tab = new URLSearchParams(location.search).get('tab') || (location.hash === '#watch' ? 'library' : 'overview');
  const body = h('div');
  const seg = h('div.seg', [['overview', 'Overview'], ['users', 'Users'], ['library', 'Import'], ['analytics', 'Analytics'], ['security', 'Security'], ['audit', 'Audit log']].map(([k, l]) =>
    h('button', { class: tab === k ? 'on' : '', onClick: (e) => { tab = k; history.replaceState(null, '', `/admin?tab=${k}`); for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); draw(); } }, l)));
  ctx.content.append(h('div.page-head', h('div.grow', h('h1', 'Administration'), h('p', 'Storage, caching, users and security.')), seg), body);
  let timer = null, takeoutTimer = null, runsTimer = null;
  ctx.onCleanup(() => { clearInterval(timer); clearInterval(takeoutTimer); clearTimeout(runsTimer); });

  async function draw() {
    clearInterval(timer);
    clearInterval(takeoutTimer);
    clearTimeout(runsTimer);
    body.replaceChildren(h('div.loading-more', h('div.spinner')));
    try {
      if (tab === 'overview') await overview();
      else if (tab === 'users') await users();
      else if (tab === 'library') await importTab();
      else if (tab === 'analytics') await analyticsTab(body);
      else if (tab === 'security') await securityTab();
      else await auditTab();
    } catch (e) { body.replaceChildren(h('p.muted', e.message)); }
  }

  async function overview() {
    const [s, u] = await Promise.all([get('/api/admin/status'), loadUpdate()]);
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
      u.available ? updateCard(u) : null,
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
      xmpCard(s.xmp),
      themeCard(s.settings.defaultTheme),
      h('section.card',
        h('div.row', icon('shield'), h('h3.grow', 'Security')),
        h('div.kv',
          h('span.k', 'Secure cookies'), h('span', s.settings.cookieSecureForced ? 'Always (COOKIE_SECURE)' : 'Automatic: on for HTTPS visits'),
          h('span.k', 'Session length'), h('span', `${s.settings.sessionDays} days (sliding)`),
          h('span.k', 'Trash retention'), h('span', `${s.settings.trashDays} days`),
          h('span.k', 'Max upload'), h('span', `${s.settings.maxUploadMB} MB per file`))),
      u.available ? null : updateCard(u),
    ));
  }

  function updateCard(u) {
    const checkBtn = h('button.btn.sm', { onClick: async () => {
      checkBtn.disabled = true;
      try {
        const r = await checkUpdate();
        if (r.error) toastError(new Error(r.error)); else toast(r.available ? 'An update is available' : 'WebPhoto is up to date');
        card.replaceWith(card = updateCard(r));
      } catch (e) { toastError(e); checkBtn.disabled = false; }
    } }, icon('refresh'), 'Check now');
    const build = (b) => `Build ${b.commit} · ${buildDate(b.builtAt)}`;
    const text = !u.enabled ? (u.reason === 'off' ? 'Update checks are switched off (UPDATE_CHECK=false).' : 'This copy runs from source, so there is no published image to compare it with.')
      : u.available ? (u.rebuild ? 'The same version of WebPhoto, rebuilt with newer system security updates.' : 'A newer version of WebPhoto has been published.')
        : u.latest ? 'This is the newest published build.' : u.error ? 'Couldn’t check for updates.' : 'Not checked yet.';
    let card = h('section.card', { class: u.available ? 'update-card' : '' },
      h('div.row', icon('download'), h('h3.grow', u.available ? 'Update available' : 'Updates'), u.enabled && !u.available && u.latest ? h('span.badge.ok', 'Up to date') : null),
      h('p.muted', { style: { margin: 0 } }, text),
      u.available ? h('div.kv', h('span.k', 'Running'), h('span', build(u.current)), h('span.k', 'Available'), h('span', build(u.latest))) : null,
      u.available ? h('p', { style: { margin: 0 } }, 'To install it, pull the latest images and redeploy the containers. Back up the data volume first.') : null,
      u.enabled ? h('div.row', { style: { flexWrap: 'wrap' } }, checkBtn,
        u.changesUrl ? h('a.btn.sm', { href: u.changesUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), 'See what changed') : null,
        h('span.muted.small', [u.checkedAt && `Last checked ${relTime(u.checkedAt)}`, u.error && u.error].filter(Boolean).join(' · '))) : null);
    return card;
  }

  function themeCard(current) {
    const dark = document.documentElement.dataset.theme === 'dark';
    const picker = h('div.theme-picker', { role: 'radiogroup', 'aria-label': 'Default theme' }, THEMES.map((t) => h('button.theme-opt', {
      type: 'button', role: 'radio', 'aria-checked': String(t.id === current), class: t.id === current ? 'on' : '',
      onClick: async () => {
        if (t.id === current) return;
        try { await put('/api/admin/appearance', { defaultTheme: t.id }); toast(`${t.name} is now the default theme`); draw(); } catch (e) { toastError(e); }
      },
    }, themePreview(t, dark), h('div.tp-text', h('b', t.name)))));
    return h('section.card',
      h('div.row', icon('sun'), h('h3.grow', 'Default theme')),
      h('p.muted', { style: { margin: 0 } }, 'What visitors to public albums and galleries see, and what everyone uses until they choose their own theme in Settings.'),
      picker);
  }

  function xmpCard(x) {
    const modes = [['off', 'Off'], ['managed', 'Uploaded photos'], ['all', 'All photos']];
    const seg = h('div.seg', modes.map(([k, l]) => h('button', { class: x.mode === k ? 'on' : '', onClick: async () => {
      if (k === 'all' && !(await confirmDialog({ title: 'Write sidecars next to all photos?', message: 'WebPhoto will add a small .xmp file beside photos it indexed from your own folders too. It never overwrites .xmp files written by other apps (e.g. Lightroom).', confirmLabel: 'Write sidecars' }))) return;
      try { await put('/api/admin/xmp', { mode: k }); toast(k === 'off' ? 'XMP sidecars off' : 'Writing XMP sidecars in the background'); draw(); } catch (e) { toastError(e); }
    } }, l)));
    const state = x.mode === 'off' ? 'Not writing sidecars'
      : [`${x.written.toLocaleString()} written`, x.pending && `${x.pending.toLocaleString()} waiting`, x.skippedForeign && `${x.skippedForeign} left alone (made by another app)`, x.failed && `${x.failed} failed`].filter(Boolean).join(' · ');
    return h('section.card',
      h('div.row', icon('file'), h('h3.grow', 'XMP sidecars')),
      h('p.muted', { style: { margin: 0 } }, 'Save captions, tags, favourites, albums, dates and places in a standard .xmp file beside each original on the NAS, so other photo apps (darktable, digiKam, Immich…) see them too, and they survive without WebPhoto.'),
      h('div', seg),
      h('div.muted.small', state));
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
          h('td', u.mfaEnabled ? h('span.badge.ok', { title: [u.totpEnabled && 'Authenticator app', u.passkeys && `${plural(u.passkeys, 'passkey')}`].filter(Boolean).join(', ') }, 'On') : h('span.badge', 'Off')),
          h('td.muted', u.lastLoginAt ? relTime(u.lastLoginAt) : 'Never'),
          h('td', switchEl(!u.disabled, (v) => update(u, { disabled: !v }))),
          h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
            h('button.btn.sm', { onClick: () => resetPw(u) }, 'Reset password'),
            u.mfaEnabled ? h('button.btn.sm.ghost', { onClick: async () => {
              if (!(await confirmDialog({ title: `Reset two-step verification for ${u.displayName}?`, message: 'Removes their authenticator app, passkeys and recovery codes, and signs them out everywhere. They can sign in with just their password (and set it up again).', confirmLabel: 'Reset', danger: true }))) return;
              update(u, { resetMfa: true });
            } }, 'Reset 2FA') : null,
            u.id !== ctx.user.id ? h('button.icon-btn', { title: 'Delete user', onClick: () => removeUser(u) }, icon('trash')) : null)))))));
  }
  async function update(u, changes) {
    try { await patch(`/api/admin/users/${u.id}`, changes); toast('User updated'); } catch (e) { toastError(e); }
    draw();
  }
  function resetPw(u) {
    const pw = h('input.input', { type: 'password', placeholder: 'New password (min 8 characters)' });
    openModal({ title: `Reset password for ${u.displayName}`, body: h('div.stack', h('p.muted', { style: { margin: 0 } }, 'They are signed out everywhere, and their app passwords and API keys are revoked.'), pw),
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
      await takeoutCard(users),
      await recentImportsCard(),
      await captionRepairCard(),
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

  async function takeoutCard(users) {
    const { job } = await get('/api/admin/takeout');
    // An import from this computer that's running (or just finished) in this tab: show it as it was.
    const prior = computerImportOptions();
    const pathIn = h('input.input', { placeholder: 'e.g. Imports/Takeout  (relative to the NAS share)' });
    const owner = h('select.input', users.map((u) => h('option', { value: u.id, selected: u.id === (prior?.ownerId ?? ctx.user.id) }, `${u.displayName} (@${u.username})`)));
    const opts = { includeEdited: prior?.includeEdited ?? false, includeLiveVideos: prior?.includeLiveVideos ?? true };
    const status = h('div');
    const n = (x) => (x || 0).toLocaleString();
    const drawJob = (j) => {
      if (!j) return status.replaceChildren();
      const pct = j.media ? Math.round((j.processed / j.media) * 100) : 0;
      const state = j.running
        ? h('span.row', h('div.spinner', { style: { width: '14px', height: '14px' } }), j.phase === 'reading' ? 'Reading the export…' : `Importing… ${pct}%`)
        : j.error ? `Stopped: ${j.error}` : j.cancelled ? `Stopped ${relTime(j.finishedAt)} — start again to continue` : `Finished ${relTime(j.finishedAt)}`;
      const skipped = [j.skippedEdited && `${n(j.skippedEdited)} edited copies`, j.skippedLive && `${n(j.skippedLive)} Live Photo clips`, j.skippedTrash && `${n(j.skippedTrash)} in trash`].filter(Boolean).join(', ');
      status.replaceChildren(h('div.stack',
        h('div.kv',
          h('span.k', 'Status'), h('span', state),
          h('span.k', 'Export'), h('span', `${j.path} · ${j.zips ? plural(j.zips, 'zip file') : 'extracted folders'} · ${n(j.media)} photos & videos · ${plural(j.albumsFound, 'album')}`),
          j.phase !== 'reading' ? h('span.k', 'Progress') : null, j.phase !== 'reading' ? h('span', `${n(j.processed)} of ${n(j.media)}`) : null,
          h('span.k', 'Imported'), h('span', `${n(j.imported)} new${j.duplicates ? ` · ${n(j.duplicates)} copies already in the library` : ''}${j.alreadyDone ? ` · ${n(j.alreadyDone)} from a previous run` : ''}`),
          h('span.k', 'Google details'), h('span', `${n(j.withSidecar)} matched${j.withoutSidecar ? ` · ${n(j.withoutSidecar)} without (file’s own details used)` : ''}`),
          h('span.k', 'Albums'), h('span', `${n(j.albumsCreated)} created · ${n(j.albumPhotos)} photos placed`),
          skipped ? h('span.k', 'Skipped') : null, skipped ? h('span', skipped) : null,
          h('span.k', 'Failed'), h('span', n(j.failed)),
          j.running && j.current ? h('span.k', 'Current') : null, j.running && j.current ? h('span.mono', j.current) : null),
        j.running ? h('div.meter', h('div', { style: { width: `${pct}%` } })) : null,
        j.errors?.length ? h('details', h('summary', `${plural(j.errors.length, 'problem')}${j.errors.length >= 200 ? ' (first 200)' : ''}`),
          h('div.mono.small', { style: { maxHeight: '240px', overflow: 'auto' } }, j.errors.map((e) => h('div', `${e.file} — ${e.error}`)))) : null,
        j.running ? h('div', h('button.btn.sm', { onClick: async () => { await post('/api/admin/takeout/cancel').catch(toastError); } }, icon('x'), 'Stop')) : null));
    };
    const poll = () => {
      clearInterval(takeoutTimer);
      takeoutTimer = setInterval(async () => { try { const r = await get('/api/admin/takeout'); drawJob(r.job); if (!r.job?.running) clearInterval(takeoutTimer); } catch {} }, 1500);
    };
    drawJob(job);
    if (job?.running) poll();
    // Where the export is: picked from this computer (uploaded file by file), or already on the NAS.
    let where = job?.running && !prior ? 'nas' : 'computer';
    const optionSwitches = [];
    let fromComputer = null;
    const nasPanel = h('div.stack',
      h('p.muted', { style: { margin: 0 } }, 'Copy the Takeout zip files (or the extracted folders) into a folder on the share, then import that folder. Zips are read directly, nothing to unzip. Best for very large libraries: no browser needs to stay open.'),
      h('div.field', h('label', 'Folder with the Takeout files'), pathIn),
      h('div', h('button.btn.primary', { onClick: async () => {
        try {
          const r = await post('/api/admin/takeout', { path: pathIn.value.trim(), ownerId: +owner.value, ...opts, tzOffset: new Date().getTimezoneOffset() });
          drawJob(r.job); poll(); watchNasImport();
        } catch (e) { toastError(e); }
      } }, icon('download'), 'Start import')),
      status);
    const panels = h('div');
    const seg = h('div.seg', [['computer', 'On this computer'], ['nas', 'On the NAS']].map(([k, l]) =>
      h('button', { class: where === k ? 'on' : '', onClick: (e) => { where = k; for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); drawPanels(); } }, l)));
    const drawPanels = () => panels.replaceChildren(where === 'computer' ? fromComputer.el : nasPanel);
    const sw = (checked, key) => { const el = switchEl(checked, (v) => { opts[key] = v; fromComputer.refresh(); }); optionSwitches.push(...el.querySelectorAll?.('input') || []); return el; };
    const card = h('section.card.stack',
      h('div.row', icon('download'), h('h3.grow', 'Import from Google Photos')),
      h('p.muted', { style: { margin: 0 } },
        'Export your library at ', h('a', { href: 'https://takeout.google.com', target: '_blank', rel: 'noopener noreferrer' }, 'takeout.google.com'),
        ' (choose only Google Photos, .zip). Photos are added once each, Google’s dates, locations, captions and favourites fill in what the files lack, and your Google albums are recreated. Safe to stop and run again.'),
      h('div.grid-2',
        h('div.field', h('label', 'Where is your export?'), seg),
        h('div.field', h('label', 'Add to library of'), owner)),
      h('div.row', h('div.grow', h('b', 'Also import edited copies'), h('div.muted.small', 'Google’s “-edited” versions, as separate photos. Originals are always imported.')),
        sw(opts.includeEdited, 'includeEdited')),
      h('div.row', h('div.grow', h('b', 'Keep Live Photo motion'), h('div.muted.small', 'The short clip of each Live Photo, played when you open the photo.')),
        sw(opts.includeLiveVideos, 'includeLiveVideos')),
      panels);
    // Bound last: a running import locks the controls built above.
    fromComputer = computerImport({
      getOptions: () => ({ ownerId: +owner.value, ...opts }),
      setBusy: (busy) => { for (const el of [owner, ...seg.children, ...optionSwitches]) el.disabled = busy; },
    });
    drawPanels();
    return card;
  }

  /**
   * Put back captions that were lost: check first (nothing changes), then restore. Only photos
   * with no caption now get one; photos whose caption now differs are listed, never changed.
   */
  async function captionRepairCard() {
    const n = (x) => (x || 0).toLocaleString();
    const [{ job }, runs] = await Promise.all([get('/api/admin/captions/scan'), get('/api/admin/imports').then((r) => r.runs).catch(() => [])]);
    const lastNas = runs.find((r) => r.kind === 'nas')?.label;
    const pathIn = h('input.input', { placeholder: 'e.g. Imports/Takeout  (the folder you imported from)', value: lastNas && lastNas !== '/' ? lastNas : '' });
    const opts = { history: true, xmp: true };
    let where = runs.some((r) => r.kind === 'nas') || !runs.length ? 'nas' : 'computer';
    const result = h('div.stack');
    const folderIn = h('input', { type: 'file', webkitdirectory: '', multiple: true, class: 'hidden' });
    const zipIn = h('input', { type: 'file', accept: '.zip,application/zip', multiple: true, class: 'hidden' });
    let scanTimer = null;
    ctx.onCleanup(() => clearInterval(scanTimer));
    const busy = (text) => result.replaceChildren(h('div.row', h('div.spinner', { style: { width: '14px', height: '14px' } }), h('span', text)));

    function drawReport(rep) {
      const when = (t) => (t ? new Date(t).toISOString().slice(0, 10) : ''); // taken times are wall-clock, kept as UTC
      const restoreRows = rep.restore.slice(0, 300).map((e) => h('tr',
        h('td', h('img', { src: `/api/photos/${e.photoId}/img/thumb`, alt: '', loading: 'lazy', style: { width: '48px', height: '48px', objectFit: 'cover', borderRadius: '4px' } })),
        h('td.small', h('div', e.filename || e.photoId), h('div.muted', when(e.takenAt))),
        h('td', e.caption, e.alternatives?.length ? h('div.muted.small', `Also in the export: ${e.alternatives.join(' / ')}`) : null),
        h('td.small.muted', e.from)));
      const differRows = rep.differs.slice(0, 300).map((e) => h('tr',
        h('td', h('img', { src: `/api/photos/${e.photoId}/img/thumb`, alt: '', loading: 'lazy', style: { width: '48px', height: '48px', objectFit: 'cover', borderRadius: '4px' } })),
        h('td.small', e.filename || e.photoId),
        h('td', h('div', h('span.muted.small', 'Now: '), e.current), h('div', h('span.muted.small', `${e.from}: `), e.caption))));
      const restoreBtn = h('button.btn.primary', { disabled: !rep.restore.length, onClick: async () => {
        if (!(await confirmDialog({ title: `Restore ${plural(rep.restore.length, 'caption')}?`,
          message: 'Each one goes back on a photo that has no caption right now. Photos that have a caption (even a different one) are not touched. Every change is kept in the caption history.',
          confirmLabel: 'Restore captions' }))) return;
        restoreBtn.disabled = true;
        let restored = 0, skipped = 0;
        try {
          for (let i = 0; i < rep.restore.length; i += 1000) {
            const r = await post('/api/admin/captions/restore', { items: rep.restore.slice(i, i + 1000).map((e) => ({ photoId: e.photoId, caption: e.caption })) });
            restored += r.restored; skipped += r.skipped;
          }
          toast(`${plural(restored, 'caption')} restored${skipped ? ` · ${n(skipped)} skipped (captioned since the check)` : ''}`);
          result.prepend(h('p', h('b', `Done: ${plural(restored, 'caption')} restored.`), skipped ? ` ${n(skipped)} skipped because they have a caption now.` : ''));
        } catch (e) { toastError(e); restoreBtn.disabled = false; }
      } }, icon('check'), rep.restore.length ? `Restore ${plural(rep.restore.length, 'caption')}` : 'Nothing to restore');
      result.replaceChildren(
        h('div.kv',
          h('span.k', 'Can be restored'), h('span', h('b', plural(rep.restore.length, 'photo')), rep.restore.length === 1 ? ' has no caption now; the source has one' : ' have no caption now; the source has one'),
          h('span.k', 'Already right'), h('span', `${plural(rep.same, 'photo')} already ${rep.same === 1 ? 'has' : 'have'} the same caption as the source`),
          h('span.k', 'Different now'), h('span', `${plural(rep.differs.length, 'photo')} now ${rep.differs.length === 1 ? 'has' : 'have'} a different caption: listed below, not changed`),
          rep.unmatched ? h('span.k', 'Not matched') : null, rep.unmatched ? h('span', `${n(rep.unmatched)} captions in the export belong to files that weren’t found in the import records (not imported, or deleted)`) : null),
        rep.restore.length ? h('details', { open: true }, h('summary', `Captions that would be restored${rep.restore.length > 300 ? ' (first 300)' : ''}`),
          h('div', { style: { maxHeight: '420px', overflow: 'auto' } }, h('table.tbl', h('tbody', restoreRows)))) : null,
        rep.differs.length ? h('details', h('summary', `Photos whose caption is different now${rep.differs.length > 300 ? ' (first 300)' : ''}: check these by hand`),
          h('p.muted.small', 'Someone may have typed a new caption over the old one (the old one wasn’t visible in the Info panel). Search for the file name and fix the caption by hand if the old one should come back.'),
          h('div', { style: { maxHeight: '420px', overflow: 'auto' } }, h('table.tbl', h('tbody', differRows)))) : null,
        h('div', restoreBtn));
    }

    const drawJob = (j) => {
      if (!j) return result.replaceChildren();
      if (j.running) {
        const p = j.progress || {};
        return busy(j.phase === 'takeout' ? `Reading the export… ${n(p.media)} files, ${n(p.sidecars)} Google details${p.zips ? ` in ${plural(p.zips, 'zip')}` : ''}`
          : j.phase === 'xmp' ? `Checking .xmp files… ${n(p.xmpDone)} of ${n(p.xmpTotal)}` : 'Checking…');
      }
      if (j.error) return result.replaceChildren(h('p.muted', `The check stopped: ${j.error}`));
      if (j.report) drawReport(j.report);
    };
    const poll = () => {
      clearInterval(scanTimer);
      scanTimer = setInterval(async () => { try { const r = await get('/api/admin/captions/scan'); drawJob(r.job); if (!r.job?.running) clearInterval(scanTimer); } catch {} }, 1500);
    };
    async function checkNas(takeout) {
      try {
        const r = await post('/api/admin/captions/scan', { path: pathIn.value.trim(), takeout, history: opts.history, xmp: takeout ? opts.xmp : false });
        drawJob(r.job); poll();
      } catch (e) { toastError(e); }
    }
    async function checkComputer(files) {
      busy('Reading the export…');
      try {
        const line = result.querySelector('span');
        const r = await readExport(files, (p) => { line.textContent = p.phase === 'listing' ? `Reading the export… ${n(p.media)} files` : `Reading Google’s details… ${n(p.done)} of ${n(p.total)}`; });
        const items = planImport(r.folders, { includeEdited: true, includeLiveVideos: true })
          .filter((m) => !m.skip && m.sidecar?.description).map((m) => ({ source: m.source, description: m.sidecar.description }));
        line.textContent = `Matching ${n(items.length)} captions…`;
        const all = { restore: [], differs: [], same: 0, unmatched: 0 };
        const seen = new Set();
        for (let i = 0; i === 0 || i < items.length; i += 2000) {
          const { report } = await post('/api/admin/captions/check', { items: items.slice(i, i + 2000), history: i === 0 && opts.history });
          for (const k of ['restore', 'differs']) for (const e of report[k]) if (!seen.has(e.photoId)) { seen.add(e.photoId); all[k].push(e); }
          all.same += report.same; all.unmatched += report.unmatched;
        }
        drawReport(all);
      } catch (e) { result.replaceChildren(h('p.muted', `Couldn’t read the export: ${e.message}`)); }
    }
    folderIn.addEventListener('change', () => { if (folderIn.files.length) checkComputer([...folderIn.files]); folderIn.value = ''; });
    zipIn.addEventListener('change', () => { if (zipIn.files.length) checkComputer([...zipIn.files]); zipIn.value = ''; });

    const panels = h('div');
    const nasPanel = h('div.stack',
      h('div.field', h('label', 'Folder with the Takeout files on the share'), pathIn),
      h('div.row', h('div.grow', h('b', 'Also check .xmp files beside the originals'), h('div.muted.small', 'Captions another app (or WebPhoto, before it rewrote them) saved next to each photo.')),
        switchEl(opts.xmp, (v) => { opts.xmp = v; })),
      h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } },
        h('button.btn.primary', { onClick: () => checkNas(true) }, icon('search'), 'Check (changes nothing)'),
        h('button.btn', { onClick: () => checkNas(false) }, 'Check caption history only')));
    const computerPanel = h('div.stack',
      h('p.muted.small', { style: { margin: 0 } }, 'Pick the same Takeout export you imported from: the folder, or all the zip parts. It is read here; only the captions are sent.'),
      h('div.row', { style: { flexWrap: 'wrap', gap: '8px' } },
        h('button.btn.primary', { onClick: () => folderIn.click() }, icon('folder'), 'Choose folder…'),
        h('button.btn', { onClick: () => zipIn.click() }, icon('file'), 'Choose .zip files…')));
    const seg = h('div.seg', [['nas', 'Export on the NAS'], ['computer', 'Export on this computer']].map(([k, l]) =>
      h('button', { class: where === k ? 'on' : '', onClick: (e) => { where = k; for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); drawPanels(); } }, l)));
    const drawPanels = () => panels.replaceChildren(where === 'nas' ? nasPanel : computerPanel);
    drawPanels();
    drawJob(job);
    if (job?.running) poll();
    return h('section.card.stack', { id: 'restore-captions' },
      h('div.row', icon('refresh'), h('h3.grow', 'Restore lost captions')),
      h('p.muted', { style: { margin: 0 } }, 'Brings back captions from your Google Takeout export (and from the caption history) on photos that have lost theirs. First it checks and shows what it would do; nothing changes until you press Restore. Only photos with no caption now get one back.'),
      h('div.field', h('label', 'Where is the export you imported from?'), seg),
      h('div.row', h('div.grow', h('b', 'Include captions cleared in WebPhoto'), h('div.muted.small', 'From the caption history (kept from this version on).')),
        switchEl(opts.history, (v) => { opts.history = v; })),
      panels, folderIn, zipIn, result);
  }

  /** Every Google Photos import, from either place, with how it ended. */
  async function recentImportsCard() {
    const n = (x) => (x || 0).toLocaleString();
    const STATE = {
      running: ['accent', 'Running'], finished: ['ok', 'Finished'], stopped: ['', 'Stopped'],
      failed: ['bad', 'Failed'], interrupted: ['bad', 'Interrupted'],
    };
    const wrap = h('div');
    const card = h('section.card.stack', h('div.row', icon('history'), h('h3.grow', 'Recent imports')), wrap);
    async function load() {
      let runs;
      try { ({ runs } = await get('/api/admin/imports')); } catch { return; }
      if (!runs.length) return wrap.replaceChildren(h('p.muted', { style: { margin: 0 } }, 'No Google Photos imports yet.'));
      wrap.replaceChildren(h('table.tbl', h('thead', h('tr', h('th', 'Started'), h('th', 'From'), h('th', 'Library'), h('th', 'Result'))),
        h('tbody', runs.map((r) => {
          const s = r.stats || {};
          const [cls, label] = STATE[r.state] || ['', r.state];
          const result = [
            `${n(s.imported)} new`,
            s.duplicates ? `${n(s.duplicates)} already in the library` : null,
            s.already ? `${n(s.already)} from a previous run` : null,
            s.failed ? `${n(s.failed)} failed` : null,
          ].filter(Boolean).join(' · ');
          const hint = r.state === 'interrupted'
            ? (r.kind === 'nas' ? 'The server restarted. Start the import again to continue.' : 'The browser tab closed or went to sleep. Pick the same export again to continue: files already imported are skipped.')
            : r.error || null;
          return h('tr',
            h('td.small', { title: new Date(r.startedAt).toLocaleString() }, relTime(r.startedAt)),
            h('td', h('div', r.kind === 'nas' ? 'NAS folder' : 'This computer'), h('div.muted.small.mono', r.label || '')),
            h('td', r.ownerName || '—'),
            h('td',
              h('div.row', { style: { gap: '8px', flexWrap: 'wrap' } }, h('span', { class: `badge ${cls}` }, label),
                h('span.small', s.total ? `${n(s.done)} of ${n(s.total)}` : ''), h('span.small.muted', result)),
              hint ? h('div.muted.small', hint) : null));
        }))));
      clearTimeout(runsTimer);
      if (runs.some((r) => r.state === 'running') && card.isConnected !== false) runsTimer = setTimeout(load, 5000);
    }
    await load();
    // An import starting or ending in this tab: show it straight away.
    let last = null;
    const off = onImportChange((c) => {
      const now = c ? `${c.key}:${c.running}` : '';
      if (last !== null && now !== last && card.isConnected) setTimeout(load, 600);
      last = now;
    });
    ctx.onCleanup(off);
    return card;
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

  async function securityTab() {
    const s = await get('/api/admin/security');
    const n = s.network;
    const p = n.proxy;
    const proxyWarn = !!p.detected && p.source !== 'env' && !(p.trusted || []).length;
    // One-click trust only for the proxy this page itself came through: anyone who can reach
    // the app's port directly can make their own address show up as "detected", but not this.
    const viaProxy = p.source !== 'env' && n.forwardedFor && n.peer && n.yourIp === n.peer ? n.peer : null;
    const policy = h('section.card',
      h('div.head', h('div.ico', icon('shield')), h('div.grow', h('h3', 'Require two-step verification'),
        h('p', 'Everyone must use an authenticator app or a passkey. People without one are asked to set it up when they next sign in, and can do nothing else until they have.'))),
      h('div.row', switchEl(s.require2fa, async (v) => {
        try { await put('/api/admin/security', { require2fa: v }); toast(v ? 'Two-step verification is now required' : 'Two-step verification is optional'); } catch (e) { toastError(e); }
        draw();
      }), h('span', s.require2fa ? 'Required for everyone' : 'Optional')),
      s.usersWithout2fa.length ? h('p.muted.small', { style: { marginBottom: 0 } }, `Not set up yet: ${s.usersWithout2fa.join(', ')}`) : null);

    const blocked = s.throttle.filter((t) => t.blockedUntil);
    const throttle = h('section.card', { style: { padding: '8px 8px 4px' } },
      h('div.row', { style: { padding: '10px 12px' } },
        h('div.grow', h('h3', { style: { margin: 0 } }, 'Failed sign-in attempts'),
          h('p.muted.small', { style: { margin: '4px 0 0' } }, `Last 24 hours. ${plural(blocked.length, 'source')} blocked right now. Blocks back off exponentially and clear after a success; browsers that signed in to an account before aren’t caught by account-wide blocks.`)),
        s.throttle.length ? h('button.btn.sm', { onClick: async () => { try { await del('/api/admin/security/throttle'); toast('All blocks cleared'); draw(); } catch (e) { toastError(e); } } }, 'Clear all') : null),
      s.throttle.length ? h('table.tbl',
        h('thead', h('tr', h('th', 'What'), h('th', 'Account'), h('th', 'From'), h('th', 'Failures'), h('th', 'Last'), h('th', 'Status'), h('th', ''))),
        h('tbody', s.throttle.map((t) => h('tr',
          h('td', t.label),
          h('td.mono', t.account || '—'),
          h('td.mono.small', t.source.replace(/^ip:/, '').replace(/^device:.*/, 'known device')),
          h('td', String(t.fails)),
          h('td.muted', { title: realDate(t.lastAt) }, relTime(t.lastAt)),
          h('td', t.blockedUntil ? h('span.badge.bad', { title: realDate(t.blockedUntil) }, `Blocked ${Math.max(1, Math.ceil((t.blockedUntil - Date.now()) / 60000))} min`) : h('span.badge', 'Watching')),
          h('td', { style: { textAlign: 'right' } }, h('button.btn.sm', { onClick: async () => { try { await del(`/api/admin/security/throttle/${t.key}`); draw(); } catch (e) { toastError(e); } } }, 'Unblock')))))) : h('p.muted', { style: { padding: '0 12px' } }, 'No failed attempts in the last 24 hours.'));

    const kv = (k, v, warn) => h('tr', h('td.muted', k), h('td.mono', { style: warn ? { color: 'var(--danger)' } : null }, v));
    const saveProxy = async (trusted) => {
      try {
        await put('/api/admin/security/proxy', { trusted });
        toast(trusted ? 'Proxy trusted. Reload to see your real IP.' : 'No proxy is trusted now');
        draw();
      } catch (e) { toastError(e); }
    };
    const trustedText = p.source === 'env' ? `${JSON.stringify(p.trusted)} (TRUST_PROXY)` : (p.trusted.length ? p.trusted.join(', ') : 'none');
    let proxyControls = null;
    if (p.source === 'env') {
      proxyControls = h('p.muted.small', { style: { marginBottom: 0 } }, 'Set by TRUST_PROXY in the environment. Remove it there to manage this here.');
    } else {
      const field = h('input.input', { value: p.trusted.join(', ') || viaProxy || '', placeholder: 'e.g. 172.18.0.5 or 172.18.0.0/16' });
      const otherSource = proxyWarn && p.detected.ip !== viaProxy;
      proxyControls = h('div', { style: { marginTop: '10px' } },
        viaProxy && !p.trusted.length ? h('div.banner', { style: { margin: '0 0 10px' } }, icon('shield'),
          h('span', `You opened this page through a proxy at ${viaProxy} that isn’t trusted, so every visitor looks like the proxy and shares one rate limit, and HTTPS visits aren’t recognised. If that’s your reverse proxy (e.g. Nginx Proxy Manager), trust it.`)) : null,
        otherSource ? h('div.banner', { style: { margin: '0 0 10px' } }, icon('shield'),
          h('span', `Requests with proxy headers arrived from ${p.detected.ip}. To trust your proxy, open this page through it (your HTTPS address) and trust it from there. `
            + `If ${p.detected.ip} isn’t your proxy, something is reaching the app’s port directly: close that port to the outside before trusting any proxy.`)) : null,
        h('div.field', h('label', 'Trusted proxies'), field),
        h('p.muted.small', 'Only the proxy’s own address. If its address can change (a Docker container), enter its network, e.g. 172.18.0.0/16. Don’t trust a proxy if the app’s port is also reachable directly from outside: anyone could then fake their IP.'),
        h('div.row', { style: { gap: '8px' } },
          viaProxy && !p.trusted.length ? h('button.btn.primary.sm', { onClick: () => saveProxy(viaProxy) }, icon('check'), `Trust ${viaProxy}`) : null,
          h('button.btn.sm', { onClick: () => saveProxy(field.value) }, 'Save'),
          p.trusted.length ? h('button.btn.sm', { onClick: () => saveProxy('') }, 'Stop trusting') : null));
    }
    const network = h('section.card',
      h('div.head', h('div.ico', icon('server')), h('div.grow', h('h3', 'Reverse proxy and HTTPS'),
        h('p', 'Behind a reverse proxy, trust it here so the server sees each visitor’s real IP (for rate limits and sign-in blocks) and knows when a visit used HTTPS. Secure cookies and HSTS then switch on by themselves for HTTPS visits.'))),
      h('table.tbl', h('tbody',
        kv('Your IP', n.yourIp || '—', proxyWarn),
        n.peer && n.peer !== n.yourIp ? kv('Via proxy', n.peer) : null,
        kv('X-Forwarded-For', n.forwardedFor || '(none)'),
        kv('Trusted proxies', trustedText, proxyWarn),
        kv('Protocol / host', `${n.protocol}://${n.host}`),
        kv('Secure cookies', n.cookieSecureForced ? 'always (COOKIE_SECURE)' : (n.cookieSecure ? 'on (HTTPS visit)' : 'off (plain HTTP visit)')),
        kv('Passkey RP ID', n.webauthnRpId || `(from the request: ${n.host})`))),
      proxyControls);

    const recent = h('section.card', { style: { padding: '6px 8px' } },
      h('h3', { style: { padding: '8px 12px 0' } }, 'Recent sign-in events'),
      s.recent.length ? h('table.tbl',
        h('thead', h('tr', h('th', 'When'), h('th', 'User'), h('th', 'Event'), h('th', 'Detail'), h('th', 'IP'))),
        h('tbody', s.recent.map((e) => h('tr',
          h('td.muted', { title: realDate(e.at), style: { whiteSpace: 'nowrap' } }, relTime(e.at)),
          h('td', e.user || '—'),
          h('td', h('span', { class: `badge ${/failed|blocked/.test(e.action) ? 'bad' : ''}` }, e.action)),
          h('td.small', e.detail || ''),
          h('td.mono', e.ip || ''))))) : h('p.muted', { style: { padding: '0 12px' } }, 'Nothing yet.'));
    body.replaceChildren(h('div.settings', { style: { maxWidth: 'none' } }, policy, throttle, network, recent));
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
