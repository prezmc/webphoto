// One place that turns a file into a library item: used by browser uploads,
// NAS imports (in place) and WebDAV phone backup.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, now, newId, httpError } from './db.js';
import { storeOriginal, resolveSafe } from './storage.js';
import { readMetadata, render, VARIANTS } from './imaging.js';
import { primeDerivative, primeSource, decodeSource, renderQueue } from './cache.js';
import { mediaKind, probeVideo, videoMime, tools, looksLikeHeif } from './media.js';
import { hashFile } from './library.js';
import { nudgeIndexer } from './smart.js';
import { prewarm } from './prewarm.js';
import { dhash } from './duplicates.js';
import { pairLive } from './live.js';
import { nudgeGeocoder } from './geocode.js';
import { readSidecar } from './xmp.js';
import { LIB } from './shared-library.js';

export class UnsupportedMedia extends Error {}

/** Read metadata and produce the decoded source (if needed) + thumbnail for a local file. */
export async function analyse(file, name) {
  let kind = mediaKind(name);
  if (!kind) throw new UnsupportedMedia('Not a supported photo or video file');
  // An iPhone photo saved with a .jpg name is still HEIC inside: decode it as one.
  if (kind === 'image' && await looksLikeHeif(file).catch(() => false)) kind = 'heic';
  let meta, source = null;
  if (kind === 'video') {
    if (!tools.ffprobe || !tools.ffmpeg) throw new UnsupportedMedia('Video support needs ffmpeg, which is not installed on this server');
    const v = await probeVideo(file);
    source = await renderQueue(() => decodeSource(file, 'video', { duration: v.duration }));
    meta = { ...v, mime: videoMime(name), mediaType: 'video' };
  } else if (kind === 'heic' || kind === 'raw') {
    const exifOnly = await readMetadata(file).catch(() => null); // EXIF (sharp can't decode the pixels)
    source = await renderQueue(() => decodeSource(file, kind, { orientation: exifOnly?.orientation }));
    meta = await readMetadata(file, { decoded: source });
    meta.mime = kind === 'heic' ? 'image/heic' : `image/x-raw-${path.extname(name).slice(1).toLowerCase()}`;
    meta.mediaType = 'image';
  } else {
    meta = await readMetadata(file);
    meta.mediaType = 'image';
  }
  const thumb = await renderQueue(() => render(source || file, null, VARIANTS.thumb));
  return { kind, meta, source, thumb };
}

/**
 * Add a file to a user's library.
 *  file      local path to read (a temp upload, or the NAS file itself for in-place imports)
 *  inPlace   rel_path of an existing NAS file to index without copying (managed = 0)
 *  fallbackTime  ms timestamp to use when the file has no capture date
 * Returns { row, duplicate }.
 */
export async function ingestFile({ file, owner, name, inPlace = null, fallbackTime, tzOffset = 0, size, hash: known = null }) {
  const hash = known || await hashFile(file);
  // Everything goes into the shared library; owner is who added it (and whose folder it's filed in).
  const dup = db.prepare('SELECT * FROM photos WHERE owner_id = ? AND hash = ? AND deleted_at IS NULL').get(LIB, hash);
  if (dup) return { row: dup, duplicate: true };

  let a;
  try { a = await analyse(file, name); } catch (e) {
    if (e instanceof UnsupportedMedia) throw httpError(415, e.message);
    console.warn(`[ingest] could not read ${name}: ${e.message}`);
    throw httpError(415, 'Could not read this file: it may be damaged or in an unsupported format');
  }
  const { meta } = a;
  let takenAt = typeof meta.takenAt === 'number' ? meta.takenAt : null;
  if (!takenAt && meta.takenAt?.utc) takenAt = meta.takenAt.utc - tzOffset * 60000; // video UTC → wall clock
  if (!takenAt) takenAt = (fallbackTime || now()) - tzOffset * 60000;
  if (size == null) size = (await fsp.stat(file)).size;

  const relPath = inPlace || await storeOriginal(file, owner.username, takenAt, name);
  const id = newId();
  db.prepare(`INSERT INTO photos (id, owner_id, rel_path, managed, filename, mime, size, width, height, hash, taken_at, uploaded_at,
    camera_make, camera_model, lens, iso, exposure, aperture, focal_length, gps_lat, gps_lng, media_type, duration, video_codec, uploaded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, LIB, relPath, inPlace ? 0 : 1, path.basename(name), meta.mime, size, meta.width, meta.height, hash, takenAt, now(),
    meta.cameraMake ?? null, meta.cameraModel ?? null, meta.lens ?? null, meta.iso ?? null, meta.exposure ?? null, meta.aperture ?? null,
    meta.focalLength ?? null, meta.gpsLat ?? null, meta.gpsLng ?? null, meta.mediaType, meta.duration ?? null, meta.codec ?? null, owner.id,
  );
  const row = db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
  if (a.source) await primeSource(row, a.source).catch(() => {});
  await primeDerivative(row, 'thumb', a.thumb).catch(() => {});
  if (meta.mediaType === 'image') {
    try { row.dhash = await dhash(a.thumb); db.prepare('UPDATE photos SET dhash = ? WHERE id = ?').run(row.dhash, id); } catch {}
  }
  if (inPlace) await adoptSidecar(row, LIB).catch(() => {});
  const paired = pairLive(row);
  nudgeGeocoder();
  prewarm(row.id);
  nudgeIndexer();
  if (paired) Object.assign(row, db.prepare('SELECT * FROM photos WHERE id = ?').get(id));
  return { row, duplicate: false };
}

/** Files indexed in place may already have an .xmp beside them (another app's, or ours
 *  from before a database restore): take over its caption, tags and rating. */
async function adoptSidecar(row, ownerId) {
  const x = await readSidecar(resolveSafe(row.rel_path));
  if (!x) return;
  if (x.description) db.prepare('UPDATE photos SET description = ? WHERE id = ?').run(x.description.slice(0, 2000), row.id);
  if (x.favorite) db.prepare('UPDATE photos SET favorite = 1 WHERE id = ?').run(row.id);
  for (const name of x.tags.slice(0, 50)) {
    const n = name.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!n) continue;
    db.prepare('INSERT OR IGNORE INTO tags (owner_id, name, created_at) VALUES (?, ?, ?)').run(ownerId, n, now());
    const t = db.prepare('SELECT id FROM tags WHERE owner_id = ? AND name = ?').get(ownerId, n);
    db.prepare('INSERT OR IGNORE INTO photo_tags (photo_id, tag_id) VALUES (?, ?)').run(row.id, t.id);
  }
  Object.assign(row, db.prepare('SELECT * FROM photos WHERE id = ?').get(row.id));
}
