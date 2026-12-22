import { Router } from 'express';
import crypto from 'node:crypto';
import { db, now, newId, audit, httpError } from '../db.js';
import { viewCounts, hadVisitors } from '../analytics.js';
import { noApiKeys, requireAuth, hashPassword } from '../auth.js';
import { photoSummary, getViewablePhoto, sendZip } from '../library.js';
import { LIB } from '../shared-library.js';

const r = Router();
r.use(requireAuth);

export function albumAccess(albumId, user) {
  const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId);
  if (!album) return null;
  // Shared-library albums belong to everyone.
  if (album.owner_id === LIB || album.owner_id === user.id) return { album, role: 'owner' };
  const m = db.prepare('SELECT role FROM album_members WHERE album_id = ? AND user_id = ?').get(albumId, user.id);
  return m ? { album, role: m.role } : null;
}
function requireAlbum(id, user, roles = ['owner', 'contributor', 'viewer']) {
  const acc = albumAccess(id, user);
  if (!acc) throw httpError(404, 'Album not found');
  if (!roles.includes(acc.role)) throw httpError(403, 'You do not have permission to do that');
  return acc;
}

/** ORDER BY for an album's photos (album_photos ap JOIN photos p): hand-arranged, or oldest first. */
export const photoOrder = (a) => (a.custom_order
  ? 'ap.position IS NULL, ap.position, ap.added_at, p.id'
  : 'p.taken_at ASC, p.id ASC');

const ALBUM_COLS = `a.*, COALESCE(u.display_name, 'Shared library') AS owner_name, u.id AS owner_user_id,
  (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS photo_count,
  (SELECT MIN(p.taken_at) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS first_at,
  (SELECT MAX(p.taken_at) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS last_at`;

function coverOf(a) {
  let c = a.cover_photo_id && db.prepare('SELECT id, version FROM photos WHERE id = ? AND deleted_at IS NULL').get(a.cover_photo_id);
  if (!c) {
    // No chosen cover: the album's first photo (as arranged, or the oldest).
    c = db.prepare(`SELECT p.id, p.version FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
      WHERE ap.album_id = ? AND p.deleted_at IS NULL AND p.locked = 0 ORDER BY ${photoOrder(a)} LIMIT 1`).get(a.id);
  }
  return c || null;
}

export const COVER_ZOOM_MAX = 4;
/** The cover's framing ({ x, y, zoom }), or null when it shows whole-centred (the default). */
export function coverFrame(a, cover) {
  if (!cover || a.cover_frame_photo !== cover.id || a.cover_zoom == null) return null;
  return { x: a.cover_x, y: a.cover_y, zoom: a.cover_zoom };
}

// A "Website plugin" key sees only albums its owner already shares (by link or publicly), and only what a
// visitor of that share could see anyway: no private albums, no members, dates only if the share shows them.
function sharedForSites(rows) {
  const t = now();
  return rows.filter((a) => a.my_role === 'owner' && a.share_token && ['link', 'public'].includes(a.visibility)
    && !(a.share_expires_at && a.share_expires_at < t)).map((a) => {
    const j = albumJson(a, 'owner');
    const dates = !!j.shareMeta?.date;
    return {
      id: j.id, title: j.title, count: j.count, cover: j.hasPassword ? null : j.cover, coverFrame: j.hasPassword ? null : j.coverFrame,
      firstAt: dates ? j.firstAt : null, lastAt: dates ? j.lastAt : null, updatedAt: j.updatedAt,
      visibility: j.visibility, slug: j.slug, shareToken: j.shareToken, hasPassword: j.hasPassword, expiresAt: j.expiresAt,
    };
  });
}

/** 'YYYY-MM-DD' (a real day) or null; throws on anything else. */
export function parseAlbumDate(v) {
  if (v == null || v === '') return null;
  const s = String(v);
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) throw httpError(400, 'Album date must be a date like 2016-01-31');
  return s;
}
/** The album date as a capture time (wall-clock UTC midnight, like photos' taken_at). */
const albumDateAt = (a) => (a.album_date ? Date.parse(`${a.album_date}T00:00:00Z`) : null);

