// Shared photo helpers: serialisation, access checks, file responses.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ZipArchive } from 'archiver';
import { db, httpError } from './db.js';
import { outputSize } from '../public/js/edits-math.js';
import { parseEdits, VARIANTS, render } from './imaging.js';
import { getDerivative, purgePhoto, cacheKey, sourceFor, renderQueue } from './cache.js';
import { resolveSafe, removeOriginal } from './storage.js';
import { forgetPhotos } from './smart.js';
import { forgetFaces } from './faces.js';
import { isWebPlayable } from './media.js';
import { ensureTranscode, dropTranscode } from './video.js';
import { removeSidecar } from './xmp.js';
import { LIB } from './shared-library.js';

export function photoSummary(p) {
  const e = parseEdits(p.edits);
  const size = outputSize(p.width, p.height, e);
  return {
    id: p.id,
    ownerId: p.owner_id,
    filename: p.filename,
    takenAt: p.taken_at,
    width: size.w,
    height: size.h,
    favorite: !!p.favorite,
    archived: !!p.archived,
    deletedAt: p.deleted_at,
    version: p.version,
    edited: !!e,
    type: p.media_type === 'video' ? 'video' : 'photo',
    duration: p.duration ?? undefined,
    locked: p.locked ? true : undefined,
    description: p.description || undefined, // caption, shown over the photo in the viewer
    live: p.live_video_id ? true : undefined,  // Live Photo: has a motion clip
  };
}

export function photoDetails(p, { publicView = false } = {}) {
  const out = {
    ...photoSummary(p),
    description: p.description,
    mime: p.mime,
    size: p.size,
    origWidth: p.width,
    origHeight: p.height,
    camera: [p.camera_make, p.camera_model].filter(Boolean).join(' ') || null,
    cameraMake: p.camera_make,
    cameraModel: p.camera_model,
    lens: p.lens,
    iso: p.iso,
    exposure: p.exposure,
    aperture: p.aperture,
    focalLength: p.focal_length,
    videoCodec: p.video_codec,
    place: p.place_country ? [p.place_city, p.place_region, p.place_country].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(', ') : null,
    webPlayable: p.media_type === 'video' ? isWebPlayable(p) : undefined,
  };
  if (!publicView) {
    out.uploadedAt = p.uploaded_at;
    out.gps = p.gps_lat != null && p.gps_lng != null ? { lat: p.gps_lat, lng: p.gps_lng } : null;
    out.edits = parseEdits(p.edits);
    out.path = p.rel_path;
    out.managed = !!p.managed;
  }
  return out;
}

/** Photo visible to user: the shared library, their own locked ones, or in an album shared with them. */
export function getViewablePhoto(id, user) {
  const p = db.prepare(`
    SELECT p.* FROM photos p WHERE p.id = ? AND (
      p.owner_id = ? OR p.owner_id = ${LIB} OR (p.deleted_at IS NULL AND p.locked = 0 AND EXISTS (
        SELECT 1 FROM album_photos ap
        JOIN albums a ON a.id = ap.album_id
        LEFT JOIN album_members m ON m.album_id = a.id AND m.user_id = ?
        WHERE ap.photo_id = p.id AND (a.owner_id = ? OR m.user_id IS NOT NULL)
      )))`).get(id, user.id, user.id, user.id);
  if (!p || (p.locked && !user.unlocked)) throw httpError(404, 'Photo not found');
  return p;
}

/** A photo this user may change: anything in the shared library, or their own locked one. */
export function getOwnedPhoto(id, user) {
  const p = db.prepare('SELECT * FROM photos WHERE id = ? AND owner_id IN (?, ?)').get(id, LIB, user.id);
  if (!p || (p.locked && !user.unlocked)) throw httpError(404, 'Photo not found');
  return p;
}

/**
 * Move photos into (or out of) the locked folder. Locked photos leave every
 * album, lose their likes/comments and are hidden from search, map, memories and people.
 */
export function lockPhotos(ids, ownerId, lock) {
  let n = 0;
  db.transaction(() => {
    for (const id of ids) {
      // Locking takes a shared photo into this person's own locked folder; unlocking gives it back.
      const ch = lock
        ? db.prepare('UPDATE photos SET locked = 1, favorite = 0, owner_id = ? WHERE id = ? AND owner_id IN (?, ?) AND deleted_at IS NULL AND locked = 0')
          .run(ownerId, id, LIB, ownerId).changes
        : db.prepare('UPDATE photos SET locked = 0, owner_id = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND locked = 1')
          .run(LIB, id, ownerId).changes;
      if (!ch) continue;
      n++;
      if (lock) {
        db.prepare('DELETE FROM album_photos WHERE photo_id = ?').run(id);
        db.prepare('UPDATE albums SET cover_photo_id = NULL WHERE cover_photo_id = ?').run(id);
        db.prepare('DELETE FROM comments WHERE photo_id = ?').run(id);
        db.prepare('DELETE FROM likes WHERE photo_id = ?').run(id);
        db.prepare('DELETE FROM dav_files WHERE photo_id = ?').run(id);
      }
    }
  })();
  return n;
}

