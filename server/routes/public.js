// Unauthenticated access to shared ("anyone with the link") and public albums.
import { Router } from 'express';
import { config } from '../config.js';
import { db, now, httpError, audit } from '../db.js';
import { hmac, safeEqual, verifyPassword } from '../auth.js';
import { beginAttempt, ipLimiter } from '../throttle.js';
import { photoSummary, photoDetails, sendDerivative, sendOriginal, sendCleanOriginal, sendZip, sendVideo } from '../library.js';
import { albumJson, shareMeta, ALBUM_CREATOR, photoOrder } from './albums.js';
import path from 'node:path';
import { secureFor } from '../proxy.js';
import { recordView, embedReferrer } from '../analytics.js';

const r = Router();
const hitLimiter = ipLimiter({ limit: 600, message: { error: 'Too many requests' } });
const unlockLimiter = ipLimiter({ limit: 30, skipSuccessfulRequests: true, message: { error: 'Too many attempts. Try again later.' } });

const ALBUM_COLS = `a.*, COALESCE(u.display_name, 'Shared library') AS owner_name,
  (SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS photo_count,
  (SELECT MIN(p.taken_at) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS first_at,
  (SELECT MAX(p.taken_at) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id WHERE ap.album_id = a.id AND p.deleted_at IS NULL) AS last_at`;

const cookieName = (a) => `wp_share_${a.id}`;
const UNLOCK_MS = 7 * 86400000;
// "<expiry>.<hmac(album, password hash, expiry)>": stops working after a week or when the password changes.
const unlockValue = (a, exp) => `${exp}.${hmac(`${a.id}:${a.share_password_hash}:${exp}`)}`;

