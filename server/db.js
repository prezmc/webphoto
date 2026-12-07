import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { config } from './config.js';

export const db = new Database(path.join(config.dataDir, 'webphoto.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  disabled INTEGER NOT NULL DEFAULT 0,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL UNIQUE,
  managed INTEGER NOT NULL DEFAULT 1,
  filename TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  hash TEXT,
  taken_at INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  camera_make TEXT, camera_model TEXT, lens TEXT,
  iso INTEGER, exposure TEXT, aperture REAL, focal_length REAL,
  gps_lat REAL, gps_lng REAL,
  description TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  edits TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_photos_owner_taken ON photos(owner_id, taken_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_photos_hash ON photos(owner_id, hash);
CREATE INDEX IF NOT EXISTS idx_photos_deleted ON photos(deleted_at);
CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  cover_photo_id TEXT REFERENCES photos(id) ON DELETE SET NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  share_token TEXT UNIQUE,
  share_password_hash TEXT,
  share_expires_at INTEGER,
  allow_download INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS album_photos (
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  added_by INTEGER,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (album_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_album_photos_photo ON album_photos(photo_id);
CREATE TABLE IF NOT EXISTS album_members (
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'viewer',
  PRIMARY KEY (album_id, user_id)
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  ip TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS photo_embeddings (
  photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  version INTEGER NOT NULL,
  vec BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
-- Comments and likes on photos in albums (shared albums).
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  photo_id TEXT REFERENCES photos(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_album ON comments(album_id, created_at);
CREATE TABLE IF NOT EXISTS likes (
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (album_id, photo_id, user_id)
);
-- Face grouping.
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  cover_face_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS faces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  owner_id INTEGER NOT NULL,
  person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  score REAL NOT NULL,
  vec BLOB NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_faces_photo ON faces(photo_id);
CREATE INDEX IF NOT EXISTS idx_faces_person ON faces(person_id);
CREATE TABLE IF NOT EXISTS face_scans (
  photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  faces INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL
);
-- Phone backup: per-device app passwords and the WebDAV file listing.
CREATE TABLE IF NOT EXISTS app_passwords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_ip TEXT
);
CREATE TABLE IF NOT EXISTS dav_files (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  photo_id TEXT REFERENCES photos(id) ON DELETE SET NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  PRIMARY KEY (user_id, path)
);
CREATE TABLE IF NOT EXISTS dav_dirs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, path)
);
CREATE TABLE IF NOT EXISTS watch_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  interval_min INTEGER NOT NULL DEFAULT 15,
  last_run_at INTEGER,
  last_result TEXT,
  created_at INTEGER NOT NULL
);
`);

// Additive migrations for databases created by earlier versions.
function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('photos', 'media_type', "TEXT NOT NULL DEFAULT 'image'");
addColumn('photos', 'duration', 'REAL');
addColumn('photos', 'video_codec', 'TEXT');
addColumn('photos', 'locked', 'INTEGER NOT NULL DEFAULT 0');
addColumn('sessions', 'unlocked_until', 'INTEGER');
addColumn('users', 'lock_pin_hash', 'TEXT');
// Readable URL name for public galleries (/g/<slug>); NULL unless the album is public.
addColumn('albums', 'slug', 'TEXT');
// Perceptual fingerprint (64-bit dHash, hex) for the duplicate finder.
addColumn('photos', 'dhash', 'TEXT');
// Live Photos: the motion clip's row points at its still photo and is hidden from the timeline.
addColumn('photos', 'live_photo_id', 'TEXT');
addColumn('photos', 'live_video_id', 'TEXT'); // on the still: its clip
db.exec('CREATE INDEX IF NOT EXISTS idx_photos_live ON photos(live_photo_id) WHERE live_photo_id IS NOT NULL');
// Which photo details public/link viewers see (JSON; NULL = defaults).
addColumn('albums', 'share_meta', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_albums_slug ON albums(slug) WHERE slug IS NOT NULL');
db.exec('CREATE INDEX IF NOT EXISTS idx_photos_gps ON photos(owner_id, gps_lat) WHERE gps_lat IS NOT NULL');

export const now = () => Date.now();
export const newId = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');

export function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
}
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export function audit(req, action, detail) {
  db.prepare('INSERT INTO audit_log (at, user_id, action, detail, ip) VALUES (?, ?, ?, ?, ?)').run(
    now(), req?.user?.id ?? null, action, detail ? String(detail).slice(0, 500) : null, req?.ip ?? null,
  );
}

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
export const httpError = (status, message, extra) => new HttpError(status, message, extra);