export function albumJson(a, role) {
  const cover = coverOf(a);
  const dateAt = albumDateAt(a);
  const out = {
    id: a.id,
    title: a.title,
    description: a.description,
    ownerName: a.owner_name,
    role,
    count: a.photo_count ?? 0,
    // The album's dates: its own date when set, else its photos' range. Sorting and every
    // display (app, public galleries, website plugin) go by these.
    firstAt: dateAt ?? a.first_at,
    lastAt: dateAt ?? a.last_at,
    date: a.album_date || null,
    photosFirstAt: a.first_at,
    photosLastAt: a.last_at,
    cover: cover ? { id: cover.id, version: cover.version } : null,
    coverChosen: !!(a.cover_photo_id && cover?.id === a.cover_photo_id),
    coverFrame: coverFrame(a, cover),
    visibility: a.visibility,
    customOrder: !!a.custom_order,
    slug: a.visibility === 'public' ? a.slug : null,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
  };
  if (role === 'owner') {
    Object.assign(out, {
      // The person shown as the album's owner; null when there's none (e.g. their account was deleted).
      ownerId: a.owner_user_id == null || a.owner_user_id === LIB ? null : a.owner_user_id,
      shareToken: a.share_token,
      hasPassword: !!a.share_password_hash,
      expiresAt: a.share_expires_at,
      allowDownload: !!a.allow_download,
      shareMeta: shareMeta(a),
      memberCount: db.prepare('SELECT COUNT(*) AS n FROM album_members WHERE album_id = ?').get(a.id).n,
    });
  }
  return out;
}

/** Photo details shown to people viewing a shared or public album. */
export const SHARE_META_DEFAULTS = { date: true, caption: true, filename: false, camera: false, location: false };
export function shareMeta(a) {
  let v = {};
  try { v = a.share_meta ? JSON.parse(a.share_meta) : {}; } catch {}
  const out = {};
  for (const k of Object.keys(SHARE_META_DEFAULTS)) out[k] = typeof v[k] === 'boolean' ? v[k] : SHARE_META_DEFAULTS[k];
  return out;
}

