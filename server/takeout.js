// Import a Google Photos export from Google Takeout (takeout.google.com).
//
// Takeout gives you, per album and per year, folders of original files plus a JSON
// "sidecar" for each file holding what Google knows about it (date taken, location,
// description, favourite, archived/trashed). Album folders also have metadata.json
// with the album's title and description. The same photo appears once per folder it
// is in, so a photo in three albums is in the zip four times.
//
// This works on a folder on the NAS holding either the .zip files exactly as Google
// produced them (read directly, nothing to unzip) or the extracted folders, or both.
//
//   1. Read every sidecar and album description (small JSON files) from all sources.
//   2. Import each media file once (a Live Photo's clip is paired with its still): identical files are stored once (by hash), the
//      sidecar fills in what the file itself lacks, and the photo is added to the
//      album(s) whose folders it appeared in.
// Every imported source file is remembered, so the import can be stopped and re-run.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { config } from './config.js';
import { db, now, newId } from './db.js';
import { resolveSafe, storageHealth } from './storage.js';
import { ALL_EXT, VIDEO_EXT } from './media.js';
import { ingestFile } from './ingest.js';
import { nudgeGeocoder } from './geocode.js';

db.exec(`CREATE TABLE IF NOT EXISTS takeout_files (
  owner_id INTEGER NOT NULL,
  source TEXT NOT NULL,          -- zip name + entry path, or the file's path on the share
  photo_id TEXT,                 -- NULL when the file was skipped on purpose
  PRIMARY KEY (owner_id, source)
)`);

// ---------------------------------------------------------------------------------
// Folder and file naming rules (Google localises some of these).

