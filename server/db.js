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
// Tags: your own labels on photos.
db.exec(`CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  created_at INTEGER NOT NULL,
  UNIQUE (owner_id, name)
);
CREATE TABLE IF NOT EXISTS photo_tags (
  photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (photo_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_photo_tags_tag ON photo_tags(tag_id);`);
// Place names from GPS (offline GeoNames lookup); place_country '' = no town nearby.
addColumn('photos', 'place_city', 'TEXT');
addColumn('photos', 'place_region', 'TEXT');
addColumn('photos', 'place_country', 'TEXT');
// Perceptual fingerprint (64-bit dHash, hex) for the duplicate finder.
addColumn('photos', 'dhash', 'TEXT');
// Live Photos: the motion clip's row points at its still photo and is hidden from the timeline.
addColumn('photos', 'live_photo_id', 'TEXT');
addColumn('photos', 'live_video_id', 'TEXT'); // on the still: its clip
db.exec('CREATE INDEX IF NOT EXISTS idx_photos_live ON photos(live_photo_id) WHERE live_photo_id IS NOT NULL');
// API keys for scripts and other apps (Bearer auth). Stored hashed; shown once.
db.exec(`CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'read',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  last_ip TEXT
);`);
// XMP sidecar needs (re)writing.
addColumn('photos', 'xmp_dirty', 'INTEGER NOT NULL DEFAULT 1');
// Any change to what a sidecar holds marks it for rewriting, whichever code path made it.
db.exec(`
CREATE TRIGGER IF NOT EXISTS xmp_photo_upd AFTER UPDATE OF description, favorite, archived, taken_at, gps_lat, gps_lng, place_country, deleted_at ON photos
  BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS xmp_tag_ins AFTER INSERT ON photo_tags BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id = NEW.photo_id; END;
CREATE TRIGGER IF NOT EXISTS xmp_tag_del AFTER DELETE ON photo_tags BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id = OLD.photo_id; END;
CREATE TRIGGER IF NOT EXISTS xmp_tag_ren AFTER UPDATE OF name ON tags
  BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id IN (SELECT photo_id FROM photo_tags WHERE tag_id = NEW.id); END;
CREATE TRIGGER IF NOT EXISTS xmp_album_ins AFTER INSERT ON album_photos BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id = NEW.photo_id; END;
CREATE TRIGGER IF NOT EXISTS xmp_album_del AFTER DELETE ON album_photos BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id = OLD.photo_id; END;
CREATE TRIGGER IF NOT EXISTS xmp_album_ren AFTER UPDATE OF title ON albums
  BEGIN UPDATE photos SET xmp_dirty = 1 WHERE id IN (SELECT photo_id FROM album_photos WHERE album_id = NEW.id); END;
`);
// Which photo details public/link viewers see (JSON; NULL = defaults).
addColumn('albums', 'share_meta', 'TEXT');
// Hand-arranged album order: album_photos.position (lower first; photos without one go
// last, oldest-added first) is used once albums.custom_order is set.
addColumn('album_photos', 'position', 'INTEGER');
addColumn('albums', 'custom_order', 'INTEGER NOT NULL DEFAULT 0');
// Cover framing: focal point (0–1, like CSS object-position) and zoom (>= 1), set in the cover
// editor. Applies only while the cover is still cover_frame_photo, so a new cover starts unframed.
addColumn('albums', 'cover_x', 'REAL');
addColumn('albums', 'cover_y', 'REAL');
addColumn('albums', 'cover_zoom', 'REAL');
addColumn('albums', 'cover_frame_photo', 'TEXT');
// The album's own date ('YYYY-MM-DD'), e.g. when its old or scanned photos were really taken. When set it
// stands in for the photos' dates in sorting and display; NULL = go by the photos.
addColumn('albums', 'album_date', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_albums_slug ON albums(slug) WHERE slug IS NOT NULL');
db.exec('CREATE INDEX IF NOT EXISTS idx_photos_gps ON photos(owner_id, gps_lat) WHERE gps_lat IS NOT NULL');
// Security: TOTP replay guard + pending secret, recovery codes, passkeys, how a session signed in.
addColumn('users', 'totp_pending', 'TEXT');
addColumn('users', 'totp_last_step', 'INTEGER');
addColumn('users', 'webauthn_handle', 'TEXT');
addColumn('sessions', 'auth_method', 'TEXT');
addColumn('sessions', 'reauth_at', 'INTEGER');
addColumn('users', 'device_epoch', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'theme', 'TEXT'); // interface theme; null = the site default
db.exec(`CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_recovery_user ON recovery_codes(user_id);
CREATE TABLE IF NOT EXISTS passkeys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cred_id TEXT NOT NULL UNIQUE,
  public_key BLOB NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  name TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  aaguid TEXT,
  device_type TEXT,
  backed_up INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);`);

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

/** Audit an event for a user who isn't signed in yet (e.g. during sign-in). */
export function auditFor(req, userId, action, detail) {
  db.prepare('INSERT INTO audit_log (at, user_id, action, detail, ip) VALUES (?, ?, ?, ?, ?)').run(
    now(), userId ?? null, action, detail ? String(detail).slice(0, 500) : null, req?.ip ?? null,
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
