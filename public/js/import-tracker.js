// App-wide view of a Google Photos import, so its progress stays visible on every page
// (sidebar) and the Admin page can pick it up again after you navigate away.
//   browser: an import from this computer, run by this tab (takeout-upload.js reports in).
//   nas:     the server's import from a folder on the NAS, polled while it runs.
import { get } from './api.js';

const listeners = new Set();
let browser = null, nas = null, nasTimer = null;
const dismissed = new Set();

/** What to show: a running import first, then the last one to finish until it's dismissed. */
export function currentImport() {
  if (browser?.running) return browser;
  if (nas?.running) return nas;
  const done = [browser, nas].filter((x) => x && !x.running && !dismissed.has(x.key)).sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  return done[0] || null;
}

function emit() { const c = currentImport(); for (const fn of listeners) fn(c); }

export function onImportChange(fn) { listeners.add(fn); fn(currentImport()); return () => listeners.delete(fn); }

/** From takeout-upload.js: { running, done, total, imported, failed, finishedAt, stopped } or null. */
export function reportBrowserImport(s) {
  browser = s && { ...s, kind: 'computer', key: `computer:${s.startedAt}` };
  emit();
}

export function dismissImport() { const c = currentImport(); if (c && !c.running) { dismissed.add(c.key); emit(); } }

/** Check the NAS job now, and keep checking while it runs. Admins only. */
export async function watchNasImport() {
  clearTimeout(nasTimer);
  let job = null;
  try { ({ job } = await get('/api/admin/takeout')); } catch { return; }
  const was = nas;
  nas = job && {
    kind: 'nas', key: `nas:${job.startedAt}`, running: job.running, phase: job.phase,
    done: job.processed, total: job.media, imported: job.imported, failed: job.failed,
    finishedAt: job.finishedAt, stopped: job.cancelled, error: job.error,
  };
  // A job that ended before this page loaded is old news: only announce ones we saw run.
  if (nas && !nas.running && !was?.running) dismissed.add(nas.key);
  emit();
  if (nas?.running) nasTimer = setTimeout(watchNasImport, 3000);
}
