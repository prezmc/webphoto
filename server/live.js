// Live Photos: an iPhone Live Photo is a still (HEIC/JPEG) plus a ~3 second clip
// (MOV/MP4) with the same name. Once paired, the clip is hidden from the timeline
// and plays when the still is opened.
import path from 'node:path';
import { db } from './db.js';

const MAX_SECONDS = 6;                   // Live Photo clips are ~1.5–3 s
const MAX_APART = 14 * 3600 * 1000;      // same name, taken within this (allows for time-zone differences)

const stem = (name) => path.basename(name || '', path.extname(name || '')).toLowerCase();

/** Pair a newly added photo or video with its other half, if it is part of a Live Photo. */
export function pairLive(row) {
  if (!row) return null;
  const s = stem(row.filename);
  if (!s) return null;
  let still, clip;
  if (row.media_type === 'video') {
    if (!(row.duration > 0 && row.duration <= MAX_SECONDS) || row.live_photo_id) return null;
    clip = row;
    // Never pair across the locked folder: a locked half must not come out with an unlocked one.
    still = closest(db.prepare(`SELECT * FROM photos WHERE owner_id = ? AND media_type = 'image' AND live_video_id IS NULL
      AND deleted_at IS NULL AND locked = ? AND lower(filename) LIKE ? ESCAPE '\\'`).all(row.owner_id, row.locked ? 1 : 0, `${escape(s)}.%`), row);
  } else {
    if (row.live_video_id) return null;
    still = row;
    clip = closest(db.prepare(`SELECT * FROM photos WHERE owner_id = ? AND media_type = 'video' AND live_photo_id IS NULL
      AND deleted_at IS NULL AND locked = ? AND duration > 0 AND duration <= ? AND lower(filename) LIKE ? ESCAPE '\\'`).all(row.owner_id, row.locked ? 1 : 0, MAX_SECONDS, `${escape(s)}.%`), row);
  }
  if (!still || !clip) return null;
  link(still, clip);
  return { still: still.id, clip: clip.id };
}

const escape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
function closest(rows, to) {
  let best = null;
  for (const r of rows) {
    if (stem(r.filename) !== stem(to.filename)) continue;
    const d = Math.abs(r.taken_at - to.taken_at);
    if (d <= MAX_APART && (!best || d < best.d)) best = { r, d };
  }
  return best?.r || null;
}

function link(still, clip) {
  db.transaction(() => {
    db.prepare('UPDATE photos SET live_video_id = ? WHERE id = ?').run(clip.id, still.id);
    db.prepare('UPDATE photos SET live_photo_id = ?, locked = ?, deleted_at = NULL WHERE id = ?').run(still.id, still.locked, clip.id);
    // The clip belongs with the still: move any album membership over to it.
    db.prepare(`INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_by, added_at, position)
      SELECT album_id, ?, added_by, added_at, position FROM album_photos WHERE photo_id = ?`).run(still.id, clip.id);
    db.prepare('DELETE FROM album_photos WHERE photo_id = ?').run(clip.id);
    db.prepare('UPDATE albums SET cover_photo_id = ? WHERE cover_photo_id = ?').run(still.id, clip.id);
  })();
}

/** Pair Live Photos already in the library (runs at startup; cheap). */
export function pairExisting() {
  const clips = db.prepare(`SELECT * FROM photos WHERE media_type = 'video' AND live_photo_id IS NULL AND deleted_at IS NULL
    AND duration > 0 AND duration <= ?`).all(MAX_SECONDS);
  let n = 0;
  for (const c of clips) if (pairLive(c)) n++;
  if (n) console.log(`[live] paired ${n} Live Photo${n === 1 ? '' : 's'}`);
  return n;
}

/** Ids of the hidden clips belonging to these stills (so trash/lock/delete move them together). */
export function clipsOf(ids) {
  if (!ids.length) return [];
  const q = db.prepare('SELECT id FROM photos WHERE live_photo_id = ?');
  return ids.flatMap((id) => q.all(id).map((r) => r.id));
}
