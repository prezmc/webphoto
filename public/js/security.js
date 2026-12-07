// Sign-in security UI shared by Settings and the "set up two-step verification" screen:
// authenticator app, recovery codes and passkeys.
import { h, icon, toast, toastError, openModal, relTime, confirmDialog, promptDialog, copyText, realDate } from './ui.js';
import { get, post, patch, del } from './api.js';

const webauthn = () => import('/vendor/webauthn/index.js');
/** replaceChildren that skips null/false (which the DOM would print as text). */
export const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));

const isIpHost = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');

/** Can this page use passkeys? { ok, reason } — browsers only allow WebAuthn in secure contexts. */
export function passkeySupport() {
  const host = location.hostname;
  if (!window.PublicKeyCredential) return { ok: false, reason: 'This browser doesn’t support passkeys.' };
  if (!window.isSecureContext) {
    return {
      ok: false,
      reason: `Passkeys need a secure connection. This page is open over plain HTTP at ${host}, so the browser turns them off. `
        + 'Use HTTPS (for example through Nginx Proxy Manager), or open http://localhost on the server itself.',
    };
  }
  if (isIpHost(host)) return { ok: false, reason: `Passkeys are tied to a site name, not an IP address (${host}). Open this site by its host name.` };
  return { ok: true };
}

/**
 * Runs fn(extraBody); if the server wants you to confirm it's you (password, plus a code or a
 * passkey when two-step sign-in is on), asks and retries once.
 */
export async function withPassword(fn) {
  try { return await fn({}); } catch (e) {
    if (!e.data?.needPassword) throw e;
    const extra = await askConfirm(e);
    if (extra == null) return null;
    return fn(extra);
  }
}
function askConfirm(e) {
  const { needCode, passkey } = e.data;
  return new Promise((resolve) => {
    let value = null;
    const pw = h('input.input', { type: 'password', autocomplete: 'current-password', placeholder: 'Your password' });
    const code = needCode ? h('input.input', { autocomplete: 'one-time-code', placeholder: 'Code from your app, or a recovery code' }) : null;
    const submit = () => { value = { password: pw.value, ...(code ? { code: code.value.trim() } : {}) }; };
    const support = passkeySupport();
    const pkBtn = passkey && support.ok ? h('button.btn', { type: 'button', onClick: async () => {
      pkBtn.disabled = true;
      try {
        const { options } = await post('/api/auth/me/reauth/passkey/options');
        const { startAuthentication } = await webauthn();
        const response = await startAuthentication({ optionsJSON: options });
        await post('/api/auth/me/reauth/passkey', { response });
        value = {};
        m.close();
      } catch (x) { if (x.name !== 'NotAllowedError') toastError(x); } finally { pkBtn.disabled = false; }
    } }, icon('key'), 'Use a passkey instead') : null;
    const m = openModal({
      title: 'Confirm it’s you',
      body: h('div.stack',
        h('p.muted', { style: { margin: 0 } }, needCode || passkey
          ? 'For your security, confirm with your password and a code from your authenticator app (or a recovery code).'
          : 'For your security, enter your password to change sign-in settings.'),
        pw, code, pkBtn),
      actions: [{ label: 'Cancel' }, { label: 'Continue', primary: true, onClick: submit }],
      onClose: () => resolve(value),
    });
    for (const el of [pw, code]) el?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { submit(); m.close(); } });
  });
}

export function showRecoveryCodes(codes, { first = false } = {}) {
  const text = `${document.title || 'WebPhoto'} recovery codes\nEach code works once.\n\n${codes.join('\n')}\n`;
  openModal({
    title: first ? 'Save your recovery codes' : 'New recovery codes',
    closeOnBackdrop: false,
    body: h('div.stack',
      h('p.muted', { style: { margin: 0 } }, first
        ? 'If you lose your phone or passkeys, each of these codes signs you in once. Keep them somewhere safe, like a password manager. This is the only time they’re shown.'
        : 'Your old codes no longer work. Keep these somewhere safe; this is the only time they’re shown.'),
      h('div.mono', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '6px 18px', padding: '14px', background: 'var(--surface-2)', borderRadius: '10px', fontSize: '15px' } },
        codes.map((c) => h('div', c)))),
    actions: [
      { label: 'Download', onClick: () => {
        const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: 'webphoto-recovery-codes.txt' });
        document.body.append(a); a.click(); a.remove();
        return false;
      } },
      { label: 'Copy', onClick: async () => { await copyText(codes.join('\n')); toast('Copied'); return false; } },
      { label: 'I’ve saved them', primary: true },
    ],
  });
}

