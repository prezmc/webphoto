// Background pre-generation of viewer-size ("preview") images.
//
// Thumbnails are rendered at upload time; the larger preview the viewer opens is
// normally rendered on first view. This worker renders previews ahead of time, at
// low priority, so opening a photo is an instant cache hit:
//   • new uploads/imports and freshly edited photos go to the front of the line;
//   • then the existing library is back-filled, newest first;
//   • it only runs while no interactive render is active or waiting;
//   • it stops filling once the disk cache is PREWARM_MAX_PERCENT full, so it never
//     evicts thumbnails or previews people are actually looking at.
import { config } from './config.js';
import { db } from './db.js';
import { getDerivative, renderQueue, disk, cacheKey } from './cache.js';
import { storageHealth } from './storage.js';

const pending = new Set();      // ids queued by uploads/edits (insertion order = priority)
let cursor = null;              // back-fill position: rowid of the last photo examined
let backfillDone = false;
let running = false;
let timer = null;
let done = 0, failed = 0;

const roomLeft = () => disk.bytes < disk.max * (config.prewarmMaxPercent / 100);
const idle = () => { const s = renderQueue.stats(); return s.active === 0 && s.queued === 0; };

const getPhoto = db.prepare('SELECT * FROM photos WHERE id = ? AND deleted_at IS NULL');
const nextBatch = db.prepare(`SELECT rowid AS _rowid, * FROM photos
  WHERE deleted_at IS NULL AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT 200`);

/** Queue a photo (after upload or edit). Safe to call for any photo, any number of times. */
export function prewarm(id) {
  if (!config.prewarmPreviews) return;
  pending.delete(id);
  pending.add(id);
  schedule(2000);
}

let dueAt = 0;
function schedule(ms) {
  if (!config.prewarmPreviews || running) return;
  if (timer && dueAt <= Date.now() + ms) return;   // already due sooner
  clearTimeout(timer);
  dueAt = Date.now() + ms;
  timer = setTimeout(() => { timer = null; tick(); }, ms);
  timer.unref?.();
}

/** Next photo whose preview isn't cached yet, or null when there's nothing to do. */
function nextPhoto() {
  while (pending.size) {
    const id = pending.values().next().value;
    pending.delete(id);
    const p = getPhoto.get(id);
    if (p && !disk.index.has(cacheKey(p, 'preview'))) return p;
  }
  while (!backfillDone) {
    const rows = nextBatch.all(cursor, cursor);
    if (!rows.length) { backfillDone = true; break; }
    for (const row of rows) {
      cursor = row._rowid;
      if (!disk.index.has(cacheKey(row, 'preview'))) return row;
    }
  }
  return null;
}

async function tick() {
  if (running) return;
  running = true;
  try {
    while (true) {
      if (!storageHealth().online) return schedule(60000);
      if (!roomLeft()) return schedule(300000);   // re-check later; eviction may free room
      if (!idle()) return schedule(1500);
      const p = nextPhoto();
      if (!p) return;                               // all caught up; new uploads restart it
      try {
        await getDerivative(p, 'preview');
        done++;
      } catch (e) {
        failed++;
        if (e.status !== 503) console.warn(`[prewarm] ${p.id}: ${e.message}`);
      }
      // Yield between photos so request handling always gets the event loop.
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    running = false;
  }
}

/** Start back-filling previews for the existing library (called once at startup). */
export function startPrewarm() {
  if (!config.prewarmPreviews) return;
  schedule(30000);
}

/** Back-fill again from the newest photo, e.g. after the cache was cleared. */
export function restartPrewarm() {
  cursor = null;
  backfillDone = false;
  schedule(5000);
}

export function prewarmStats() {
  return {
    enabled: config.prewarmPreviews,
    pending: pending.size,
    backfilling: config.prewarmPreviews && !backfillDone,
    paused: config.prewarmPreviews && !roomLeft() ? 'cache-full' : null,
    done, failed,
  };
}