/** Stream a video with HTTP range support; compat=true serves an H.264 transcode. */
export async function sendVideo(req, res, photo, { compat = false } = {}) {
  if (photo.media_type !== 'video') throw httpError(404, 'Not a video');
  let file, type = photo.mime;
  if (compat || !isWebPlayable(photo)) {
    const t = await ensureTranscode(photo);
    if (!t.ready) return res.status(202).json({ status: t.error ? 'failed' : 'processing', error: t.error ? 'This video could not be converted for the browser' : undefined });
    file = t.file; type = 'video/mp4';
  } else {
    file = resolveSafe(photo.rel_path);
    try { await fsp.access(file); } catch { throw httpError(503, 'Video file is not reachable on the NAS'); }
    if (type === 'video/quicktime') type = 'video/mp4'; // Chrome/Firefox play H.264/HEVC .mov as MP4
  }
  await new Promise((resolve, reject) => res.sendFile(file, {
    dotfiles: 'allow', acceptRanges: true, lastModified: false, etag: true,
    headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' },
  }, (err) => (err && !res.headersSent ? reject(err) : resolve())));
}

export async function sendDerivative(req, res, photo, variant, cacheControl) {
  if (!VARIANTS[variant]) throw httpError(404, 'Unknown size');
  const etag = `"${cacheKey(photo, variant)}"`;
  res.set('ETag', etag);
  res.set('Cache-Control', cacheControl);
  if (req.get('if-none-match') === etag) return res.status(304).end();
  const buf = await getDerivative(photo, variant);
  res.set('Content-Type', 'image/webp');
  res.set('Content-Length', String(buf.length));
  res.end(buf);
}

const asciiName = (n) => n.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
export function contentDisposition(name, inline = false) {
  return `${inline ? 'inline' : 'attachment'}; filename="${asciiName(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function sendOriginal(res, photo) {
  const abs = resolveSafe(photo.rel_path);
  let st;
  try { st = await fsp.stat(abs); } catch { throw httpError(503, 'Original file is not reachable on the NAS'); }
  res.set({
    'Content-Type': photo.mime || 'application/octet-stream',
    'Content-Length': String(st.size),
    'Content-Disposition': contentDisposition(photo.filename),
    'Cache-Control': 'private, no-store',
  });
  await new Promise((resolve, reject) => {
    fs.createReadStream(abs).on('error', reject).pipe(res).on('finish', resolve).on('error', reject);
  });
}

/**
 * "Original" for someone other than the owner: still images are re-rendered at full size with
 * the owner's edits and no metadata (so no GPS); videos are sent as they are.
 */
export async function sendCleanOriginal(res, photo, { stripLocation = true } = {}) {
  if (photo.media_type === 'video' || (!stripLocation && !photo.edits)) return sendOriginal(res, photo);
  const buf = await renderQueue(async () => render(await sourceFor(photo), parseEdits(photo.edits), { format: 'jpeg', quality: 95 }));
  const base = path.basename(photo.filename, path.extname(photo.filename));
  res.set({ 'Content-Type': 'image/jpeg', 'Content-Length': String(buf.length), 'Content-Disposition': contentDisposition(`${base}.jpg`), 'Cache-Control': 'private, no-store' });
  res.end(buf);
}

/** A safe file name for a zip entry: no folders, no "..", whatever separators the uploader used. */
const zipEntryName = (n) => (String(n).split(/[\\/]/).pop() || 'file').replace(/^\.+/, '').replace(/[\x00-\x1f]/g, '').slice(0, 200) || 'file';

export async function sendZip(res, photos, zipName) {
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition(zipName), 'Cache-Control': 'no-store' });
  const zip = new ZipArchive({ store: true });
  zip.on('warning', () => {});
  zip.on('error', () => res.destroy());
  zip.pipe(res);
  const used = new Set();
  for (const p of photos) {
    let name = zipEntryName(p.filename);
    const ext = path.extname(name), base = path.basename(name, ext);
    for (let i = 1; used.has(name.toLowerCase()); i++) name = `${base} (${i})${ext}`;
    used.add(name.toLowerCase());
    try {
      const abs = resolveSafe(p.rel_path);
      await fsp.access(abs);
      zip.file(abs, { name });
    } catch {}
  }
  await zip.finalize();
}

/** Permanently remove photos (DB rows, cache, and NAS files we manage). */
export async function purgePhotos(rows) {
  for (const p of rows) {
    db.prepare('DELETE FROM photos WHERE id = ?').run(p.id);
    purgePhoto(p.id);
    forgetPhotos([p.id]);
    dropTranscode(p.id);
    forgetFaces([p.id]);
    await removeSidecar(p);
    if (p.managed) await removeOriginal(p.rel_path).catch((e) => console.warn('[purge]', p.rel_path, e.message));
  }
}

export function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

export function escapeLike(s) {
  return `%${String(s).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}
