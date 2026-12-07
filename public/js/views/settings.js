import { h, icon, toast, toastError, openModal, relTime, confirmDialog, promptDialog, copyText, plural, realDate } from '../ui.js';
import { get, post, patch, put, del } from '../api.js';
import { securityCards, withPassword } from '../security.js';
import { THEMES, themeById, prefetchLook } from '../themes.js';

export function card(ic, title, sub, ...body) {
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

  // Appearance: theme (saved to the account) and light/dark mode (this device).
  wrap.append(card('sun', 'Appearance', 'Your theme follows you to every device. Light or dark is set per device.', appearance(app)));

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

  // Two-step verification + passkeys
  wrap.append(...securityCards(ctx, app, card));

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
            h('td', h('span.badge', k.scope === 'full' ? 'Read & write' : k.scope === 'sites' ? 'Website plugin' : 'Read only'), k.expiresAt ? h('div.muted.small', `${k.expiresAt < Date.now() ? 'Expired' : 'Expires'} ${realDate(k.expiresAt)}`) : null),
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
    const seg = h('div.seg', [['read', 'Read only'], ['full', 'Read & write'], ['sites', 'Website plugin']].map(([k, l]) =>
      h('button', { class: k === scope ? 'on' : '', onClick: (e) => { scope = k; for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); } }, l)));
    const exp = h('select.input', [['', 'Never expires'], ['30', '30 days'], ['90', '90 days'], ['365', '1 year']].map(([v, l]) => h('option', { value: v }, l)));
    openModal({
      title: 'New API key',
      body: h('div.stack',
        h('div.field', h('label', 'Name'), name),
        h('div.field', h('label', 'Access'), seg),
        h('div.field', h('label', 'Expiry'), exp),
        h('p.muted.small', { style: { margin: 0 } }, 'Keys act as you, but can’t reach the locked folder, administration or account settings. Read-only keys can browse and download, not change anything. Website plugin keys (for the WordPress plugin) can only list albums you already share by link or publicly — nothing else, so a hacked website can’t see the rest of your library.')),
      actions: [{ label: 'Cancel' }, { label: 'Create key', primary: true, onClick: async () => {
        const r = await withPassword((x) => post('/api/keys', { name: name.value, scope, expiresDays: exp.value || undefined, ...x }));
        if (!r) return;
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

const SAMPLE = ['#e9a66b, #7a4b6e', '#9cc5e8, #3d5f86', '#f1d38a, #c06a3e', '#8fb8a0, #2f4f45', '#d7c3e6, #6b5b95', '#f3b5a5, #a5525a'];

/** A small drawing of the app in a theme: sidebar, title and a few photos. */
export function themePreview(t, dark) {
  const c = dark ? t.dark : t.light;
  const r = `${t.radius}px`;
  return h('div.tp-art', { style: { background: c.bg, color: c.text, borderColor: c.line }, 'aria-hidden': 'true' },
    h('div.tp-side', { style: { background: c.side, borderColor: c.line, width: t.rail ? '14%' : '26%' } },
      h('i', { style: { background: c.accent, width: t.rail ? '60%' : '46%' } }),
      ...[0, 1, 2, 3].map((i) => h('b', { style: { background: i === 0 ? c.accent : c.muted, opacity: i === 0 ? 0.9 : 0.35, width: t.rail ? '60%' : `${70 - i * 9}%` } }))),
    h('div.tp-main',
      h('div.tp-title', { style: { fontFamily: t.font, fontWeight: t.weight } }, 'Summer'),
      h('div.tp-grid', { style: { gap: `${t.gap}px` } },
        SAMPLE.map((g, i) => h('span', { style: { background: `linear-gradient(160deg, ${g})`, borderRadius: r, gridColumn: i === 0 ? 'span 2' : null } })))));
}

function appearance(app) {
  const isDark = () => document.documentElement.dataset.theme === 'dark';
  const picker = h('div.theme-picker', { role: 'radiogroup', 'aria-label': 'Theme' });
  const note = h('div.muted.small');
  let busy = false;
  const draw = () => {
    const cur = app.look();
    picker.replaceChildren(...THEMES.map((t) => h('button.theme-opt', {
      type: 'button', role: 'radio', 'aria-checked': String(cur === t.id), class: cur === t.id ? 'on' : '',
      onMouseenter: () => prefetchLook(t.id), onFocus: () => prefetchLook(t.id),
      onClick: () => choose(t.id),
    }, themePreview(t, isDark()),
    h('div.tp-text', h('b', t.name, t.id === app.defaultTheme ? h('span.badge', 'Site default') : null), h('span', t.blurb)))));
    note.replaceChildren(...[app.user.theme
      ? h('span', 'You picked this theme. ', h('a', { href: '#', onClick: (e) => { e.preventDefault(); choose(null); } }, `Use the site default (${themeById(app.defaultTheme).name})`))
      : h('span', 'You’re using the site default.')].filter(Boolean));
  };
  async function choose(id) {
    if (busy || (id ?? null) === (app.user.theme ?? null)) return;
    busy = true;
    try {
      const r = await put('/api/auth/me/theme', { theme: id });
      app.defaultTheme = r.defaultTheme;
      app.setUser(r.user);
      draw();
    } catch (e) { toastError(e); } finally { busy = false; }
  }
  const mode = localStorage.getItem('wp.theme') || 'system';
  const seg = h('div.seg', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([k, l]) =>
    h('button', { class: mode === k ? 'on' : '', onClick: (e) => { app.setTheme(k); for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); draw(); } }, l)));
  draw();
  return h('div.stack', { style: { gap: '18px' } }, picker, note, h('div.row', { style: { flexWrap: 'wrap' } }, h('span.label', { style: { minWidth: '90px' } }, 'Mode'), seg));
}

function describeUA(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl/i.test(ua) ? 'curl' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
