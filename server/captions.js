// Caption (photo description) history: every change made through the app is kept, so a
// caption that was overwritten or cleared by mistake can be found and put back.
import { db, now } from './db.js';

db.exec(`CREATE TABLE IF NOT EXISTS caption_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  user_id INTEGER,
  old_value TEXT,
  new_value TEXT,
  source TEXT              -- 'edit' (viewer/API) or 'repair' (restored by the caption repair)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_caption_history_photo ON caption_history(photo_id, at)');

/** Captions compare by their text: null, '' and whitespace are all "no caption". */
export const capNorm = (v) => (v == null ? '' : String(v)).trim();

export function recordCaption(photoId, userId, oldValue, newValue, source) {
  db.prepare('INSERT INTO caption_history (photo_id, at, user_id, old_value, new_value, source) VALUES (?, ?, ?, ?, ?, ?)')
    .run(photoId, now(), userId ?? null, oldValue ?? null, newValue ?? null, source);
}
