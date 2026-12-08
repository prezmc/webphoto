// Put back captions that were lost (e.g. wiped by the viewer bug fixed in this release).
//
// Sources, all read-only until an admin applies the result:
//   - the Google Takeout export the photos were imported from: each file's Google caption,
//     matched to the photo through takeout_files (the import's record of every source file);
//   - caption_history: a caption that was cleared through the app since history was kept;
//   - .xmp sidecars beside the originals (another app's, or ours if not yet rewritten).
// A caption is only ever restored to a photo that has NO caption now. Photos whose caption
// now differs from the source are listed for a person to look at, never changed.
import { db } from './db.js';
import { resolveSafe, storageHealth } from './storage.js';
import { readSidecar } from './xmp.js';
import { takeoutCaptions } from './takeout.js';
import { capNorm, recordCaption } from './captions.js';

/** "imports/takeout-001.zip:Takeout/Google Photos/Trip/a.jpg", "upload:My Takeout 2/Google Photos/Trip/a.jpg"
 *  → "takeout/google photos/trip/a.jpg": where the file sits inside the export, wherever the export was. */
export function exportKey(source) {
  let s = String(source).replace(/^upload:/, '');
  const z = s.search(/\.zip:/i);
  if (z >= 0) s = s.slice(z + 5);
  const parts = s.split('/');
  const i = parts.findIndex((p) => /^takeout(\s*[-_ ]?\(?\d+\)?)?$/i.test(p));
  return (i >= 0 ? ['Takeout', ...parts.slice(i + 1)] : parts).join('/').toLocaleLowerCase('en');
}

let keyIndex = null; // exportKey → Set(photo_id), built once per check
function photosForSource(source) {
  const exact = db.prepare('SELECT DISTINCT photo_id FROM takeout_files WHERE source = ? AND photo_id IS NOT NULL').all(source).map((r) => r.photo_id);
  if (exact.length) return exact;
  // The export may have been moved or re-picked from elsewhere: match by its place inside the export.
  if (!keyIndex) {
    keyIndex = new Map();
    for (const r of db.prepare('SELECT source, photo_id FROM takeout_files WHERE photo_id IS NOT NULL').iterate()) {
      const k = exportKey(r.source);
      (keyIndex.get(k) || keyIndex.set(k, new Set()).get(k)).add(r.photo_id);
    }
  }
  const ids = keyIndex.get(exportKey(source));
  return ids?.size === 1 ? [...ids] : []; // ambiguous: don't guess
}

const photoRow = (id) => db.prepare('SELECT id, filename, taken_at, description, deleted_at FROM photos WHERE id = ?').get(id);
const brief = (p) => ({ photoId: p.id, filename: p.filename, takenAt: p.taken_at });

/** An empty report; add() files each (photo, caption, where from) under restore / differs / same. */
export function newReport() {
  const seen = new Map(); // photoId → entry already filed
  const rep = { restore: [], differs: [], same: 0, unmatched: 0, ambiguous: 0, checked: 0 };
  rep.add = (photoId, caption, from) => {
    const c = String(caption || '').trim().slice(0, 2000);
    if (!c) return;
    const p = photoRow(photoId);
    if (!p || p.deleted_at) return;
    const prior = seen.get(photoId);
    if (prior) {
      // The same photo again (album copies). Different captions from different sources: list it for a person.
      if (prior.caption !== c && prior.list === 'restore') { prior.alternatives = [...new Set([...(prior.alternatives || []), c])]; }
      return;
    }
    const now = capNorm(p.description);
    if (!now) { const e = { ...brief(p), caption: c, from, list: 'restore' }; rep.restore.push(e); seen.set(photoId, e); }
    else if (now === c) { rep.same++; seen.set(photoId, { caption: c, list: 'same' }); }
    else { const e = { ...brief(p), current: p.description, caption: c, from, list: 'differs' }; rep.differs.push(e); seen.set(photoId, e); }
  };
  return rep;
}
export const finishReport = (rep) => {
  const out = { ...rep, add: undefined };
  for (const l of [out.restore, out.differs]) for (const e of l) delete e.list;
  return out;
};

