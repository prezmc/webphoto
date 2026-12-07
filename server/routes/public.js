// Unauthenticated access to shared ("anyone with the link") and public albums.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { config } from '../config.js';
import { db, now, httpError } from '../db.js';
import { hmac, safeEqual, verifyPassword } from '../auth.js';
import { photoSummary, photoDetails, sendDerivative, sendOriginal, sendZip, sendVideo } from '../library.js';
import { albumJson, shareMeta } from './albums.js';
import path from 'node:path';

const r = Router();
const unlockLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many attempts. Try again later.' } });

const ALBUM_COLS = `a.*, u.display_name AS owner_name,
  (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS photo_count,
  (SELECT MIN(p.taken_at) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS first_at,
  (SELECT MAX(p.taken_at) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS last_at`;

const cookieName = (a) => `wp_share_${a.id}`;
const unlockValue = (a) => hmac(`${a.id}:${a.share_password_hash}`);

function loadShare(token) {
  const a = db.prepare(`SELECT ${ALBUM_COLS} FROM albums a JOIN users u ON u.id = a.owner_id
    WHERE a.share_token = ? AND a.visibility IN ('link', 'public')`).get(String(token));
  if (!a) throw httpError(404, 'This link is invalid or sharing has been turned off');
  if (a.share_expires_at && a.share_expires_at < now()) throw httpError(410, 'This shared link has expired');
  return a;
}
function isUnlocked(req, a) {
  if (!a.share_password_hash) return true;
  const c = req.cookies?.[cookieName(a)];
  return !!c && safeEqual(c, unlockValue(a));
}
function requireUnlocked(req, a) {
  if (!isUnlocked(req, a)) throw httpError(401, 'Password required', { needPassword: true });
}
function sharedPhoto(a, id) {
  const p = db.prepare(`SELECT p.* FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.id = ? AND p.deleted_at IS NULL AND p.locked = 0`).get(a.id, String(id));
  if (!p) throw httpError(404, 'Photo not found');
  return p;
}
const publicAlbum = (a) => {
  const j = albumJson(a, 'viewer');
  const m = shareMeta(a);
  if (!m.date) { j.firstAt = null; j.lastAt = null; }
  return { ...j, allowDownload: !!a.allow_download, token: a.share_token, shareMeta: m };
};

/** What a viewer of a shared album may see about a photo, per the album's settings. */
function publicPhoto(a, p, { details = false } = {}) {
  const m = shareMeta(a);
  const s = photoSummary(p);
  const out = {
    id: s.id, version: s.version, width: s.width, height: s.height, edited: s.edited, type: s.type, duration: s.duration, live: s.live,
    takenAt: m.date ? s.takenAt : null,
    filename: m.filename ? s.filename : null,
    description: m.caption ? s.description : undefined,
  };
  if (!details) return out;
  const d = photoDetails(p, { publicView: true });
  Object.assign(out, { mime: d.mime, size: d.size, webPlayable: d.webPlayable, description: m.caption ? d.description : null });
  if (m.camera) Object.assign(out, { camera: d.camera, lens: d.lens, iso: d.iso, exposure: d.exposure, aperture: d.aperture, focalLength: d.focalLength, videoCodec: d.videoCodec });
  if (m.location && p.gps_lat != null && p.gps_lng != null) { out.gps = { lat: p.gps_lat, lng: p.gps_lng }; out.place = d.place; }
  return out;
}
/** File name used for downloads: the real one, or a neutral one when file names are hidden. */
const downloadName = (a, p, i) => (shareMeta(a).filename ? p.filename
  : `photo-${String(i ?? p.id).padStart(i == null ? 0 : 3, '0')}${path.extname(p.filename || '').toLowerCase()}`);

r.get('/explore', (_req, res) => {
  const rows = db.prepare(`SELECT ${ALBUM_COLS} FROM albums a JOIN users u ON u.id = a.owner_id
    WHERE a.visibility = 'public' AND a.share_token IS NOT NULL AND (a.share_expires_at IS NULL OR a.share_expires_at > ?)
    ORDER BY a.updated_at DESC LIMIT 200`).all(now());
  res.json({
    appName: config.appName,
    albums: rows.filter((a) => a.photo_count > 0).map((a) => ({ ...publicAlbum(a), locked: !!a.share_password_hash })),
  });
});

/** Readable public-gallery URL (/g/<slug>) → the share token the other endpoints use. */
r.get('/g/:slug', (req, res) => {
  const row = db.prepare("SELECT share_token FROM albums WHERE slug = ? AND visibility = 'public'").get(String(req.params.slug).toLowerCase());
  if (!row) throw httpError(404, 'This gallery does not exist or is no longer public');
  loadShare(row.share_token); // same expiry checks as token links
  res.json({ token: row.share_token });
});

r.get('/albums/:token', (req, res) => {
  const a = loadShare(req.params.token);
  if (!isUnlocked(req, a)) return res.status(401).json({ error: 'Password required', needPassword: true, title: a.title, ownerName: a.owner_name });
  const photos = db.prepare(`SELECT p.* FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.deleted_at IS NULL AND p.locked = 0 ORDER BY p.taken_at ASC, p.id ASC`).all(a.id);
  res.json({ album: publicAlbum(a), photos: photos.map((p) => publicPhoto(a, p)) });
});

r.post('/albums/:token/unlock', unlockLimiter, async (req, res) => {
  const a = loadShare(req.params.token);
  if (!a.share_password_hash) return res.json({ ok: true });
  if (!(await verifyPassword(req.body?.password, a.share_password_hash))) throw httpError(401, 'Incorrect password', { needPassword: true });
  res.cookie(cookieName(a), unlockValue(a), {
    httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: 7 * 86400000, path: '/api/public/',
  });
  res.json({ ok: true });
});

r.get('/albums/:token/photos/:id', (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  res.json({ photo: publicPhoto(a, sharedPhoto(a, req.params.id), { details: true }) });
});

r.get('/albums/:token/photos/:id/img/:variant', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  if (req.params.variant === 'base') throw httpError(404, 'Not found');
  const p = sharedPhoto(a, req.params.id);
  await sendDerivative(req, res, p, req.params.variant, a.share_password_hash ? 'private, max-age=86400' : 'public, max-age=86400');
});

r.get('/albums/:token/photos/:id/video', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  await sendVideo(req, res, sharedPhoto(a, req.params.id), { compat: req.query.compat === '1' });
});

r.get('/albums/:token/photos/:id/live', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  const p = sharedPhoto(a, req.params.id);
  const clip = p.live_video_id && db.prepare('SELECT * FROM photos WHERE id = ? AND live_photo_id = ? AND deleted_at IS NULL').get(p.live_video_id, p.id);
  if (!clip) throw httpError(404, 'Not a Live Photo');
  await sendVideo(req, res, clip, { compat: req.query.compat === '1' });
});

r.get('/albums/:token/photos/:id/original', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  if (!a.allow_download) throw httpError(403, 'Downloads are disabled for this album');
  const p = sharedPhoto(a, req.params.id);
  await sendOriginal(res, { ...p, filename: downloadName(a, p) });
});

r.get('/albums/:token/zip', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  if (!a.allow_download) throw httpError(403, 'Downloads are disabled for this album');
  const photos = db.prepare(`SELECT p.* FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.deleted_at IS NULL AND p.locked = 0 ORDER BY p.taken_at ASC, p.id ASC`).all(a.id);
  await sendZip(res, photos.map((p, i) => ({ ...p, filename: downloadName(a, p, i + 1) })), `${a.title}.zip`);
});

export default r;