/** "Summer Trip — Côte d'Azur!" → "summer-trip-cote-d-azur" */
export function slugify(title) {
  const s = String(title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return s || 'gallery';
}

/** Give a public album a unique readable slug from its title; clear it otherwise. */
export function syncSlug(id) {
  const a = db.prepare('SELECT id, title, visibility, slug FROM albums WHERE id = ?').get(id);
  if (!a) return;
  if (a.visibility !== 'public') {
    if (a.slug) db.prepare('UPDATE albums SET slug = NULL WHERE id = ?').run(id);
    return;
  }
  const base = slugify(a.title);
  // Keep the current slug if it already matches the title (e.g. "summer-trip-2").
  if (a.slug && (a.slug === base || new RegExp(`^${base}-\\d+$`).test(a.slug))) return;
  const taken = db.prepare('SELECT 1 FROM albums WHERE slug = ? AND id != ?');
  let slug = base;
  for (let n = 2; taken.get(slug, id); n++) slug = `${base}-${n}`;
  db.prepare('UPDATE albums SET slug = ? WHERE id = ?').run(slug, id);
}
// Back-fill slugs for public albums created before slugs existed.
for (const { id } of db.prepare("SELECT id FROM albums WHERE visibility = 'public' AND slug IS NULL").all()) syncSlug(id);

/** Join for ALBUM_COLS: the album's shown owner: who made it, or who it was handed to (see PUT /:id/owner). */
export const ALBUM_CREATOR = 'LEFT JOIN users u ON u.id = COALESCE(a.created_by, a.owner_id)';
const loadAlbumRow = (id) => db.prepare(`SELECT ${ALBUM_COLS} FROM albums a ${ALBUM_CREATOR} WHERE a.id = ?`).get(id);

r.get('/', (req, res) => {
  const rows = db.prepare(`SELECT ${ALBUM_COLS}, CASE WHEN a.owner_id IN (?, ?) THEN 'owner' ELSE m.role END AS my_role
    FROM albums a ${ALBUM_CREATOR}
    LEFT JOIN album_members m ON m.album_id = a.id AND m.user_id = ?
    WHERE a.owner_id IN (?, ?) OR m.user_id IS NOT NULL
    ORDER BY a.updated_at DESC`).all(LIB, req.user.id, req.user.id, LIB, req.user.id);
  if (req.apiKey?.scope === 'sites') return res.json({ albums: sharedForSites(rows) });
  res.json({ albums: rows.map((a) => albumJson(a, a.my_role)) });
});

r.post('/', (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 120);
  if (!title) throw httpError(400, 'Album title is required');
  if (Array.isArray(req.body?.photoIds) && req.body.photoIds.length > 5000) throw httpError(400, 'Add at most 5,000 photos at a time');
  const date = parseAlbumDate(req.body?.date);
  const id = newId();
  const t = now();
  db.prepare('INSERT INTO albums (id, owner_id, created_by, title, description, album_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, LIB, req.user.id, title, req.body?.description ? String(req.body.description).slice(0, 2000) : null, date, t, t);
  addPhotos(id, req.user, req.body?.photoIds);
  audit(req, 'album_created', title);
  res.status(201).json({ album: albumJson(loadAlbumRow(id), 'owner') });
});

function addPhotos(albumId, user, ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  // Clients send big selections in batches; never drop the rest without saying so.
  if (ids.length > 5000) throw httpError(400, 'Add at most 5,000 photos at a time');
  const ins = db.prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_by, added_at) VALUES (?, ?, ?, ?)');
  const own = db.prepare('SELECT id FROM photos WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND locked = 0');
  let n = 0;
  db.transaction(() => {
    for (const pid of ids) if (own.get(String(pid), LIB)) n += ins.run(albumId, String(pid), user.id, now()).changes;
  })();
  db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(now(), albumId);
  return n;
}

r.get('/:id', (req, res) => {
  const { role } = requireAlbum(req.params.id, req.user);
  const a = loadAlbumRow(req.params.id);
  const photos = db.prepare(`SELECT p.*, ap.added_by, ap.added_at,
      (SELECT COUNT(*) FROM likes l WHERE l.album_id = ap.album_id AND l.photo_id = p.id) AS like_count,
      (SELECT COUNT(*) FROM likes l WHERE l.album_id = ap.album_id AND l.photo_id = p.id AND l.user_id = ?) AS liked,
      (SELECT COUNT(*) FROM comments c WHERE c.album_id = ap.album_id AND c.photo_id = p.id) AS comment_count
    FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.deleted_at IS NULL AND p.locked = 0 ORDER BY ${photoOrder(a)}`).all(req.user.id, a.id);
  const activity = db.prepare('SELECT COUNT(*) AS n FROM comments WHERE album_id = ?').get(a.id).n;
  res.json({
    album: { ...albumJson(a, role), commentCount: activity,
      // Admins see how often visitors viewed a shared album.
      views: req.user.role === 'admin' && !req.apiKey && (a.visibility === 'link' || a.visibility === 'public' || hadVisitors(a.id)) ? viewCounts({ albumId: a.id }) : undefined },
    photos: photos.map((p) => ({ ...photoSummary(p), addedBy: p.added_by, addedAt: p.added_at, likes: p.like_count, liked: !!p.liked, comments: p.comment_count })),
  });
});

