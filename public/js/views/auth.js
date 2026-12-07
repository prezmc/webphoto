import { h, icon } from '../ui.js';
import { post } from '../api.js';
import { passkeySupport, fill } from '../security.js';

const webauthn = () => import('/vendor/webauthn/index.js');

export function authView(root, app, { setup, onDone }) {
  const err = h('div.form-error');
  const card = h('div.auth-card');
  root.append(h('div.auth-wrap', card));

  const header = (sub) => [h('div.logo'), h('h1', setup ? `Welcome to ${app.appName}` : app.appName), h('p.sub', sub)];
  const footer = () => (!setup ? h('p.muted.small', { style: { textAlign: 'center', marginTop: '22px', marginBottom: 0 } }, h('a', { href: '/', 'data-link': '' }, '← Public galleries')) : null);
  const showError = (x) => {
    err.textContent = x.message;
    if (x.data?.restart) setTimeout(passwordStep, 1200);
  };

  // Passkey sign-in (passwordless with no ticket, or as the second step with one).
  async function passkeySignIn(ticket, btn) {
    err.textContent = '';
    if (btn) btn.disabled = true;
    try {
      const { options } = await post('/api/auth/passkey/options', ticket ? { ticket } : {});
      const { startAuthentication } = await webauthn();
      let response;
      try { response = await startAuthentication({ optionsJSON: options }); } catch (e) {
        if (e.name === 'NotAllowedError' || e.code === 'ERROR_CEREMONY_ABORTED') { err.textContent = 'Passkey sign-in was cancelled.'; return; }
        throw e;
      }
      const r = await post('/api/auth/passkey/verify', { response, ticket });
      onDone(r.user);
    } catch (x) { showError(x); } finally { if (btn) btn.disabled = false; }
  }

  // ---- Step 1: username + password (or a passkey) ----
  function passwordStep() {
    err.textContent = '';
    const username = h('input.input', { name: 'username', autocomplete: setup ? 'username' : 'username webauthn', placeholder: 'Username', required: true });
    const display = h('input.input', { name: 'displayName', placeholder: 'Your name' });
    const password = h('input.input', { type: 'password', name: 'password', autocomplete: setup ? 'new-password' : 'current-password', placeholder: 'Password', required: true });
    const btn = h('button.btn.primary', { type: 'submit' }, setup ? 'Create admin account' : 'Sign in');
    const form = h('form', {
      onSubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        btn.disabled = true;
        try {
          const body = { username: username.value.trim(), password: password.value };
          if (setup) return onDone((await post('/api/auth/setup', { ...body, displayName: display.value.trim() })).user);
          const r = await post('/api/auth/login', body);
          if (r.mfaRequired) return secondStep(r);
          onDone(r.user);
        } catch (x) { showError(x); } finally { btn.disabled = false; }
      },
    },
    setup ? h('div.field', h('label', 'Name'), display) : null,
    h('div.field', h('label', 'Username'), username),
    h('div.field', h('label', 'Password'), password),
    setup ? h('div.muted.small', 'At least 8 characters.') : null,
    err, btn);

    let passkeyArea = null;
    if (!setup) {
      const support = passkeySupport();
      const pkBtn = h('button.btn', { type: 'button', style: { width: '100%' }, disabled: !support.ok, onClick: () => passkeySignIn(null, pkBtn) }, icon('key'), 'Sign in with a passkey');
      passkeyArea = h('div', { style: { marginTop: '14px' } },
        h('div.muted.small', { style: { textAlign: 'center', margin: '0 0 10px' } }, 'or'),
        pkBtn,
        support.ok ? null : h('p.muted.small', { style: { marginBottom: 0 } }, support.reason));
    }
    fill(card, ...header(setup ? 'Create the administrator account to get started.' : 'Sign in to your photo library'), form, passkeyArea, footer());
    setTimeout(() => (setup ? display : username).focus(), 50);
  }

  // ---- Step 2: code from the authenticator app, a passkey, or a recovery code ----
  function secondStep({ ticket, methods }, mode = methods.totp ? 'totp' : methods.passkey ? 'passkey' : 'recovery') {
    err.textContent = '';
    const support = passkeySupport();
    const btn = h('button.btn.primary', { type: 'submit' }, 'Verify');
    const input = mode === 'totp'
      ? h('input.input', { inputMode: 'numeric', autocomplete: 'one-time-code', placeholder: '123456', maxLength: 6, style: { letterSpacing: '.2em', fontSize: '18px' } })
      : h('input.input', { autocomplete: 'off', autocapitalize: 'off', spellcheck: false, placeholder: 'xxxx-xxxx-xxxx' });
    const form = mode === 'passkey' ? null : h('form', {
      onSubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        btn.disabled = true;
        try {
          const r = await post('/api/auth/login/mfa', { ticket, [mode === 'totp' ? 'code' : 'recoveryCode']: input.value.trim() });
          onDone(r.user);
        } catch (x) { showError(x); input.select(); } finally { btn.disabled = false; }
      },
    },
    h('div.field', h('label', mode === 'totp' ? 'Code from your authenticator app' : 'Recovery code'), input), err, btn);

    const pkBtn = h('button.btn.primary', { type: 'button', style: { width: '100%' }, disabled: !support.ok, onClick: () => passkeySignIn(ticket, pkBtn) }, icon('key'), 'Use your passkey');
    const other = [];
    if (mode !== 'totp' && methods.totp) other.push(h('a', { href: '#', onClick: (e) => { e.preventDefault(); secondStep({ ticket, methods }, 'totp'); } }, 'Use your authenticator app'));
    if (mode !== 'passkey' && methods.passkey) other.push(h('a', { href: '#', onClick: (e) => { e.preventDefault(); secondStep({ ticket, methods }, 'passkey'); } }, 'Use a passkey'));
    if (mode !== 'recovery' && methods.recovery) other.push(h('a', { href: '#', onClick: (e) => { e.preventDefault(); secondStep({ ticket, methods }, 'recovery'); } }, 'Use a recovery code'));
    other.push(h('a', { href: '#', onClick: (e) => { e.preventDefault(); passwordStep(); } }, 'Start over'));

    fill(card, 
      ...header('Two-step verification'),
      h('p.muted', { style: { marginTop: 0 } }, mode === 'totp' ? 'Enter the 6-digit code from your authenticator app.'
        : mode === 'passkey' ? 'Confirm it’s you with your passkey.' : 'Enter one of the recovery codes you saved. Each code works once.'),
      mode === 'passkey' ? h('div', pkBtn, support.ok ? null : h('p.muted.small', support.reason), err) : form,
      h('div.stack.small', { style: { marginTop: '18px', gap: '6px', textAlign: 'center' } }, other),
      footer());
    // Safari only starts a passkey prompt from a click, so wait for the button.
    setTimeout(() => (mode === 'passkey' ? pkBtn : input).focus(), 50);
  }

  passwordStep();
}
