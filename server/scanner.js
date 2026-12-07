// Index photos that already exist on the NAS (in place, without moving them).
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, now } from './db.js';
import { resolveSafe, storageHealth } from './storage.js';
import { nudgeIndexer } from './smart.js';
import { ALL_EXT as EXT } from './media.js';
import { ingestFile } from './ingest.js';
let job = null;

export const scanStatus = () => job;

export function startScan({ relPath, ownerId, source = 'manual' }) {
  if (job?.running) throw Object.assign(new Error('A scan is already running'), { status: 409 });
  const absRoot = resolveSafe(relPath || '.');
  job = { running: true, source, path: relPath || '/', ownerId, found: 0, imported: 0, skipped: 0, failed: 0, startedAt: now(), finishedAt: null, error: null, current: null };
  const j = job;
  j.done = run(absRoot).catch((e) => { j.error = e.message; }).finally(() => { nudgeIndexer(); j.running = false; j.finishedAt = now(); j.current = null; });
  return job;
}

// ---- Watched folders -----------------------------------------------------------
// Folders on the NAS that phone-sync apps (PhotoSync, Syncthing, FolderSync…) write
// into are re-scanned on a schedule, so new photos show up without manual imports.
async function runWatchers() {
  if (job?.running || !storageHealth().online) return;
  const due = db.prepare('SELECT * FROM watch_folders WHERE last_run_at IS NULL OR last_run_at + interval_min * 60000 <= ? ORDER BY last_run_at').all(now());
  for (const w of due) {
    if (job?.running) return;
    let j;
    try { j = startScan({ relPath: w.path, ownerId: w.owner_id, source: 'watch' }); } catch { return; }
    await j.done;
    const result = j.error ? `Error: ${j.error}` : `${j.imported} new, ${j.skipped} already imported${j.failed ? `, ${j.failed} failed` : ''}`;
    db.prepare('UPDATE watch_folders SET last_run_at = ?, last_result = ? WHERE id = ?').run(now(), result, w.id);
  }
}
export function startWatchers() {
  setInterval(() => runWatchers().catch((e) => console.warn('[watch]', e.message)), 60000).unref();
}
export const runWatchFolder = (id) => db.prepare('UPDATE watch_folders SET last_run_at = NULL WHERE id = ?').run(id) && runWatchers();

async function* walk(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('@') || e.name === '#recycle') continue; // NAS system dirs
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full);
    else if (e.isFile() && EXT.has(path.extname(e.name).toLowerCase())) yield full;
  }
}

async function run(absRoot) {
  const storageRoot = resolveSafe('.');
  const exists = db.prepare('SELECT 1 FROM photos WHERE rel_path = ?');
  for await (const abs of walk(absRoot)) {
    job.found++;
    const rel = path.relative(storageRoot, abs).split(path.sep).join('/');
    job.current = rel;
    if (exists.get(rel)) { job.skipped++; continue; }
    try {
      const st = await fsp.stat(abs);
      const owner = db.prepare('SELECT id, username FROM users WHERE id = ?').get(job.ownerId);
      const { duplicate } = await ingestFile({ file: abs, owner, name: path.basename(abs), inPlace: rel, fallbackTime: Math.round(st.mtimeMs), size: st.size });
      if (duplicate) job.skipped++; else job.imported++;
    } catch {
      job.failed++;
    }
  }
}