r.patch('/:id', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner']);
  const b = req.body || {};
  const sets = ['updated_at = ?'], vals = [now()];
  if ('title' in b) {
    const t = String(b.title || '').trim().slice(0, 120);
    if (!t) throw httpError(400, 'Album title is required');
    sets.push('title = ?'); vals.push(t);
  }
  if ('description' in b) { sets.push('description = ?'); vals.push(b.description ? String(b.description).slice(0, 2000) : null); }
  if ('date' in b) { sets.push('album_date = ?'); vals.push(parseAlbumDate(b.date)); }
  if ('coverPhotoId' in b) {
    const ok = !b.coverPhotoId || db.prepare('SELECT 1 FROM album_photos WHERE album_id = ? AND photo_id = ?').get(album.id, b.coverPhotoId);
    if (!ok) throw httpError(400, 'Cover must be a photo in this album');
    sets.push('cover_photo_id = ?'); vals.push(b.coverPhotoId || null);
    // A different cover starts unframed (unless this same request frames it).
    if (!('coverFrame' in b) && (b.coverPhotoId || null) !== album.cover_photo_id) sets.push('cover_frame_photo = NULL');
  }
  if ('coverFrame' in b) {
    const f = b.coverFrame;
    // Frame the cover as it is after this request (a new coverPhotoId in the same request counts).
    const cover = coverOf({ ...album, cover_photo_id: 'coverPhotoId' in b ? (b.coverPhotoId || null) : album.cover_photo_id });
    if (f === null) sets.push('cover_frame_photo = NULL');
    else {
      if (typeof f !== 'object') throw httpError(400, 'coverFrame must be { x, y, zoom } or null');
      const { x, y, zoom } = f;
      const num = (v) => typeof v === 'number' && Number.isFinite(v);
      if (!num(x) || !num(y) || x < 0 || x > 1 || y < 0 || y > 1) throw httpError(400, 'Cover position must be between 0 and 1');
      if (!num(zoom) || zoom < 1 || zoom > COVER_ZOOM_MAX) throw httpError(400, `Cover zoom must be between 1 and ${COVER_ZOOM_MAX}`);
      if (!cover) throw httpError(400, 'This album has no cover to adjust');
      // The editor says which photo it framed; if the cover changed meanwhile, don't apply it to another photo.
      if (f.photoId != null && String(f.photoId) !== cover.id) throw httpError(409, 'The album cover changed. Open the cover editor again.');
      const r4 = (v) => Math.round(v * 10000) / 10000;
      sets.push('cover_x = ?', 'cover_y = ?', 'cover_zoom = ?', 'cover_frame_photo = ?');
      vals.push(r4(x), r4(y), r4(zoom), cover.id);
    }
  }
  db.prepare(`UPDATE albums SET ${sets.join(', ')} WHERE id = ?`).run(...vals, album.id);
  if ('title' in b) syncSlug(album.id);
  res.json({ album: albumJson(loadAlbumRow(album.id), 'owner') });
});

r.delete('/:id', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner']);
  db.prepare('DELETE FROM albums WHERE id = ?').run(album.id);
  audit(req, 'album_deleted', album.title);
  res.json({ ok: true });
});

r.post('/:id/photos', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner', 'contributor']);
  const n = addPhotos(album.id, req.user, req.body?.ids);
  res.json({ ok: true, added: n });
});

r.delete('/:id/photos', (req, res) => {
  const { album, role } = requireAlbum(req.params.id, req.user, ['owner', 'contributor']);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const stmt = role === 'owner'
    ? db.prepare('DELETE FROM album_photos WHERE album_id = ? AND photo_id = ?')
    : db.prepare('DELETE FROM album_photos WHERE album_id = ? AND photo_id = ? AND added_by = ?');
  let n = 0;
  db.transaction(() => { for (const id of ids) n += (role === 'owner' ? stmt.run(album.id, id) : stmt.run(album.id, id, req.user.id)).changes; })();
  db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(now(), album.id);
  res.json({ ok: true, removed: n });
});

// Arrange the album by hand. ids: the photos in their new order (all of them, or a leading
// part); photos not listed (added meanwhile, or hidden from this person) keep their order after them.
r.put('/:id/order', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner', 'contributor']);
  if (!Array.isArray(req.body?.ids)) throw httpError(400, 'ids must be a list of photo ids');
  const current = db.prepare(`SELECT ap.photo_id FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? ORDER BY ${photoOrder(album)}`).all(album.id).map((x) => x.photo_id);
  const inAlbum = new Set(current);
  const order = [...new Set(req.body.ids.slice(0, 100000).map(String))].filter((id) => inAlbum.has(id));
  const listed = new Set(order);
  for (const id of current) if (!listed.has(id)) order.push(id);
  const set = db.prepare('UPDATE album_photos SET position = ? WHERE album_id = ? AND photo_id = ?');
  db.transaction(() => {
    order.forEach((id, i) => set.run(i + 1, album.id, id));
    db.prepare('UPDATE albums SET custom_order = 1, updated_at = ? WHERE id = ?').run(now(), album.id);
  })();
  res.json({ ok: true, customOrder: true });
});