/** "Photos from 2019" folders hold everything from that year; they are not albums. */
const YEAR_FOLDER = /^(photos from|fotos von|fotos de|photos de|foto dal|foto's uit|zdjęcia z|фото за|fotky z) \d{4}$/i;
/** Folders that are never albums. */
const SPECIAL_FOLDER = /^(trash|bin|papierkorb|corbeille|papelera|cestino|prullenbak|archive|archiv|archivo|archivio|failed videos)$/i;
/** "IMG_1234-edited.jpg": Google's edited copy of IMG_1234.jpg. */
const EDITED = /-(edited|bearbeitet|modifié|editado|modificato|bewerkt|redigerad|edytowane|изменено)(?=(\(\d+\))?\.[^.]+$)/i;

const lower = (s) => s.toLocaleLowerCase('en');
const stemOf = (n) => n.slice(0, n.length - path.extname(n).length);
const withNumber = (name, n) => `${stemOf(name)}(${n})${path.extname(name)}`;

/** Fields we use from a sidecar, or null if the JSON isn't a photo sidecar. */
export function parseSidecar(j) {
  if (!j || typeof j !== 'object' || typeof j.title !== 'string') return null;
  if (!j.photoTakenTime && !j.creationTime) return null;
  const ts = +(j.photoTakenTime?.timestamp || j.creationTime?.timestamp);
  const geo = [j.geoData, j.geoDataExif].find((g) => g && (g.latitude || g.longitude));
  return {
    title: j.title,
    takenAt: Number.isFinite(ts) && ts > 0 ? ts * 1000 : null,
    lat: geo ? +geo.latitude : null,
    lng: geo ? +geo.longitude : null,
    description: typeof j.description === 'string' && j.description.trim() ? j.description.trim().slice(0, 2000) : null,
    favorite: j.favorited === true,
    archived: j.archived === true,
    trashed: j.trashed === true,
  };
}

/**
 * Match media files in one folder to their sidecars. Handles Takeout's quirks:
 *  - sidecar names: "a.jpg.json", "a.jpg.supplemental-metadata.json", and the same cut
 *    short to fit a 51-character limit ("a.jpg.supplemental-meta.json", "a.jp.json")
 *  - duplicate names: "a(1).jpg" ↔ "a.jpg(1).json" / "a.jpg.supplemental-metadata(1).json"
 *  - long file names cut short, matched through the sidecar's "title" (original name)
 *  - "-edited" copies and Live Photo videos share the original photo's sidecar.
 * sidecars: [{ name, data }] → returns lookup(mediaName) → data | null
 */
export function sidecarMatcher(sidecars) {
  const byKey = new Map();
  const byStem = new Map();
  const list = [];
  for (const { name, data } of sidecars) {
    const m = name.match(/\((\d+)\)\.json$/i);
    const key = m ? withNumber(data.title, m[1]) : data.title;
    if (!byKey.has(lower(key))) byKey.set(lower(key), data);
    if (!m && !byStem.has(lower(stemOf(data.title)))) byStem.set(lower(stemOf(data.title)), data);
    // What the sidecar's own file name says it belongs to, minus "(n)" and ".json".
    list.push({ base: lower(name.replace(/(\(\d+\))?\.json$/i, '')), num: m?.[1] || null, data });
  }
  return function lookup(mediaName) {
    const n = lower(mediaName);
    if (byKey.has(n)) return byKey.get(n);
    // Edited copy → the original's sidecar.
    const unedited = n.replace(EDITED, '');
    if (unedited !== n && byKey.has(unedited)) return byKey.get(unedited);
    // Live Photo video (IMG_1.MP4) → the photo's sidecar (IMG_1.HEIC).
    if (VIDEO_EXT.has(path.extname(n)) && byStem.has(stemOf(n))) return byStem.get(stemOf(n));
    // Sidecar file names cut short: "<media name>.supplemental-metadata" truncated.
    const num = n.match(/\((\d+)\)\.[^.]+$/)?.[1] || null;
    const plain = num ? n.replace(`(${num})`, '') : n;
    const full = `${plain}.supplemental-metadata`;
    let best = null;
    for (const s of list) {
      if (s.num !== num) continue;
      if (full.startsWith(s.base) && s.base.length >= Math.min(plain.length, 40) && (!best || s.base.length > best.base.length)) best = s;
    }
    if (best) return best.data;
    // Media file name cut short: the sidecar's title (original name) starts with it.
    const st = stemOf(plain);
    if (st.length >= 30) {
      for (const s of list) {
        if (s.num === num && lower(path.extname(s.data.title)) === path.extname(plain) && lower(s.data.title).startsWith(st)) return s.data;
      }
    }
    return null;
  };
}

/** Classify a folder: { album: title|null, skip: bool } */
function folderKind(dirName, meta) {
  if (SPECIAL_FOLDER.test(dirName)) return { album: null, skip: /^(trash|bin|papierkorb|corbeille|papelera|cestino|prullenbak)$/i.test(dirName) };
  if (YEAR_FOLDER.test(dirName)) return { album: null, skip: false };
  if (!meta) return { album: null, skip: false };
  const title = (typeof meta.title === 'string' && meta.title.trim()) || dirName;
  if (YEAR_FOLDER.test(title)) return { album: null, skip: false };
  return { album: title.slice(0, 120), description: typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim().slice(0, 2000) : null, skip: false };
}

// ---------------------------------------------------------------------------------
// Sources: zips read in place, and extracted folders.

const openZip = (file) => new Promise((resolve, reject) =>
  yauzl.open(file, { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true }, (e, z) => (e ? reject(e) : resolve(z))));

async function* zipEntries(zip) {
  const queue = [];
  let wake = null, done = false, error = null;
  zip.on('entry', (e) => { queue.push(e); wake?.(); });
  zip.on('end', () => { done = true; wake?.(); });
  zip.on('error', (e) => { error = e; wake?.(); });
  zip.readEntry();
  while (true) {
    if (error) throw error;
    if (queue.length) { yield queue.shift(); zip.readEntry(); continue; }
    if (done) return;
    await new Promise((r) => { wake = r; });
    wake = null;
  }
}
const entryStream = (zip, entry) => new Promise((resolve, reject) => zip.openReadStream(entry, (e, s) => (e ? reject(e) : resolve(s))));
async function readEntry(zip, entry) {
  const chunks = [];
  for await (const c of await entryStream(zip, entry)) chunks.push(c);
  return Buffer.concat(chunks);
}

async function* walkFiles(dir, skip) {
  if (skip && dir === skip) return; // the library's own files, if pointed at the whole share
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('@') || e.name === '#recycle') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkFiles(full, skip);
    else if (e.isFile()) yield full;
  }
}

/**
 * Every file in the export: { source, dir, name, size, zip?, entry?, abs? }.
 * dir is the folder path inside the export ("Takeout/Google Photos/Trip to Rome"),
 * so a folder split across several zips is treated as one.
 */
async function* allFiles(absRoot, storageRoot, zips) {
  for await (const abs of walkFiles(absRoot, path.join(storageRoot, 'originals'))) {
    const rel = path.relative(absRoot, abs).split(path.sep).join('/');
    if (/\.zip$/i.test(abs)) continue;
    yield { source: path.relative(storageRoot, abs).split(path.sep).join('/'), dir: path.posix.dirname(rel), name: path.posix.basename(rel), abs };
  }
  for (const z of zips) {
    for await (const entry of zipEntries(z.zip)) {
      if (entry.fileName.endsWith('/')) continue;
      yield { source: `${z.name}:${entry.fileName}`, dir: path.posix.dirname(entry.fileName), name: path.posix.basename(entry.fileName), size: entry.uncompressedSize, zip: z.zip, entry };
    }
  }
}

