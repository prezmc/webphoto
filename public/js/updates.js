// "Update available" for administrators: a card in the sidebar, a dot on Admin,
// and the details in Admin → Overview. The server does the looking (server/updates.js).
import { h, icon } from './ui.js';
import { get, post } from './api.js';

const listeners = new Set();
let status = null, timer = null;

function set(u) { status = u; for (const fn of listeners) fn(u); return u; }
export const loadUpdate = async () => set((await get('/api/admin/update')).update);
export const checkUpdate = async () => set((await post('/api/admin/update/check')).update);

export const buildDate = (t) => new Date(t).toLocaleDateString();

/** Sidebar card. Dismissing hides it until a newer build comes out; the dot on Admin stays. */
export function updateIndicator(adminLink, open) {
  const key = 'wp.updateDismissed';
  const dot = h('span.nav-dot.hidden', { title: 'Update available' });
  adminLink.append(dot);
  const el = h('div.import-pill.hidden', { role: 'button', tabIndex: 0, title: 'See the update in Admin', onClick: open,
    onKeydown: (e) => { if (e.key === 'Enter' && e.target === el) open(); } });
  const draw = (u) => {
    dot.classList.toggle('hidden', !u?.available);
    let seen = null; try { seen = localStorage.getItem(key); } catch {}
    const show = !!u?.available && seen !== u.latest.builtAt;
    el.classList.toggle('hidden', !show);
    if (!show) return;
    el.replaceChildren(icon('download'),
      h('div.ip-body', h('div.ip-title', 'Update available'), h('div.ip-sub', u.rebuild ? 'System security updates' : `Build ${u.latest.commit} · ${buildDate(u.latest.builtAt)}`)),
      h('button.icon-btn.ip-close', { title: 'Dismiss', 'aria-label': 'Dismiss', onClick: (e) => { e.stopPropagation(); try { localStorage.setItem(key, u.latest.builtAt); } catch {} el.classList.add('hidden'); } }, icon('x')));
  };
  listeners.clear(); // the layout is rebuilt after signing in again
  listeners.add(draw);
  clearInterval(timer);
  const refresh = () => { if (el.isConnected) loadUpdate().catch(() => {}); };
  timer = setInterval(refresh, 3600000);
  setTimeout(refresh, 0);
  if (status) draw(status);
  return el;
}