// Back to showing the album oldest first (by date). Arranging it again starts from that order.
r.delete('/:id/order', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner', 'contributor']);
  db.prepare('UPDATE albums SET custom_order = 0, updated_at = ? WHERE id = ?').run(now(), album.id);
  res.json({ ok: true, customOrder: false });
});

r.put('/:id/sharing', async (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner']);
  const b = req.body || {};
  const visibility = ['private', 'link', 'public'].includes(b.visibility) ? b.visibility : album.visibility;
  let token = album.share_token;
  if (visibility === 'private') token = null;
  else if (!token || b.regenerate) token = crypto.randomBytes(18).toString('base64url');

  let pwHash = album.share_password_hash;
  if (b.password === null || b.password === '') pwHash = null;
  else if (typeof b.password === 'string') {
    if (b.password.length < 4) throw httpError(400, 'Share password must be at least 4 characters');
    pwHash = await hashPassword(b.password);
  }
  const expires = 'expiresAt' in b ? (b.expiresAt ? +b.expiresAt : null) : album.share_expires_at;
  const allowDownload = 'allowDownload' in b ? (b.allowDownload ? 1 : 0) : album.allow_download;
  let meta = album.share_meta;
  if (b.shareMeta && typeof b.shareMeta === 'object') {
    const m = shareMeta(album);
    for (const k of Object.keys(SHARE_META_DEFAULTS)) if (typeof b.shareMeta[k] === 'boolean') m[k] = b.shareMeta[k];
    meta = JSON.stringify(m);
  }

  db.prepare(`UPDATE albums SET visibility = ?, share_token = ?, share_password_hash = ?, share_expires_at = ?, allow_download = ?, share_meta = ?, updated_at = ? WHERE id = ?`)
    .run(visibility, token, pwHash, expires, allowDownload, meta, now(), album.id);
  syncSlug(album.id);
  audit(req, 'album_sharing', `${album.title}: ${visibility}${pwHash ? ' (password)' : ''}`);
  res.json({ album: albumJson(loadAlbumRow(album.id), 'owner') });
});

// ---- Owner shown on the album ----
// Albums belong to the shared library (owner_id stays LIB); the owner people see is created_by.
// Admins can change it on any album, others on albums shown as theirs. Not for API keys: they
// can't see who has an account here. updated_at is left alone, so albums keep their place in
// "Recently updated" and in Public galleries.

// Changes that can still be undone: token -> what to put back. Kept here because someone who
// gives an album away may no longer change it, and its photos can have had different uploaders.
const UNDO_MS = 10 * 60000;
const ownerUndo = new Map();

