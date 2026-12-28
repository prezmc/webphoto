// Shared photo helpers: serialisation, access checks, file responses.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ZipArchive } from 'archiver';
import { db, httpError } from './db.js';
import { outputSize } from '../public/js/edits-math.js';
import { parseEdits, VARIANTS, render } from './imaging.js';
import { getDerivative, purgePhoto, cacheKey, sourceFor, renderQueue, semaphore } from './cache.js';
import { resolveSafe, removeOriginal } from './storage.js';
import { forgetPhotos } from './smart.js';
import { forgetFaces } from './faces.js';
import { isWebPlayable } from './media.js';
import { ensureTranscode, dropTranscode, cleanVideo } from './video.js';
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

/** Stream a video with HTTP range support; compat=true serves an H.264 transcode, clean=true never sends the file's metadata (location). */
export async function sendVideo(req, res, photo, { compat = false, clean = false } = {}) {
  if (photo.media_type !== 'video') throw httpError(404, 'Not a video');
  let file, type = photo.mime;
  if (compat || !isWebPlayable(photo)) {
    const t = await ensureTranscode(photo);
    if (!t.ready) return res.status(202).json({ status: t.error ? 'failed' : 'processing', error: t.error ? 'This video could not be converted for the browser' : undefined });
    file = t.file; type = 'video/mp4';
  } else {
    file = clean ? await cleanVideo(photo) : resolveSafe(photo.rel_path);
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

export async function sendOriginal(res, photo, abs = resolveSafe(photo.rel_path)) {
  let st;
  try { st = await fsp.stat(abs); } catch { throw httpError(503, 'Original file is not reachable on the NAS'); }
  res.set({
    'Content-Type': photo.mime || 'application/octet-stream',
    'Content-Length': String(st.size),
    'Content-Disposition': contentDisposition(photo.filename),
    'Cache-Control': 'private, no-store',
  });
  if (res.destroyed) return; // gone already
  await new Promise((resolve, reject) => {
    const file = fs.createReadStream(abs).on('error', reject);
    // A cancelled download closes the response without finishing it: close the file too.
    res.on('close', () => { file.destroy(); resolve(); });
    file.pipe(res).on('finish', resolve).on('error', reject);
  });
}

/**
 * "Original" for someone other than the owner: still images are re-rendered at full size with
 * the owner's edits and no metadata (so no GPS); videos are copied without metadata.
 */
export async function sendCleanOriginal(res, photo, { stripLocation = true } = {}) {
  const c = await cleanCopy(photo, stripLocation);
  if (c.file) return sendOriginal(res, { ...photo, filename: c.name }, c.file);
  const { buf } = c;
  res.set({ 'Content-Type': 'image/jpeg', 'Content-Length': String(buf.length), 'Content-Disposition': contentDisposition(c.name), 'Cache-Control': 'private, no-store' });
  res.end(buf);
}

/** What someone other than the owner downloads: { name, file } or { name, buf }. Throws rather than fall back to a file with its location. */
async function cleanCopy(photo, stripLocation) {
  const ext = path.extname(photo.filename), base = path.basename(photo.filename, ext);
  if (photo.media_type === 'video') {
    if (!stripLocation) return { name: photo.filename, file: resolveSafe(photo.rel_path) };
    const file = await cleanVideo(photo);
    return { name: path.extname(file) === '.mkv' ? `${base}.mkv` : photo.filename, file };
  }
  if (!stripLocation && !photo.edits) return { name: photo.filename, file: resolveSafe(photo.rel_path) };
  // The source is fetched outside the render slot: decoding HEIC/RAW needs a slot of its own.
  const src = await sourceFor(photo);
  return { name: `${base}.jpg`, buf: await renderQueue(() => render(src, parseEdits(photo.edits), { format: 'jpeg', quality: 95 })) };
}

// Zips for visitors re-render every photo: few at a time over all zips, so pages keep loading meanwhile.
const zipQueue = semaphore(2);

/** A safe file name for a zip entry: no folders, no "..", whatever separators the uploader used. */
const zipEntryName = (n) => (String(n).split(/[\\/]/).pop() || 'file').replace(/^\.+/, '').replace(/[\x00-\x1f]/g, '').slice(0, 200) || 'file';

/** clean: { stripLocation } for people other than the owner (see sendCleanOriginal); without it, the original files. */
export async function sendZip(res, photos, zipName, { clean = null } = {}) {
  if (res.destroyed) return; // gone already
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition(zipName), 'Cache-Control': 'no-store' });
  const zip = new ZipArchive({ store: true });
  zip.on('warning', () => {});
  zip.on('error', () => res.destroy());
  zip.pipe(res);
  const add = zipAdder(res, zip);
  const used = new Set();
  const unique = (filename) => {
    let name = zipEntryName(filename);
    const ext = path.extname(name), base = path.basename(name, ext);
    for (let i = 1; used.has(name.toLowerCase()); i++) name = `${base} (${i})${ext}`;
    used.add(name.toLowerCase());
    return name;
  };
  if (clean) return sendCleanZip(add, photos, unique, clean);
  for (const p of photos) {
    if (add.gone) return;
    const name = unique(p.filename);
    let file, stats;
    try { file = resolveSafe(p.rel_path); stats = await fsp.stat(file); } catch { continue; }
    await add({ file, stats }, name);
  }
  await add.finish();
}

/**
 * Adds entries to a zip one at a time. When the visitor cancels, it closes the file being
 * read (the zip library leaves it open) and stops: check `gone` between entries.
 */
function zipAdder(res, zip) {
  let open = null;
  const closed = new Promise((r) => res.once('close', () => { add.gone = true; open?.destroy(); zip.abort(); r(); }));
  async function add({ file, stats, buf }, name) {
    if (add.gone) return;
    const done = new Promise((r) => zip.once('entry', r));
    if (file) open = fs.createReadStream(file).on('error', () => res.destroy());
    zip.append(file ? open : buf, { name, stats });
    await Promise.race([done, closed]);
  }
  add.gone = false;
  add.finish = () => (add.gone ? undefined : Promise.race([zip.finalize(), closed]));
  return add;
}

/** One photo at a time (the next is prepared while one is sent), so a big album never sits in memory. */
async function sendCleanZip(add, photos, unique, { stripLocation }) {
  const prepare = (p) => p && zipQueue(async () => {
    if (add.gone) return null;
    try {
      const c = await cleanCopy(p, stripLocation);
      if (c.file) c.stats = await fsp.stat(c.file);
      return c;
    } catch (e) { console.warn(`[zip] left out ${p.id}: ${e.message}`); return null; }
  });
  const missing = [];
  let next = prepare(photos[0]);
  for (let i = 0; i < photos.length && !add.gone; i++) {
    const c = await next;
    next = prepare(photos[i + 1]);
    if (add.gone) break;
    if (!c) { missing.push(photos[i].filename); continue; }
    await add(c, unique(c.name));
  }
  if (missing.length) await add({ buf: `These files could not be included:\n\n${missing.join('\n')}\n` }, unique('Not included.txt'));
  await add.finish();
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
