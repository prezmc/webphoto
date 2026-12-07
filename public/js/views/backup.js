// Backup: from this device (deduplicated), automatic phone backup over WebDAV,
// and photos shared into the installed app (PWA share target).
import { h, icon, toast, toastError, plural, relTime, confirmDialog, copyText, openModal } from '../ui.js';
import { get, post, del } from '../api.js';
import { enqueue, EXT_RE, ACCEPT_ATTR } from '../components/upload.js';
import { withPassword } from '../security.js';

function card(ic, title, sub, ...body) {
  return h('section.card', h('div.head', h('div.ico', icon(ic)), h('div.grow', h('h3', title), sub ? h('p', sub) : null)), ...body);
}

async function sha256(file) {
  const buf = await file.arrayBuffer();
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash files locally, ask the server which it already has, upload the rest. */
async function backupFiles(files, statusEl) {
  const media = files.filter((f) => EXT_RE.test(f.name));
  if (!media.length) { statusEl.textContent = 'No photos or videos found.'; return; }
  const toUpload = [];
  const known = new Set();
  const canHash = !!crypto.subtle;
  for (let i = 0; i < media.length; i += 50) {
    const chunk = media.slice(i, i + 50);
    statusEl.textContent = `Checking ${Math.min(i + 50, media.length).toLocaleString()} of ${plural(media.length, 'file')}…`;
    // Very large files are sent anyway (the server de-duplicates them too).
    const hashes = await Promise.all(chunk.map((f) => (canHash && f.size < 400 * 1024 * 1024 ? sha256(f).catch(() => null) : null)));
    const ask = hashes.filter(Boolean);
    const { existing } = ask.length ? await post('/api/photos/exists', { hashes: ask }) : { existing: [] };
    for (const x of existing) known.add(x);
    chunk.forEach((f, j) => { if (!hashes[j] || !known.has(hashes[j])) toUpload.push(f); });
  }
  const skipped = media.length - toUpload.length;
  statusEl.textContent = toUpload.length
    ? `Uploading ${plural(toUpload.length, 'new item')}${skipped ? ` (${skipped.toLocaleString()} already backed up)` : ''}…`
    : `Everything is already backed up (${plural(media.length, 'item')}).`;
  if (toUpload.length) enqueue(toUpload);
  localStorage.setItem('wp.lastBackup', String(Date.now()));
}

export async function backupView(ctx) {
  const wrap = h('div.settings');
  ctx.content.append(h('div.page-head', h('div.grow', h('h1', 'Backup'), h('p', 'Get photos and videos from your phone and computer into WebPhoto.'))), wrap);

  // ---- This device ----
  const status = h('p.muted', { style: { margin: '10px 0 0' } });
  const last = localStorage.getItem('wp.lastBackup');
  if (last) status.textContent = `Last backup from this device: ${relTime(+last)}`;
  const pick = (dir) => {
    const input = h('input', { type: 'file', multiple: true, accept: dir ? undefined : ACCEPT_ATTR });
    if (dir) input.webkitdirectory = true;
    input.addEventListener('change', () => backupFiles([...input.files], status).catch(toastError));
    input.click();
  };
  wrap.append(card('upload', 'Back up from this device',
    'Pick photos, or a whole folder (like DCIM or your camera roll export). Anything already in your library is skipped.',
    h('div.row', { style: { flexWrap: 'wrap' } },
      h('button.btn.primary', { onClick: () => pick(false) }, icon('image'), 'Choose photos & videos'),
      'webkitdirectory' in HTMLInputElement.prototype ? h('button.btn', { onClick: () => pick(true) }, icon('folder'), 'Choose a folder') : null),
    status));

  // ---- Shared into the installed app (Android share sheet) ----
  if (new URLSearchParams(location.search).get('shared') === '1') receiveShared(status);

  // ---- Automatic phone backup (WebDAV) ----
  const davUrl = `${location.origin}/dav/`;
  const pwList = h('div');
  async function loadPasswords() {
    try {
      const { appPasswords } = await get('/api/auth/me/app-passwords');
      pwList.replaceChildren(appPasswords.length ? h('table.tbl', h('thead', h('tr', h('th', 'Device'), h('th', 'Created'), h('th', 'Last used'), h('th', ''))),
        h('tbody', appPasswords.map((a) => h('tr',
          h('td', icon('phone'), ' ', a.name),
          h('td.muted', relTime(a.createdAt)),
          h('td.muted', a.lastUsedAt ? `${relTime(a.lastUsedAt)}${a.lastIp ? ` · ${a.lastIp}` : ''}` : 'Never'),
          h('td', { style: { textAlign: 'right' } }, h('button.btn.sm', { onClick: async () => {
            if (!(await confirmDialog({ title: `Revoke “${a.name}”?`, message: 'That device will stop backing up until you give it a new app password.', confirmLabel: 'Revoke', danger: true }))) return;
            try { await del(`/api/auth/me/app-passwords/${a.id}`); loadPasswords(); } catch (e) { toastError(e); }
          } }, 'Revoke')))))) : h('p.muted', 'No devices yet.'));
    } catch (e) { toastError(e); }
  }
  async function newPassword() {
    const name = h('input.input', { placeholder: 'e.g. Alex’s iPhone' });
    openModal({
      title: 'Add a phone',
      body: h('div.field', h('label', 'Device name'), name),
      actions: [{ label: 'Cancel' }, { label: 'Create app password', primary: true, onClick: async () => {
        const r = await withPassword((x) => post('/api/auth/me/app-passwords', { name: name.value, ...x }));
        if (!r) return;
        loadPasswords();
        setTimeout(() => showCredentials(r), 50);
      } }],
    });
  }
  function showCredentials(r) {
    const row = (k, v) => h('div.cred', h('span.k', k), h('code', v), h('button.icon-btn.sm', { title: 'Copy', onClick: () => copyText(v) }, icon('link')));
    openModal({
      title: `App password for ${r.name}`, size: 'wide',
      body: h('div.stack',
        h('p.muted', { style: { margin: 0 } }, 'Enter these in your backup app. The password is shown only once — it works only for backup, not for signing in.'),
        row('Server (WebDAV)', davUrl), row('Username', r.username), row('Password', r.password)),
      actions: [{ label: 'Done', primary: true }],
    });
  }
  const host = location.host;
  wrap.append(card('phone', 'Automatic phone backup',
    'Phone apps that back up to WebDAV upload new photos and videos automatically, in the background — full originals, including HEIC and RAW.',
    h('div.steps',
      h('div.step', h('b', '1'), h('div', 'Create an app password for the phone below.')),
      h('div.step', h('b', '2'), h('div', 'Install a WebDAV backup app — for example ', h('b', 'PhotoSync'), ' (iPhone & Android), ', h('b', 'FolderSync'), ' or ', h('b', 'Autosync'), ' (Android).')),
      h('div.step', h('b', '3'), h('div', 'Add a WebDAV target: server ', h('code', host), ', path ', h('code', '/dav/'), location.protocol === 'https:' ? ', SSL on' : '', ', your username and the app password. Turn on auto-transfer.'))),
    location.protocol !== 'https:' ? h('div.banner.info', { style: { margin: '12px 0 0' } }, icon('shield'), h('span', 'For backup outside your home network, put WebPhoto behind HTTPS (a reverse proxy) — see the README.')) : null,
    h('div.row', { style: { margin: '14px 0 10px' } }, h('div.label.grow', 'Devices'), h('button.btn.primary.sm', { onClick: newPassword }, icon('plus'), 'Add phone')),
    pwList));
  loadPasswords();

  // ---- NAS sync ----
  wrap.append(card('server', 'Sync straight to the NAS',
    'Already use Syncthing, PhotoSync-to-SMB or your NAS vendor’s photo app? Point it at a folder on the share and WebPhoto imports new files from it on a schedule.',
    ctx.user.role === 'admin'
      ? h('a.btn', { href: '/admin#watch', 'data-link': '' }, icon('folder'), 'Set up auto-import folders')
      : h('p.muted', { style: { margin: 0 } }, 'Ask an administrator to add an auto-import folder for you.')));

  // ---- Install ----
  wrap.append(card('download', 'Install WebPhoto on your phone',
    'Open WebPhoto in your phone’s browser and choose “Add to Home Screen” (iPhone: Share menu; Android: ⋮ menu). On Android you can then share photos from any app straight to WebPhoto.'));
}

async function receiveShared(status) {
  try {
    const cache = await caches.open('wp-share');
    const keys = await cache.keys();
    const files = [];
    for (const req of keys) {
      const res = await cache.match(req);
      const blob = await res.blob();
      const name = decodeURIComponent(res.headers.get('x-name') || 'shared');
      files.push(new File([blob], name, { type: blob.type, lastModified: +res.headers.get('x-modified') || Date.now() }));
      await cache.delete(req);
    }
    history.replaceState(null, '', '/backup');
    if (!files.length) return;
    // Any website could post a form here, so never add shared files without asking.
    const ok = await confirmDialog({ title: `Back up ${plural(files.length, 'shared item')}?`, message: files.slice(0, 5).map((f) => f.name).join(', ') + (files.length > 5 ? '…' : ''), confirmLabel: 'Back up' });
    if (ok) await backupFiles(files, status);
  } catch (e) { toastError(e); }
}