r.put('/:id/owner', noApiKeys, (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner']);
  const admin = req.user.role === 'admin';
  if (!admin && (album.created_by ?? album.owner_id) !== req.user.id) throw httpError(403, 'Only an administrator or the album’s owner can change its owner');
  const uid = req.body?.userId;
  const to = Number.isInteger(uid) && db.prepare("SELECT id, username FROM users WHERE id = ? AND role != 'library' AND disabled = 0").get(uid);
  if (!to) throw httpError(400, 'Choose someone with an active account on this server');

  // Optionally also who the album's photos (and their Live Photo clips) are recorded as added by.
  // Never locked or deleted ones; people who aren't admins can only hand over photos they added.
  const photos = req.body?.photos === true ? db.prepare(`SELECT id, uploaded_by FROM photos
    WHERE id IN (SELECT photo_id FROM album_photos WHERE album_id = ?
      UNION SELECT c.id FROM album_photos ap JOIN photos c ON c.live_photo_id = ap.photo_id WHERE ap.album_id = ?)
    AND owner_id = ? AND locked = 0 AND deleted_at IS NULL AND uploaded_by IS NOT ?
    ${admin ? '' : 'AND uploaded_by = ?'}`).all(...[album.id, album.id, LIB, to.id, ...(admin ? [] : [req.user.id])]) : [];
  db.transaction(() => {
    db.prepare('UPDATE albums SET created_by = ? WHERE id = ?').run(to.id, album.id);
    const set = db.prepare('UPDATE photos SET uploaded_by = ? WHERE id = ?');
    for (const p of photos) set.run(to.id, p.id);
  })();

  const t = now();
  for (const [k, u] of ownerUndo) if (u.until < t) ownerUndo.delete(k);
  const undo = crypto.randomBytes(18).toString('base64url');
  ownerUndo.set(undo, { by: req.user.id, until: t + UNDO_MS, albumId: album.id, from: album.created_by, to: to.id, photos });
  audit(req, 'album_owner', `${album.title}: ${to.username}${photos.length ? ` (and ${photos.length} photos)` : ''}`);
  res.json({ album: albumJson(loadAlbumRow(album.id), 'owner'), photosChanged: photos.length, undo });
});

r.post('/owner/undo', noApiKeys, (req, res) => {
  const token = String(req.body?.token || '');
  const u = ownerUndo.get(token);
  if (!u || u.by !== req.user.id || u.until < now()) throw httpError(410, 'This change can’t be undone any more');
  const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(u.albumId);
  if (!album) throw httpError(404, 'Album not found');
  if (album.created_by !== u.to) throw httpError(409, 'The album’s owner was changed again since');
  db.transaction(() => {
    db.prepare('UPDATE albums SET created_by = ? WHERE id = ?').run(u.from, album.id);
    // Only photos still as this change left them, and not any locked since.
    const set = db.prepare('UPDATE photos SET uploaded_by = ? WHERE id = ? AND uploaded_by = ? AND owner_id = ? AND locked = 0');
    for (const p of u.photos) set.run(p.uploaded_by, p.id, u.to, LIB);
  })();
  ownerUndo.delete(token);
  audit(req, 'album_owner', `${album.title}: change undone`);
  res.json({ album: albumJson(loadAlbumRow(album.id), 'owner') });
});

r.get('/:id/members', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner']);
  const members = db.prepare(`SELECT u.id, u.username, u.display_name, m.role FROM album_members m JOIN users u ON u.id = m.user_id
    WHERE m.album_id = ? ORDER BY u.display_name`).all(album.id);
  res.json({ members: members.map((m) => ({ userId: m.id, username: m.username, displayName: m.display_name, role: m.role })) });
});

r.put('/:id/members', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user, ['owner']);
  const list = Array.isArray(req.body?.members) ? req.body.members : [];
  db.transaction(() => {
    db.prepare('DELETE FROM album_members WHERE album_id = ?').run(album.id);
    const ins = db.prepare('INSERT OR REPLACE INTO album_members (album_id, user_id, role) VALUES (?, ?, ?)');
    for (const m of list) {
      const uid = +m.userId;
      if (!uid || uid === req.user.id) continue;
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(uid)) continue;
      ins.run(album.id, uid, m.role === 'contributor' ? 'contributor' : 'viewer');
    }
  })();
  audit(req, 'album_members', `${album.title}: ${list.length} members`);
  res.json({ ok: true });
});

// ---- Comments & likes (everyone with access to the album can take part) ----
const commentJson = (c) => ({ id: c.id, photoId: c.photo_id, userId: c.user_id, userName: c.display_name, body: c.body, createdAt: c.created_at, photoVersion: c.version ?? null });
const inAlbum = (albumId, photoId) => db.prepare(`SELECT 1 FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
  WHERE ap.album_id = ? AND ap.photo_id = ? AND p.deleted_at IS NULL AND p.locked = 0`).get(albumId, photoId);