/**
 * The two-step verification cards. onChange(user) is called with the updated user after
 * anything that changes whether two-step sign-in is on.
 */
export function securityCards(ctx, app, card, { onChange } = {}) {
  const user = () => ctx.user;
  const changed = (u) => { if (u) { Object.assign(ctx.user, u); app.setUser(ctx.user); } draw(); onChange?.(ctx.user); };

  // ---- Two-step verification: authenticator app + recovery codes ----
  const tfaBody = h('div.stack');
  const pkBody = h('div');
  const draw = () => {
    const u = user();
    fill(tfaBody,
      h('div.row',
        h('div.grow', h('div', h('strong', 'Authenticator app')), h('div.muted.small', 'Codes from 1Password, Google Authenticator, Authy…')),
        u.totpEnabled ? h('span.badge.ok', icon('check'), 'On') : h('span.badge', 'Off'),
        u.totpEnabled ? h('button.btn.sm', { onClick: disableTotp }, 'Turn off') : h('button.btn.sm.primary', { onClick: setupTotp }, 'Set up')),
      u.mfaEnabled ? h('div.row',
        h('div.grow', h('div', h('strong', 'Recovery codes')), h('div.muted.small', `${u.recoveryCodesLeft} of 10 left. Each signs you in once if your phone and passkeys are out of reach.`)),
        u.recoveryCodesLeft <= 3 ? h('span.badge', { style: { color: 'var(--danger)' } }, 'Running low') : null,
        h('button.btn.sm', { onClick: regenerate }, 'Get new codes')) : null,
      h('p.muted.small', { style: { margin: 0 } }, u.mfaEnabled
        ? 'Two-step verification is on: signing in with your password also needs a code, a passkey or a recovery code.'
        : 'Two-step verification is off. Set up an authenticator app or add a passkey to turn it on.'));
  };

  async function setupTotp() {
    let data;
    try { data = await withPassword((x) => post('/api/auth/me/totp/setup', x)); } catch (e) { return toastError(e); }
    if (!data) return;
    const code = h('input.input', { inputMode: 'numeric', autocomplete: 'one-time-code', placeholder: '123456', maxLength: 6, style: { maxWidth: '160px', letterSpacing: '.2em', fontSize: '18px' } });
    openModal({
      title: 'Set up an authenticator app',
      body: h('div.stack',
        h('p.muted', { style: { margin: 0 } }, 'Scan this QR code with an authenticator app (1Password, Google Authenticator, Authy…), then enter the 6-digit code it shows.'),
        h('div', { style: { display: 'grid', placeItems: 'center', padding: '8px' } }, h('img', { src: data.qr, width: 200, height: 200, alt: 'QR code', style: { borderRadius: '12px', background: '#fff', padding: '6px' } })),
        h('div.muted.small', 'Or enter this key manually:'),
        h('div.mono', { style: { wordBreak: 'break-all', padding: '10px', background: 'var(--surface-2)', borderRadius: '10px' } }, data.secret),
        h('div.field', h('label', 'Verification code'), code)),
      actions: [{ label: 'Cancel' }, { label: 'Verify & turn on', primary: true, onClick: async () => {
        const r = await post('/api/auth/me/totp/enable', { code: code.value.trim() });
        changed(r.user);
        toast('Two-step verification is on');
        if (r.recoveryCodes) showRecoveryCodes(r.recoveryCodes, { first: true });
      } }],
    });
  }
  function disableTotp() {
    const pw = h('input.input', { type: 'password', autocomplete: 'current-password', placeholder: 'Your password' });
    openModal({
      title: 'Turn off the authenticator app?',
      body: h('div.stack', h('p.muted', { style: { margin: 0 } }, user().passkeys
        ? 'You’ll still need a passkey (or a recovery code) to sign in with your password. Confirm with your password.'
        : 'Signing in will only need your password. Confirm with your password.'), pw),
      actions: [{ label: 'Cancel' }, { label: 'Turn off', danger: true, onClick: async () => {
        const r = await post('/api/auth/me/totp/disable', { password: pw.value });
        changed(r.user);
        toast('Authenticator app turned off');
      } }],
    });
  }
  async function regenerate() {
    if (!(await confirmDialog({ title: 'Get new recovery codes?', message: 'Your current recovery codes stop working.', confirmLabel: 'Get new codes' }))) return;
    try {
      const r = await withPassword((x) => post('/api/auth/me/recovery-codes', x));
      if (!r) return;
      changed(r.user);
      showRecoveryCodes(r.recoveryCodes);
    } catch (e) { toastError(e); }
  }

  // ---- Passkeys ----
  async function loadPasskeys() {
    const support = passkeySupport();
    let list = [];
    try { list = (await get('/api/auth/me/passkeys')).passkeys; } catch (e) { toastError(e); }
    fill(pkBody,
      list.length ? h('table.tbl', h('thead', h('tr', h('th', 'Name'), h('th', 'Added'), h('th', 'Last used'), h('th', ''))),
        h('tbody', list.map((p) => h('tr',
          h('td', h('div', p.name), h('div.muted.small', p.rpId !== location.hostname ? `For ${p.rpId}` : p.synced ? 'Synced passkey' : 'On one device')),
          h('td.muted', realDate(p.createdAt)),
          h('td.muted', p.lastUsedAt ? relTime(p.lastUsedAt) : 'Never'),
          h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
            h('button.btn.sm', { onClick: async () => {
              const name = await promptDialog({ title: 'Rename passkey', value: p.name, confirmLabel: 'Rename' });
              if (!name || name === p.name) return;
              try { await patch(`/api/auth/me/passkeys/${p.id}`, { name }); loadPasskeys(); } catch (e) { toastError(e); }
            } }, 'Rename'), ' ',
            h('button.btn.sm', { onClick: () => removePasskey(p) }, 'Remove')))))) : h('p.muted', { style: { marginTop: 0 } }, 'No passkeys yet.'),
      support.ok ? null : h('div.notice', { style: { margin: '12px 0 0', padding: '10px 12px', borderRadius: '10px', background: 'var(--surface-2)' } }, icon('info'), ' ', support.reason),
      h('div', { style: { marginTop: '12px' } }, h('button.btn', { disabled: !support.ok, onClick: addPasskey }, icon('plus'), 'Add a passkey')));
  }
  async function addPasskey() {
    try {
      const opts = await withPassword((x) => post('/api/auth/me/passkeys/options', x));
      if (!opts) return;
      const { startRegistration } = await webauthn();
      let response;
      try { response = await startRegistration({ optionsJSON: opts.options }); } catch (e) {
        if (e.name === 'NotAllowedError' || e.code === 'ERROR_CEREMONY_ABORTED') return; // cancelled
        if (e.name === 'InvalidStateError' || e.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return toast('This device already has a passkey for your account', { type: 'error' });
        throw e;
      }
      const name = await promptDialog({ title: 'Name this passkey', label: 'So you can tell your passkeys apart', placeholder: 'e.g. iPhone, YubiKey, work laptop', confirmLabel: 'Save' });
      const r = await post('/api/auth/me/passkeys', { response, name: name || '' });
      changed(r.user);
      loadPasskeys();
      toast('Passkey added');
      if (r.recoveryCodes) showRecoveryCodes(r.recoveryCodes, { first: true });
    } catch (e) { toastError(e); }
  }
  async function removePasskey(p) {
    const last = user().passkeys === 1 && !user().totpEnabled;
    if (!(await confirmDialog({ title: `Remove “${p.name}”?`, message: last ? 'This is your last two-step method: signing in will only need your password.' : 'You won’t be able to sign in with it any more.', confirmLabel: 'Remove', danger: true }))) return;
    try {
      const r = await withPassword((x) => del(`/api/auth/me/passkeys/${p.id}`, x));
      if (!r) return;
      // Tell the password manager the passkey is gone, where supported.
      try {
        if (window.PublicKeyCredential?.signalUnknownCredential) await PublicKeyCredential.signalUnknownCredential({ rpId: p.rpId, credentialId: r.credentialId });
      } catch {}
      changed(r.user);
      loadPasskeys();
      toast('Passkey removed');
    } catch (e) { toastError(e); }
  }

  draw();
  loadPasskeys();
  return [
    card('shield', 'Two-step verification', 'Ask for a second proof after your password, so a leaked password isn’t enough.', tfaBody),
    card('key', 'Passkeys', 'Sign in with your fingerprint, face or device PIN instead of a password. A passkey also counts as your second step.', pkBody),
  ];
}