function loadShare(token) {
  // Albums belong to the shared library, so they stay shared whoever made them.
  const a = db.prepare(`SELECT ${ALBUM_COLS} FROM albums a ${ALBUM_CREATOR}
    WHERE a.share_token = ? AND a.visibility IN ('link', 'public')`).get(String(token));
  if (!a) throw httpError(404, 'This link is invalid or sharing has been turned off');
  if (a.share_expires_at && a.share_expires_at < now()) throw httpError(410, 'This shared link has expired');
  return a;
}
function isUnlocked(req, a) {
  if (!a.share_password_hash) return true;
  const c = req.cookies?.[cookieName(a)];
  const exp = +String(c || '').split('.')[0];
  return !!c && exp > now() && safeEqual(c, unlockValue(a, exp));
}
function requireUnlocked(req, a) {
  if (!isUnlocked(req, a)) throw httpError(401, 'Password required', { needPassword: true });
}
/** Albums without a password may be shown on other sites (e.g. the WordPress plugin); Helmet's default is same-origin. */
function allowEmbed(res, a) {
  if (!a.share_password_hash) res.set('Cross-Origin-Resource-Policy', 'cross-origin');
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
  if (!m.date) Object.assign(j, { firstAt: null, lastAt: null, date: null, photosFirstAt: null, photosLastAt: null });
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
/** Admins get the untouched originals from shared pages too, location included, as they do in the library. */
const wantsOriginals = (req) => req.user?.role === 'admin';
/** File name used for downloads: the real one, or a neutral one when file names are hidden. */
const downloadName = (a, p, i) => (shareMeta(a).filename ? p.filename
  : `photo-${String(i ?? p.id).padStart(i == null ? 0 : 3, '0')}${path.extname(p.filename || '').toLowerCase()}`);

/**
 * An album's photos loaded by a page on another website (the WordPress plugin): the album was
 * shown there. Album-card covers (card=1) aren't counted: they only link to the album.
 */
function recordEmbed(req, a) {
  if (a.share_password_hash || req.query.card === '1') return;
  const ref = embedReferrer(req);
  if (ref) recordView(req, { kind: 'embed', albumId: a.id, source: 'embed', refHost: ref.host, refPath: ref.path });
}

/**
 * Page views from WebPhoto's own public pages: { kind: album | photo | explore, token, photoId, ref, internal }.
 * ref is the page the visitor arrived from (document.referrer); internal means they clicked through
 * from another WebPhoto page (e.g. the gallery list). Always answers 204, so it says nothing about albums.
 */
r.post('/analytics', hitLimiter, (req, res) => {
  res.status(204).end();
  const b = req.body || {};
  const ref = typeof b.ref === 'string' ? b.ref.slice(0, 500) : null;
  const source = b.internal ? 'internal' : null;
  try {
    if (b.kind === 'explore') return recordView(req, { kind: 'explore', ref, source });
    if (b.kind !== 'album' && b.kind !== 'photo') return;
    const a = loadShare(String(b.token || ''));
    if (!isUnlocked(req, a)) return;
    if (b.kind === 'album') return recordView(req, { kind: 'album', albumId: a.id, ref, source });
    const p = sharedPhoto(a, String(b.photoId || ''));
    recordView(req, { kind: 'photo', albumId: a.id, photoId: p.id, ref, source });
  } catch { /* unknown or expired album: ignore */ }
});

/**
 * Every listed public gallery (there used to be a cap of 200, which hid older ones once a
 * library had more), newest first by the album's date or its newest photo, the same order
 * as the Albums page. The order is set here because albums whose share settings hide
 * dates reach the page without them, so the page can't sort those itself.
 */
function publicGalleries() {
  const rows = db.prepare(`SELECT ${ALBUM_COLS} FROM albums a ${ALBUM_CREATOR}
    WHERE a.visibility = 'public' AND a.share_token IS NOT NULL AND (a.share_expires_at IS NULL OR a.share_expires_at > ?)`).all(now());
  const when = (a) => (a.album_date ? Date.parse(`${a.album_date}T00:00:00Z`) : a.last_at) ?? -Infinity;
  rows.sort((a, b) => (when(b) - when(a)) || (b.updated_at - a.updated_at) || String(a.id).localeCompare(String(b.id)));
  return rows.filter((a) => a.photo_count > 0);
}

/** The galleries either side of a public one on Public galleries, for its pager; null if it isn't listed there. */
function galleryNeighbours(a) {
  if (a.visibility !== 'public') return null;
  const list = publicGalleries();
  const i = list.findIndex((x) => x.id === a.id);
  if (i < 0) return null;
  const link = (x) => (x ? { title: x.title, slug: x.slug, token: x.share_token } : null);
  return { newer: link(list[i - 1]), older: link(list[i + 1]), position: i + 1, total: list.length };
}

r.get('/explore', (_req, res) => {
  res.json({
    appName: config.appName,
    albums: publicGalleries().map((a) => ({ ...publicAlbum(a), locked: !!a.share_password_hash })),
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
  // In the album's own order: arranged by hand, or oldest first.
  const photos = db.prepare(`SELECT p.* FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.deleted_at IS NULL AND p.locked = 0 ORDER BY ${photoOrder(a)}`).all(a.id);
  res.json({ album: publicAlbum(a), photos: photos.map((p) => publicPhoto(a, p)), galleries: galleryNeighbours(a) });
});

r.post('/albums/:token/unlock', unlockLimiter, async (req, res) => {
  const a = loadShare(req.params.token);
  if (!a.share_password_hash) return res.json({ ok: true });
  const attempt = beginAttempt(req, res, 'share', a.id);
  if (!(await verifyPassword(req.body?.password, a.share_password_hash))) {
    audit(req, 'share_unlock_failed', a.title);
    attempt.fail(401, 'Incorrect password', { needPassword: true });
  }
  attempt.ok();
  res.cookie(cookieName(a), unlockValue(a, now() + UNLOCK_MS), {
    httpOnly: true, sameSite: 'lax', secure: secureFor(req), maxAge: UNLOCK_MS, path: '/api/public/',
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
  allowEmbed(res, a);
  recordEmbed(req, a);
  await sendDerivative(req, res, p, req.params.variant, a.share_password_hash ? 'private, max-age=3600' : 'public, max-age=3600');
});

/** The WordPress lightbox showed this photo: a tiny image beacon, so it works from any site without CORS. */
r.get('/albums/:token/photos/:id/seen', (req, res) => {
  res.set({ 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' });
  try {
    const a = loadShare(req.params.token);
    const ref = !a.share_password_hash && embedReferrer(req);
    if (ref) recordView(req, { kind: 'photo', albumId: a.id, photoId: sharedPhoto(a, req.params.id).id, source: 'embed', refHost: ref.host, refPath: ref.path });
  } catch { /* unknown album or photo: say nothing */ }
  res.status(204).end();
});

r.get('/albums/:token/photos/:id/video', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  allowEmbed(res, a);
  await sendVideo(req, res, sharedPhoto(a, req.params.id), { compat: req.query.compat === '1', clean: !shareMeta(a).location });
});

r.get('/albums/:token/photos/:id/live', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  const p = sharedPhoto(a, req.params.id);
  const clip = p.live_video_id && db.prepare('SELECT * FROM photos WHERE id = ? AND live_photo_id = ? AND deleted_at IS NULL AND locked = 0').get(p.live_video_id, p.id);
  if (!clip) throw httpError(404, 'Not a Live Photo');
  await sendVideo(req, res, clip, { compat: req.query.compat === '1', clean: !shareMeta(a).location });
});

r.get('/albums/:token/photos/:id/original', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  if (!a.allow_download) throw httpError(403, 'Downloads are disabled for this album');
  const p = sharedPhoto(a, req.params.id);
  // Downloads from another site (the WordPress lightbox) say which site; from WebPhoto's own pages, no referrer.
  const site = embedReferrer(req);
  recordView(req, { kind: 'download', albumId: a.id, photoId: p.id, ...(site ? { source: 'embed', refHost: site.host, refPath: site.path } : { source: 'internal' }) });
  // Hidden location or edits: send the edited photo without metadata instead of the raw file.
  if (!wantsOriginals(req) && (!shareMeta(a).location || p.edits)) return sendCleanOriginal(res, { ...p, filename: downloadName(a, p) }, { stripLocation: !shareMeta(a).location });
  await sendOriginal(res, { ...p, filename: downloadName(a, p) });
});

r.get('/albums/:token/zip', async (req, res) => {
  const a = loadShare(req.params.token);
  requireUnlocked(req, a);
  if (!a.allow_download) throw httpError(403, 'Downloads are disabled for this album');
  const photos = db.prepare(`SELECT p.* FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = ? AND p.deleted_at IS NULL AND p.locked = 0 ORDER BY p.taken_at ASC, p.id ASC`).all(a.id);
  recordView(req, { kind: 'zip', albumId: a.id, source: 'internal' });
  await sendZip(res, photos.map((p, i) => ({ ...p, filename: downloadName(a, p, i + 1) })), `${a.title}.zip`,
    { clean: wantsOriginals(req) ? null : { stripLocation: !shareMeta(a).location } });
});

export default r;