// ---------------------------------------------------------------------------------
// The job.

let job = null;
export const takeoutStatus = () => job && { ...job, folders: undefined, cancel: undefined };

export function startTakeout({ relPath, ownerId, includeEdited = false, includeLiveVideos = true, tzOffset = 0 }) {
  if (job?.running) throw Object.assign(new Error('A Google Photos import is already running'), { status: 409 });
  const absRoot = resolveSafe(relPath || '.');
  job = {
    running: true, phase: 'reading', path: relPath || '/', ownerId, includeEdited, includeLiveVideos,
    zips: 0, sidecars: 0, albumsFound: 0, media: 0, processed: 0,
    imported: 0, duplicates: 0, alreadyDone: 0, withSidecar: 0, withoutSidecar: 0,
    skippedEdited: 0, skippedLive: 0, skippedTrash: 0, failed: 0, albumsCreated: 0, albumPhotos: 0,
    errors: [], current: null, startedAt: now(), finishedAt: null, error: null, cancelled: false,
  };
  const j = job;
  run(j, absRoot, tzOffset)
    .catch((e) => { j.error = e.message; console.warn('[takeout]', e); })
    .finally(() => { j.running = false; j.finishedAt = now(); j.current = null; j.phase = 'done'; });
  return takeoutStatus();
}
export function cancelTakeout() { if (job?.running) job.cancelled = true; }

async function run(j, absRoot, tzOffset) {
  const storageRoot = resolveSafe('.');
  const owner = db.prepare('SELECT id, username FROM users WHERE id = ?').get(j.ownerId);
  if (!owner) throw new Error('Unknown user');
  try { await fsp.access(absRoot); } catch { throw new Error(`Folder not found on the share: ${j.path}`); }

  const zipFiles = [];
  for await (const abs of walkFiles(absRoot, path.join(storageRoot, 'originals'))) if (/\.zip$/i.test(abs)) zipFiles.push(abs);
  zipFiles.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const zips = [];
  try {
    for (const f of zipFiles) {
      try { zips.push({ name: path.relative(storageRoot, f).split(path.sep).join('/'), zip: await openZip(f) }); } catch (e) { pushError(j, path.basename(f), `Not a readable zip: ${e.message}`); }
    }
    j.zips = zips.length;

    // Pass 1: sidecars, album descriptions, and the list of media files per folder.
    const folders = new Map(); // dir → { sidecars: [], meta, media: [] }
    const folder = (d) => folders.get(d) || folders.set(d, { sidecars: [], meta: null, media: [] }).get(d);
    for await (const f of allFiles(absRoot, storageRoot, zips)) {
      if (j.cancelled) return;
      const ext = path.extname(f.name).toLowerCase();
      if (ext === '.json') {
        if (f.size > 1e6) continue;
        let data;
        try { data = JSON.parse((f.zip ? await readEntry(f.zip, f.entry) : await fsp.readFile(f.abs)).toString('utf8')); } catch { continue; }
        if (f.name === 'metadata.json' && data?.title !== undefined && !data.photoTakenTime) { folder(f.dir).meta = data; continue; }
        const sc = parseSidecar(data);
        if (sc) { folder(f.dir).sidecars.push({ name: f.name, data: sc }); j.sidecars++; }
      } else if (ALL_EXT.has(ext)) {
        folder(f.dir).media.push({ ...f, zip: undefined, entry: undefined, zipRef: f.zip ? { zip: f.zip, entry: f.entry } : null });
        j.media++;
      }
      j.current = f.source;
    }
    for (const [dir, f] of folders) {
      f.kind = folderKind(path.posix.basename(dir), f.meta);
      if (f.kind.album) j.albumsFound++;
    }

    // Pass 2: import. Year/unsorted folders first, so a photo's main copy is the one
    // imported and album folders mostly just add album membership.
    j.phase = 'importing';
    const order = [...folders.entries()].sort(([, a], [, b]) => (a.kind.album ? 1 : 0) - (b.kind.album ? 1 : 0));
    const seen = db.prepare('SELECT photo_id FROM takeout_files WHERE owner_id = ? AND source = ?');
    const remember = db.prepare('INSERT OR REPLACE INTO takeout_files (owner_id, source, photo_id) VALUES (?, ?, ?)');
    const albumIds = new Map();
    const tmpDir = path.join(config.cacheDir, 'tmp');

    for (const [dir, f] of order) {
      const lookup = sidecarMatcher(f.sidecars);
      const stems = new Set(f.media.filter((m) => !VIDEO_EXT.has(path.extname(m.name).toLowerCase())).map((m) => lower(stemOf(m.name))));
      let albumId = null;
      if (f.kind.album) albumId = albumIds.get(dir) ?? albumFor(owner, f.kind, albumIds, dir, j);

      for (const m of f.media) {
        if (!storageHealth().online) throw new Error('Photo storage (NAS) went offline; run the import again to continue');
        if (j.cancelled) return;
        j.processed++;
        j.current = m.source;
        const sc = lookup(m.name);
        const isEdited = EDITED.test(m.name);
        const isLiveVideo = VIDEO_EXT.has(path.extname(m.name).toLowerCase()) && stems.has(lower(stemOf(m.name)));
        if (f.kind.skip || sc?.trashed) { j.skippedTrash++; continue; }
        if (isEdited && !j.includeEdited) { j.skippedEdited++; continue; }
        if (isLiveVideo && !j.includeLiveVideos) { j.skippedLive++; continue; }

        // Imported on an earlier run: don't import again, even if it has since been
        // deleted from the library (that was deliberate), but keep album membership.
        const prev = seen.get(owner.id, m.source);
        let photoId = null;
        if (prev) {
          j.alreadyDone++;
          if (!prev.photo_id || !db.prepare('SELECT 1 FROM photos WHERE id = ? AND deleted_at IS NULL').get(prev.photo_id)) continue;
          photoId = prev.photo_id;
        } else {
          let tmp = null;
          try {
            let file = m.abs;
            if (m.zipRef) {
              // Don't let one oversized (or lying) entry fill the cache disk.
              if (m.size > config.maxUploadBytes) throw new Error(`larger than ${config.maxUploadBytes / 1048576} MB`);
              tmp = path.join(tmpDir, `takeout-${crypto.randomBytes(6).toString('hex')}${path.extname(m.name).toLowerCase()}`);
              await pipeline(await entryStream(m.zipRef.zip, m.zipRef.entry), fs.createWriteStream(tmp));
              file = tmp;
            }
            const { row, duplicate } = await ingestFile({
              file, owner, name: m.name, fallbackTime: sc?.takenAt ?? undefined, tzOffset, size: m.size,
            });
            photoId = row.id;
            if (duplicate) j.duplicates++; else j.imported++;
            if (sc) { applySidecar(row, sc); j.withSidecar++; } else j.withoutSidecar++;
            remember.run(owner.id, m.source, photoId);
          } catch (e) {
            j.failed++;
            pushError(j, m.source, e.message);
            continue;
          } finally {
            if (tmp) await fsp.unlink(tmp).catch(() => {});
          }
        }
        // A Live Photo's clip is shown through its still, so it isn't added to albums itself.
        if (albumId && !db.prepare('SELECT live_photo_id FROM photos WHERE id = ?').get(photoId)?.live_photo_id) {
          const added = db.prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_by, added_at) VALUES (?, ?, ?, ?)').run(albumId, photoId, owner.id, now()).changes;
          j.albumPhotos += added;
        }
      }
      if (albumId) db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(now(), albumId);
    }
  } finally {
    for (const z of zips) try { z.zip.close(); } catch {}
  }
}

