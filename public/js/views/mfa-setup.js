// Shown after sign-in when an administrator requires two-step verification and this
// account hasn't set it up: nothing else is reachable until it has.
import { h, icon } from '../ui.js';
import { post } from '../api.js';
import { securityCards } from '../security.js';
import { card } from './settings.js';

export function mfaSetupView(root, app, { onDone }) {
  const ctx = { user: app.user };
  const cont = h('button.btn.primary', { disabled: true, onClick: () => onDone() }, 'Continue to your photos');
  const update = (u) => {
    cont.disabled = !u.mfaEnabled;
    if (u.mfaEnabled) app.user.mfaSetupRequired = false;
  };
  const signOut = h('button.btn', { onClick: async () => { try { await post('/api/auth/logout'); } catch {} location.href = '/login'; } }, icon('logout'), 'Sign out');
  root.append(h('div.auth-wrap', h('div.settings', { style: { width: 'min(720px, 100%)' } },
    h('div.page-head', h('div.grow',
      h('h1', 'Set up two-step verification'),
      h('p', 'Your administrator requires a second step when you sign in. Set up an authenticator app or add a passkey to continue.'))),
    ...securityCards(ctx, app, card, { onChange: update }),
    h('div.row', signOut, h('div.spacer'), cont))));
  update(ctx.user);
}
