import { h, icon, toast, toastError, openModal, relTime, confirmDialog, promptDialog, copyText, plural, realDate } from '../ui.js';
import { get, post, patch, del } from '../api.js';

function card(ic, title, sub, ...body) {
  return h('section.card', h('div.head', h('div.ico', icon(ic)), h('div.grow', h('h3', title), sub ? h('p', sub) : null)), ...body);
}

export async function settingsView(ctx, app) {
  const wrap = h('div.settings');
  ctx.content.append(h('div.page-head', h('div.grow', h('h1', 'Settings'), h('p', 'Your account, security and preferences.'))), wrap);

  // Profile
  const name = h('input.input', { value: ctx.user.displayName });
  wrap.append(card('user', 'Profile', `Signed in as @${ctx.user.username}${ctx.user.role === 'admin' ? ' · Administrator' : ''}`,
    h('div.row', h('div.field.grow', h('label', 'Display name'), name)),
    h('div', h('button.btn', { onClick: async () => {
      try { const r = await patch('/api/auth/me', { displayName: name.value }); app.setUser(r.user); toast('Profile updated'); } catch (e) { toastError(e); }
    } }, 'Save'))));

  // Appearance
  const theme = localStorage.getItem('wp.theme') || 'system';
  const seg = h('div.seg', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([k, l]) =>
    h('button', { class: theme === k ? 'on' : '', onClick: (e) => { app.setTheme(k); for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); } }, l)));
  wrap.append(card('sun', 'Appearance', 'Choose how WebPhoto looks.', h('div', seg)));

  // Password
  const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
  const nw = h('input.input', { type: 'password', autocomplete: 'new-password' });
  const nw2 = h('input.input', { type: 'password', autocomplete: 'new-password' });
  wrap.append(card('key', 'Password', 'Changing your password signs out your other devices.',
    h('div.field', h('label', 'Current password'), cur),
    h('div.grid-2', h('div.field', h('label', 'New password'), nw), h('div.field', h('label', 'Confirm new password'), nw2)),
    h('div', h('button.btn', { onClick: async () => {
      if (nw.value !== nw2.value) return toast('New passwords do not match', { type: 'error' });
      try { await post('/api/auth/me/password', { current: cur.value, next: nw.value }); cur.value = nw.value = nw2.value = ''; toast('Password changed'); loadSessions(); } catch (e) { toastError(e); }
    } }, 'Change password'))));

  // 2FA
  const tfaBody = h('div');
  const drawTfa = () => {
    tfaBody.replaceChildren(ctx.user.totpEnabled
      ? h('div.row', h('span.badge.ok', icon('check'), 'Enabled'), h('div.spacer'), h('button.btn', { onClick: disableTfa }, 'Turn off'))
      : h('div.row', h('span.badge', 'Off'), h('div.spacer'), h('button.btn.primary', { onClick: setupTfa }, icon('shield'), 'Set up')));
  };
  async function setupTfa() {
    let data;
    try { data = await post('/api/auth/me/totp/setup'); } catch (e) { return toastError(e); }
    const code = h('input.input', { inputMode: 'numeric', placeholder: '123456', maxLength: 6, style: { maxWidth: '160px', letterSpacing: '.2em', fontSize: '18px' } });
    openModal({
      title: 'Set up two-step verification',
      body: h('div.stack',
        h('p.muted', { style: { margin: 0 } }, 'Scan this QR code with an authenticator app (1Password, Google Authenticator, Authy…), then enter the 6-digit code.'),
        h('div', { style: { display: 'grid', placeItems: 'center', padding: '8px' } }, h('img', { src: data.qr, width: 200, height: 200, style: { borderRadius: '12px', background: '#fff', padding: '6px' } })),
        h('div.muted.small', 'Or enter this key manually:'),
        h('div.mono', { style: { wordBreak: 'break-all', padding: '10px', background: 'var(--surface-2)', borderRadius: '10px' } }, data.secret),
        h('div.field', h('label', 'Verification code'), code)),
      actions: [{ label: 'Cancel' }, { label: 'Verify & enable', primary: true, onClick: async () => {
        await post('/api/auth/me/totp/enable', { code: code.value.trim() });
        ctx.user.totpEnabled = true; app.setUser(ctx.user); drawTfa();
        toast('Two-step verification is on');
      } }],
    });
  }
  async function disableTfa() {
    const pw = h('input.input', { type: 'password', placeholder: 'Your password' });
    openModal({
      title: 'Turn off two-step verification?',
      body: h('div.stack', h('p.muted', { style: { margin: 0 } }, 'Confirm with your password.'), pw),
      actions: [{ label: 'Cancel' }, { label: 'Turn off', danger: true, onClick: async () => {
        await post('/api/auth/me/totp/disable', { password: pw.value });
        ctx.user.totpEnabled = false; app.setUser(ctx.user); drawTfa();
        toast('Two-step verification turned off');
      } }],
    });
  }
  drawTfa();
  wrap.append(card('shield', 'Two-step verification', 'Require a code from your authenticator app when signing in.', tfaBody));

  // Sessions
  const sessBody = h('div');
  async function loadSessions() {
    try {
      const { sessions } = await get('/api/auth/me/sessions');
      sessBody.replaceChildren(h('table.tbl', h('thead', h('tr', h('th', 'Device'), h('th', 'IP'), h('th', 'Last active'), h('th', ''))),
        h('tbody', sessions.map((s) => h('tr',
          h('td', h('div', { style: { maxWidth: '360px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: s.userAgent }, describeUA(s.userAgent)), s.current ? h('span.badge.accent', 'This device') : null),
          h('td.mono', s.ip || '—'),
          h('td.muted', relTime(s.lastSeenAt)),
          h('td', { style: { textAlign: 'right' } }, s.current ? null : h('button.btn.sm', { onClick: async () => {
            if (!(await confirmDialog({ title: 'Sign out this device?', message: describeUA(s.userAgent), confirmLabel: 'Sign out' }))) return;
            try { await del(`/api/auth/me/sessions/${s.id}`); loadSessions(); } catch (e) { toastError(e); }
          } }, 'Sign out')))))));
    } catch (e) { toastError(e); }
  }
  wrap.append(card('monitor', 'Active sessions', 'Devices currently signed in to your account.', sessBody));
  loadSessions();

  // Tags
  const tagBody = h('div');
  async function loadTags() {
    try {
      const { tags } = await get('/api/tags');
      if (!tags.length) return tagBody.replaceChildren(h('p.muted', { style: { margin: 0 } }, 'No tags yet. Select photos and choose the tag button, or add tags in a photo’s info panel.'));
      tagBody.replaceChildren(h('table.tbl', h('tbody', tags.map((t) => h('tr',
        h('td', h('a', { href: `/search?tag=${t.id}`, 'data-link': '' }, `#${t.name}`)),
        h('td.muted', plural(t.count, 'photo')),
        h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
          h('button.btn.sm', { onClick: async () => {
            const name = await promptDialog({ title: 'Rename tag', label: 'Name (an existing tag’s name merges the two)', value: t.name, confirmLabel: 'Rename' });
            if (!name || name === t.name) return;
            try { const r = await patch(`/api/tags/${t.id}`, { name }); toast(r.merged ? `Merged into #${name}` : 'Tag renamed'); loadTags(); } catch (e) { toastError(e); }
          } }, 'Rename'), ' ',
          h('button.btn.sm', { onClick: async () => {
            if (!(await confirmDialog({ title: `Delete #${t.name}?`, message: `The tag is removed from ${plural(t.count, 'photo')}. The photos are not deleted.`, confirmLabel: 'Delete tag', danger: true }))) return;
            try { await del(`/api/tags/${t.id}`); loadTags(); } catch (e) { toastError(e); }
          } }, 'Delete')))))));
    } catch (e) { toastError(e); }
  }
  wrap.append(card('tag', 'Tags', 'Your own labels for photos. Search and filter by them.', tagBody));
  loadTags();

  // API keys
  const keyBody = h('div');
  async function loadKeys() {
    try {
      const { keys } = await get('/api/keys');
      keyBody.replaceChildren(
        keys.length ? h('table.tbl', h('thead', h('tr', h('th', 'Name'), h('th', 'Access'), h('th', 'Last used'), h('th', ''))),
          h('tbody', keys.map((k) => h('tr',
            h('td', h('div', k.name), h('div.muted.small.mono', `${k.prefix}…`)),
            h('td', h('span.badge', k.scope === 'full' ? 'Read & write' : 'Read only'), k.expiresAt ? h('div.muted.small', `${k.expiresAt < Date.now() ? 'Expired' : 'Expires'} ${realDate(k.expiresAt)}`) : null),
            h('td.muted', k.lastUsedAt ? relTime(k.lastUsedAt) : 'Never'),
            h('td', { style: { textAlign: 'right' } }, h('button.btn.sm', { onClick: async () => {
              if (!(await confirmDialog({ title: `Revoke “${k.name}”?`, message: 'Anything using this key stops working straight away.', confirmLabel: 'Revoke', danger: true }))) return;
              try { await del(`/api/keys/${k.id}`); loadKeys(); } catch (e) { toastError(e); }
            } }, 'Revoke')))))) : h('p.muted', { style: { marginTop: 0 } }, 'No API keys.'),
        h('div', { style: { marginTop: '12px' } }, h('button.btn', { onClick: newKey }, icon('plus'), 'New API key')));
    } catch (e) { toastError(e); }
  }
  function newKey() {
    const name = h('input.input', { placeholder: 'e.g. Home Assistant, backup script' });
    let scope = 'read';
    const seg = h('div.seg', [['read', 'Read only'], ['full', 'Read & write']].map(([k, l]) =>
      h('button', { class: k === scope ? 'on' : '', onClick: (e) => { scope = k; for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); } }, l)));
    const exp = h('select.input', [['', 'Never expires'], ['30', '30 days'], ['90', '90 days'], ['365', '1 year']].map(([v, l]) => h('option', { value: v }, l)));
    openModal({
      title: 'New API key',
      body: h('div.stack',
        h('div.field', h('label', 'Name'), name),
        h('div.field', h('label', 'Access'), seg),
        h('div.field', h('label', 'Expiry'), exp),
        h('p.muted.small', { style: { margin: 0 } }, 'Keys act as you, but can’t reach the locked folder, administration or account settings. Read-only keys can browse and download, not change anything.')),
      actions: [{ label: 'Cancel' }, { label: 'Create key', primary: true, onClick: async () => {
        const r = await post('/api/keys', { name: name.value, scope, expiresDays: exp.value || undefined });
        loadKeys();
        showKey(r.key);
      } }],
    });
  }
  function showKey(key) {
    openModal({
      title: 'Copy your API key',
      body: h('div.stack',
        h('p.muted', { style: { margin: 0 } }, 'This is the only time the key is shown. Send it in an Authorization header:'),
        h('div.mono', { style: { wordBreak: 'break-all', padding: '10px', background: 'var(--surface-2)', borderRadius: '10px' } }, key),
        h('div.mono.small.muted', { style: { wordBreak: 'break-all' } }, `curl -H "Authorization: Bearer ${key.slice(0, 10)}…" ${location.origin}/api/photos?limit=10`)),
      actions: [{ label: 'Copy key', primary: true, onClick: async () => { await copyText(key); toast('Copied'); } }, { label: 'Done' }],
    });
  }
  wrap.append(card('key', 'API keys', 'Let scripts and other apps use your library through the API.', keyBody));
  loadKeys();
}

function describeUA(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl/i.test(ua) ? 'curl' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