function pushError(j, file, error) {
  if (j.errors.length < 200) j.errors.push({ file, error });
}

/** Reuse this user's album of the same name (so re-running doesn't duplicate), or create it. */
function albumFor(owner, kind, albumIds, dir, j) {
  let a = db.prepare('SELECT id FROM albums WHERE owner_id = ? AND title = ?').get(owner.id, kind.album);
  if (!a) {
    const id = newId();
    db.prepare('INSERT INTO albums (id, owner_id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, owner.id, kind.album, kind.description, now(), now());
    a = { id };
    j.albumsCreated++;
  }
  albumIds.set(dir, a.id);
  return a.id;
}

/** Fill in what the file itself didn't have; never overwrite what's already there. */
function applySidecar(row, sc) {
  const sets = [], vals = [];
  if (row.gps_lat == null && sc.lat != null && sc.lng != null && Math.abs(sc.lat) <= 90 && Math.abs(sc.lng) <= 180) { sets.push('gps_lat = ?', 'gps_lng = ?'); vals.push(sc.lat, sc.lng); }
  if (!row.description && sc.description) { sets.push('description = ?'); vals.push(sc.description); }
  if (sc.favorite && !row.favorite) sets.push('favorite = 1');
  if (sc.archived && !row.archived) sets.push('archived = 1');
  if (sets.length) db.prepare(`UPDATE photos SET ${sets.join(', ')} WHERE id = ?`).run(...vals, row.id);
  if (sets.some((s) => s.startsWith('gps_lat'))) { db.prepare('UPDATE photos SET place_country = NULL WHERE id = ?').run(row.id); nudgeGeocoder(); }
}