r.get('/:id/activity', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user);
  const comments = db.prepare(`SELECT c.*, u.display_name, p.version FROM comments c JOIN users u ON u.id = c.user_id
    LEFT JOIN photos p ON p.id = c.photo_id WHERE c.album_id = ? ORDER BY c.created_at DESC LIMIT 300`).all(album.id);
  const likes = db.prepare(`SELECT l.photo_id, l.created_at, u.display_name, l.user_id, p.version FROM likes l JOIN users u ON u.id = l.user_id
    JOIN photos p ON p.id = l.photo_id WHERE l.album_id = ? ORDER BY l.created_at DESC LIMIT 300`).all(album.id);
  res.json({
    comments: comments.map(commentJson),
    likes: likes.map((l) => ({ photoId: l.photo_id, userId: l.user_id, userName: l.display_name, createdAt: l.created_at, photoVersion: l.version })),
  });
});

r.get('/:id/photos/:pid/social', (req, res) => {
  const { album, role } = requireAlbum(req.params.id, req.user);
  if (!inAlbum(album.id, req.params.pid)) throw httpError(404, 'Photo not found in this album');
  const likes = db.prepare(`SELECT u.id, u.display_name FROM likes l JOIN users u ON u.id = l.user_id
    WHERE l.album_id = ? AND l.photo_id = ? ORDER BY l.created_at`).all(album.id, req.params.pid);
  const comments = db.prepare(`SELECT c.*, u.display_name FROM comments c JOIN users u ON u.id = c.user_id
    WHERE c.album_id = ? AND c.photo_id = ? ORDER BY c.created_at`).all(album.id, req.params.pid);
  res.json({
    likes: likes.map((u) => ({ userId: u.id, userName: u.display_name })),
    liked: likes.some((u) => u.id === req.user.id),
    comments: comments.map(commentJson),
    canModerate: role === 'owner',
  });
});

r.post('/:id/photos/:pid/like', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user);
  if (!inAlbum(album.id, req.params.pid)) throw httpError(404, 'Photo not found in this album');
  const on = req.body?.liked !== false;
  if (on) db.prepare('INSERT OR IGNORE INTO likes (album_id, photo_id, user_id, created_at) VALUES (?, ?, ?, ?)').run(album.id, req.params.pid, req.user.id, now());
  else db.prepare('DELETE FROM likes WHERE album_id = ? AND photo_id = ? AND user_id = ?').run(album.id, req.params.pid, req.user.id);
  const count = db.prepare('SELECT COUNT(*) AS n FROM likes WHERE album_id = ? AND photo_id = ?').get(album.id, req.params.pid).n;
  res.json({ liked: on, count });
});

r.post('/:id/comments', (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user);
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) throw httpError(400, 'Write a comment first');
  const photoId = req.body?.photoId ? String(req.body.photoId) : null;
  if (photoId && !inAlbum(album.id, photoId)) throw httpError(404, 'Photo not found in this album');
  const info = db.prepare('INSERT INTO comments (album_id, photo_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)').run(album.id, photoId, req.user.id, body, now());
  db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(now(), album.id);
  const c = db.prepare('SELECT c.*, u.display_name FROM comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(info.lastInsertRowid);
  res.status(201).json({ comment: commentJson(c) });
});

r.delete('/:id/comments/:cid', (req, res) => {
  const { album, role } = requireAlbum(req.params.id, req.user);
  const c = db.prepare('SELECT * FROM comments WHERE id = ? AND album_id = ?').get(+req.params.cid, album.id);
  if (!c) throw httpError(404, 'Comment not found');
  if (c.user_id !== req.user.id && role !== 'owner') throw httpError(403, 'You can only delete your own comments');
  db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
  res.json({ ok: true });
});

r.post('/:id/zip', async (req, res) => {
  const { album } = requireAlbum(req.params.id, req.user);
  const ids = db.prepare(`SELECT p.id FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.deleted_at IS NULL ORDER BY p.taken_at`).all(album.id);
  const photos = ids.map(({ id }) => getViewablePhoto(id, req.user));
  await sendZip(res, photos, `${album.title}.zip`);
});

export default r;
