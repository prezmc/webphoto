import { h } from '../ui.js';
import { post } from '../api.js';

export function authView(root, app, { setup, onDone }) {
  const err = h('div.form-error');
  const username = h('input.input', { name: 'username', autocomplete: 'username', placeholder: 'Username', required: true });
  const display = h('input.input', { name: 'displayName', placeholder: 'Your name' });
  const password = h('input.input', { type: 'password', name: 'password', autocomplete: setup ? 'new-password' : 'current-password', placeholder: 'Password', required: true });
  const totp = h('input.input', { inputMode: 'numeric', autocomplete: 'one-time-code', placeholder: '6-digit code', maxLength: 6 });
  const totpField = h('div.field.hidden', h('label', 'Authentication code'), totp);
  const btn = h('button.btn.primary', { type: 'submit' }, setup ? 'Create admin account' : 'Sign in');

  const form = h('form', {
    onSubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      try {
        const body = { username: username.value.trim(), password: password.value };
        let r;
        if (setup) r = await post('/api/auth/setup', { ...body, displayName: display.value.trim() });
        else r = await post('/api/auth/login', { ...body, totp: totp.value.trim() || undefined });
        onDone(r.user);
      } catch (x) {
        err.textContent = x.message;
        if (x.data?.needTotp) { totpField.classList.remove('hidden'); totp.focus(); }
      } finally { btn.disabled = false; }
    },
  },
  setup ? h('div.field', h('label', 'Name'), display) : null,
  h('div.field', h('label', 'Username'), username),
  h('div.field', h('label', 'Password'), password),
  setup ? h('div.muted.small', 'At least 8 characters.') : null,
  totpField, err, btn);

  root.append(h('div.auth-wrap', h('div.auth-card',
    h('div.logo'),
    h('h1', setup ? `Welcome to ${app.appName}` : app.appName),
    h('p.sub', setup ? 'Create the administrator account to get started.' : 'Sign in to your photo library'),
    form,
    !setup ? h('p.muted.small', { style: { textAlign: 'center', marginTop: '22px', marginBottom: 0 } }, h('a', { href: '/explore', 'data-link': '' }, 'Browse public galleries →')) : null)));
  setTimeout(() => (setup ? display : username).focus(), 50);
}