/** Takeout items [{ source, description }] (sources as takeout_files keeps them) into the report. */
export function addTakeoutItems(rep, items, from = 'Google Takeout') {
  keyIndex = null;
  for (const it of items) {
    if (!it?.description) continue;
    rep.checked++;
    const ids = photosForSource(it.source);
    if (!ids.length) { rep.unmatched++; continue; }
    for (const id of ids) rep.add(id, it.description, from);
  }
}

/** Captions cleared through the app (caption_history) on photos that still have none. */
export function addHistory(rep) {
  const rows = db.prepare(`SELECT h.photo_id, h.old_value FROM caption_history h
    JOIN (SELECT photo_id, MAX(id) AS id FROM caption_history GROUP BY photo_id) last ON last.id = h.id
    WHERE (h.new_value IS NULL OR TRIM(h.new_value) = '') AND h.old_value IS NOT NULL AND TRIM(h.old_value) != ''`).all();
  for (const r of rows) { rep.checked++; rep.add(r.photo_id, r.old_value, 'Caption history'); }
}

/** .xmp sidecars beside the originals of photos that have no caption now. */
export async function addXmpSidecars(rep, progress = {}) {
  const rows = db.prepare(`SELECT id, rel_path FROM photos WHERE deleted_at IS NULL AND rel_path IS NOT NULL
    AND (description IS NULL OR TRIM(description) = '')`).all();
  progress.xmpTotal = rows.length; progress.xmpDone = 0;
  for (const p of rows) {
    progress.xmpDone++;
    let x = null;
    try { x = await readSidecar(resolveSafe(p.rel_path)); } catch {}
    if (x?.description) { rep.checked++; rep.add(p.id, x.description, '.xmp sidecar'); }
  }
}

// ---- The NAS scan runs in the background (a big export takes a while to read) ----
let job = null;
export const repairStatus = () => job && { ...job, report: job.report && finishReport(job.report) };
export function startRepairScan({ path, takeout = true, history = true, xmp = true }) {
  if (job?.running) throw Object.assign(new Error('A caption check is already running'), { status: 409 });
  if ((takeout || xmp) && !storageHealth().online) throw Object.assign(new Error('Photo storage (NAS) is offline'), { status: 409 });
  const j = job = { running: true, phase: 'starting', path: takeout ? path || '/' : null, progress: {}, report: null, error: null, startedAt: Date.now(), finishedAt: null };
  (async () => {
    const rep = newReport();
    if (history) { j.phase = 'history'; addHistory(rep); }
    if (takeout) {
      j.phase = 'takeout';
      const items = await takeoutCaptions(path, j.progress);
      j.phase = 'matching';
      addTakeoutItems(rep, items);
    }
    if (xmp) { j.phase = 'xmp'; await addXmpSidecars(rep, j.progress); }
    j.report = rep;
  })().catch((e) => { j.error = e.message; }).finally(() => { j.running = false; j.phase = 'done'; j.finishedAt = Date.now(); });
  return repairStatus();
}

/** Restore [{ photoId, caption }]: only to photos with no caption at this moment. */
export function restoreCaptions(items, userId) {
  const out = { restored: 0, skipped: 0 };
  const update = db.prepare('UPDATE photos SET description = ? WHERE id = ?');
  db.transaction(() => {
    for (const it of items) {
      const c = String(it?.caption || '').trim().slice(0, 2000);
      const p = it && photoRow(String(it.photoId || ''));
      if (!c || !p || p.deleted_at || capNorm(p.description)) { out.skipped++; continue; }
      update.run(c, p.id);
      recordCaption(p.id, userId, p.description ?? null, c, 'repair');
      out.restored++;
    }
  })();
  return out;
}
