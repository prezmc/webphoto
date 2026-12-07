// One shared household library: every user sees and edits every photo, album, tag and
// person. Shared things are owned by a hidden system account (LIB) that nobody can sign
// in as; photos.uploaded_by and albums.created_by remember who added them. The only
// per-person photos are those in someone's locked folder: they're owned by that person
// (owner_id = their id, locked = 1) and move back to LIB when unlocked.
//
// Libraries from before this (one per user) are merged into the shared one once, at start.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { db, now, getSetting, setSetting } from './db.js';

const addColumn = (table, col, def) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
};
addColumn('photos', 'uploaded_by', 'INTEGER');
addColumn('albums', 'created_by', 'INTEGER');

/** The system account that owns the shared library ("~" can't appear in real usernames). */
function libraryUser() {
  const saved = +getSetting('library_user_id') || 0;
  if (saved && db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'library'").get(saved)) return saved;
  const existing = db.prepare("SELECT id FROM users WHERE username = '~library'").get();
  const id = existing ? existing.id : Number(db.prepare(`INSERT INTO users (username, display_name, password_hash, role, disabled, created_at)
    VALUES ('~library', 'Shared library', ?, 'library', 1, ?)`).run(bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10), now()).lastInsertRowid);
  setSetting('library_user_id', String(id));
  return id;
}

export const LIB = libraryUser();

/** May this user see and change this photo? Shared photos: everyone; locked ones: their owner. */
export const canEdit = (p, user) => !!p && (p.owner_id === LIB || p.owner_id === user.id);

/** SQL for "visible to this user": the shared library plus their own (locked) photos. */
export const OWNED_BY = 'owner_id IN (?, ?)';
export const ownedParams = (user) => [LIB, user.id];

// ---- One-time merge of per-user libraries ------------------------------------------
function merge() {
  db.transaction(() => {
    db.prepare('UPDATE photos SET uploaded_by = owner_id WHERE uploaded_by IS NULL AND owner_id != ?').run(LIB);
    db.prepare('UPDATE photos SET owner_id = ? WHERE locked = 0 AND owner_id != ?').run(LIB, LIB);
    db.prepare('UPDATE albums SET created_by = owner_id WHERE created_by IS NULL AND owner_id != ?').run(LIB);
    db.prepare('UPDATE albums SET owner_id = ? WHERE owner_id != ?').run(LIB, LIB);
    // Tags with the same name in several libraries become one.
    for (const t of db.prepare('SELECT id, name FROM tags WHERE owner_id != ?').all(LIB)) {
      const same = db.prepare('SELECT id FROM tags WHERE owner_id = ? AND name = ?').get(LIB, t.name);
      if (!same) { db.prepare('UPDATE tags SET owner_id = ? WHERE id = ?').run(LIB, t.id); continue; }
      db.prepare('INSERT OR IGNORE INTO photo_tags (photo_id, tag_id) SELECT photo_id, ? FROM photo_tags WHERE tag_id = ?').run(same.id, t.id);
      db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
    }
    db.prepare('UPDATE people SET owner_id = ? WHERE owner_id != ?').run(LIB, LIB);
    db.prepare('UPDATE faces SET owner_id = ? WHERE owner_id != ?').run(LIB, LIB);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'duplicate_dismissed'").get()) {
      db.prepare('UPDATE OR IGNORE duplicate_dismissed SET owner_id = ? WHERE owner_id != ?').run(LIB, LIB);
      db.prepare('DELETE FROM duplicate_dismissed WHERE owner_id != ?').run(LIB);
    }
    setSetting('shared_library', '1');
  })();
}
if (getSetting('shared_library') !== '1') {
  const n = db.prepare('SELECT COUNT(*) AS n FROM photos WHERE owner_id != ? AND locked = 0').get(LIB).n;
  merge();
  if (n) console.log(`[library] Merged ${n} photos from per-user libraries into the shared library`);
}
