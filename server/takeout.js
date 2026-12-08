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
import { ALL_EXT } from './media.js';
import { parseSidecar, planImport, isAlbumMeta } from '../public/js/takeout-plan.js';
import { ingestFile } from './ingest.js';
import { hashFile } from './library.js';
import { nudgeGeocoder } from './geocode.js';
import { createRun, updateRun } from './import-runs.js';
import { LIB } from './shared-library.js';

db.exec(`CREATE TABLE IF NOT EXISTS takeout_files (
  owner_id INTEGER NOT NULL,
  source TEXT NOT NULL,          -- zip name + entry path, or the file's path on the share
  photo_id TEXT,                 -- NULL when the file was skipped on purpose
  PRIMARY KEY (owner_id, source)
)`);
// The file's content fingerprint (SHA-256), so a re-run only skips a file whose bytes match.
if (!db.prepare('PRAGMA table_info(takeout_files)').all().some((c) => c.name === 'hash')) db.exec('ALTER TABLE takeout_files ADD COLUMN hash TEXT');

// The naming rules, sidecar matching and album detection live in a module shared with
// the browser import (public/js/takeout-plan.js).
export { parseSidecar, sidecarMatcher } from '../public/js/takeout-plan.js';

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

/** The NAS job's counters in the shape the run history keeps. */
const runStats = (j) => ({
  total: j.media, done: j.processed, imported: j.imported, duplicates: j.duplicates, already: j.alreadyDone, failed: j.failed,
  albumsCreated: j.albumsCreated, albumPhotos: j.albumPhotos, skipped: j.skippedEdited + j.skippedLive + j.skippedTrash,
});

export function startTakeout({ relPath, ownerId, includeEdited = false, includeLiveVideos = true, tzOffset = 0, startedBy = null }) {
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
  j.runId = createRun({ kind: 'nas', ownerId, startedBy, label: j.path, stats: runStats(j) });
  const beat = setInterval(() => updateRun(j.runId, { stats: runStats(j) }), 3000);
  run(j, absRoot, tzOffset)
    .catch((e) => { j.error = e.message; console.warn('[takeout]', e); })
    .finally(() => {
      clearInterval(beat);
      j.running = false; j.finishedAt = now(); j.current = null; j.phase = 'done';
      updateRun(j.runId, { stats: runStats(j), state: j.error ? 'failed' : j.cancelled ? 'stopped' : 'finished', error: j.error });
    });
  return takeoutStatus();
}
export function cancelTakeout() { if (job?.running) job.cancelled = true; }

async function run(j, absRoot, tzOffset) {
  const storageRoot = resolveSafe('.');
  const owner = db.prepare('SELECT id, username FROM users WHERE id = ?').get(j.ownerId);
  if (!owner) throw new Error('Unknown user');
  try { await fsp.access(absRoot); } catch { throw new Error(`Folder not found on the share: ${j.path}`); }

  const zips = [];
  try {
    await openZips(j, absRoot, storageRoot, zips);
    const folders = await readFolders(j, absRoot, storageRoot, zips);
    if (!folders) return;
    const plan = planImport(folders, { includeEdited: j.includeEdited, includeLiveVideos: j.includeLiveVideos });
    j.albumsFound = new Set(plan.filter((m) => m.album).map((m) => m.album.title)).size;

    // Pass 2: import, in plan order.
    j.phase = 'importing';
    const tmpDir = path.join(config.cacheDir, 'tmp');
    const albumIds = new Map();
    for (const m of plan) {
      if (!storageHealth().online) throw new Error('Photo storage (NAS) went offline; run the import again to continue');
      if (j.cancelled) return;
      j.processed++;
      j.current = m.source;
      if (m.skip) { j[{ trash: 'skippedTrash', edited: 'skippedEdited', live: 'skippedLive' }[m.skip]]++; continue; }
      let tmp = null;
      try {
        const r = await importItem({
          owner, source: m.source, name: m.name, size: m.size, sidecar: m.sidecar, album: m.album, tzOffset, albumIds,
          getFile: async () => {
            if (!m.zipRef) return m.abs;
            // Don't let one oversized (or lying) entry fill the cache disk.
            if (m.size > config.maxUploadBytes) throw new Error(`larger than ${config.maxUploadBytes / 1048576} MB`);
            tmp = path.join(tmpDir, `takeout-${crypto.randomBytes(6).toString('hex')}${path.extname(m.name).toLowerCase()}`);
            await pipeline(await entryStream(m.zipRef.zip, m.zipRef.entry), fs.createWriteStream(tmp));
            return tmp;
          },
        });
        countResult(j, r);
      } catch (e) {
        j.failed++;
        pushError(j, m.source, e.message);
      } finally {
        if (tmp) await fsp.unlink(tmp).catch(() => {});
      }
    }
  } finally {
    for (const z of zips) try { z.zip.close(); } catch {}
  }
}

/** Open every .zip under the export folder (into zips, so the caller can close them). */
async function openZips(j, absRoot, storageRoot, zips) {
  const zipFiles = [];
  for await (const abs of walkFiles(absRoot, path.join(storageRoot, 'originals'))) if (/\.zip$/i.test(abs)) zipFiles.push(abs);
  zipFiles.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const f of zipFiles) {
    try { zips.push({ name: path.relative(storageRoot, f).split(path.sep).join('/'), zip: await openZip(f) }); } catch (e) { pushError(j, path.basename(f), `Not a readable zip: ${e.message}`); }
  }
  j.zips = zips.length;
}

/** Pass 1: sidecars, album descriptions, and the list of media files per folder (null if cancelled). */
async function readFolders(j, absRoot, storageRoot, zips) {
  const folders = new Map(); // dir → { sidecars: [], meta, media: [] }
  const folder = (d) => folders.get(d) || folders.set(d, { sidecars: [], meta: null, media: [] }).get(d);
  for await (const f of allFiles(absRoot, storageRoot, zips)) {
    if (j.cancelled) return null;
    const ext = path.extname(f.name).toLowerCase();
    if (ext === '.json') {
      if (f.size > 1e6) continue;
      let data;
      try { data = JSON.parse((f.zip ? await readEntry(f.zip, f.entry) : await fsp.readFile(f.abs)).toString('utf8')); } catch { continue; }
      if (isAlbumMeta(f.name, data)) { folder(f.dir).meta = data; continue; }
      const sc = parseSidecar(data);
      if (sc) { folder(f.dir).sidecars.push({ name: f.name, data: sc }); j.sidecars++; }
    } else if (ALL_EXT.has(ext)) {
      folder(f.dir).media.push({ ...f, zip: undefined, entry: undefined, zipRef: f.zip ? { zip: f.zip, entry: f.entry } : null });
      j.media++;
    }
    j.current = f.source;
  }
  return folders;
}

/**
 * Read an export on the share again and list each file's Google caption, keyed the way
 * the import remembered the file (takeout_files.source). Nothing is imported or changed.
 * progress: an object whose counters (zips, sidecars, media, current) are updated as it reads.
 */
export async function takeoutCaptions(relPath, progress = {}) {
  const storageRoot = resolveSafe('.');
  const absRoot = resolveSafe(relPath || '.');
  try { await fsp.access(absRoot); } catch { throw Object.assign(new Error(`Folder not found on the share: ${relPath || '/'}`), { status: 400 }); }
  const j = Object.assign(progress, { zips: 0, sidecars: 0, media: 0, errors: [], cancelled: false });
  const zips = [];
  try {
    await openZips(j, absRoot, storageRoot, zips);
    const folders = await readFolders(j, absRoot, storageRoot, zips);
    if (!folders) return [];
    return planImport(folders, { includeEdited: true, includeLiveVideos: true })
      .filter((m) => !m.skip && m.sidecar?.description)
      .map((m) => ({ source: m.source, description: m.sidecar.description }));
  } finally {
    for (const z of zips) try { z.zip.close(); } catch {}
  }
}

function pushError(j, file, error) {
  if (j.errors.length < 200) j.errors.push({ file, error });
}

export function countResult(j, r) {
  if (r.status === 'imported') j.imported++;
  else if (r.status === 'duplicate') j.duplicates++;
  else j.alreadyDone++;
  if (r.status !== 'already') { if (r.withSidecar) j.withSidecar++; else j.withoutSidecar++; }
  if (r.albumCreated) j.albumsCreated++;
  j.albumPhotos += r.albumAdded || 0;
}

const seenStmt = () => db.prepare('SELECT photo_id, hash FROM takeout_files WHERE owner_id = ? AND source = ?');
export const takeoutSeen = (ownerId, source) => seenStmt().get(ownerId, source);
export const isHash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/**
 * Was this exact file (same place in the export AND same contents) imported before?
 * Rows from before fingerprints were kept are checked against the photo they point to;
 * only when that photo has since been deleted for good is the earlier record trusted as is.
 */
export function takeoutDone(ownerId, source, hash) {
  const seen = takeoutSeen(ownerId, source);
  if (!seen) return null;
  const known = seen.hash || (seen.photo_id && db.prepare('SELECT hash FROM photos WHERE id = ?').get(seen.photo_id)?.hash) || null;
  return known === null || known === hash ? seen : null;
}

/** A photo in the library with exactly these bytes. */
export const libraryHas = (hash) => db.prepare('SELECT * FROM photos WHERE owner_id = ? AND hash = ? AND deleted_at IS NULL').get(LIB, hash);

/**
 * Import one file of an export (NAS or browser upload). getFile() returns a path to the
 * file's bytes, or null when the caller has none (then only an earlier import can be linked).
 * hash: the browser's fingerprint of a file it didn't re-send (an album copy); only used to link to identical bytes.
 * Returns { status: 'imported'|'duplicate'|'already'|'gone', photoId, withSidecar, albumAdded, albumCreated }.
 */
export async function importItem({ owner, source, name, size, sidecar, album, tzOffset = 0, albumIds = new Map(), getFile, hash: claimed = null }) {
  const remember = db.prepare('INSERT OR REPLACE INTO takeout_files (owner_id, source, photo_id, hash) VALUES (?, ?, ?, ?)');
  const out = { status: 'already', photoId: null, withSidecar: !!sidecar, albumAdded: 0, albumCreated: false };
  // Files are matched by their contents only, never by name: hash the bytes we were given,
  // or (for an album copy the browser didn't re-send) the fingerprint it computed.
  const file = (await getFile?.()) || null;
  const hash = file ? await hashFile(file) : isHash(claimed) ? claimed : null;
  if (!hash) throw Object.assign(new Error('File needed'), { status: 400 });
  const prev = takeoutDone(owner.id, source, hash);
  if (prev) {
    // Imported on an earlier run: don't import again, even if it has since been deleted
    // from the library (that was deliberate), but keep album membership.
    if (!prev.hash) remember.run(owner.id, source, prev.photo_id, hash);
    if (!prev.photo_id || !db.prepare('SELECT 1 FROM photos WHERE id = ? AND deleted_at IS NULL').get(prev.photo_id)) return { ...out, status: 'gone' };
    out.photoId = prev.photo_id;
  } else if (file) {
    const { row, duplicate } = await ingestFile({ file, owner, name, fallbackTime: sidecar?.takenAt ?? undefined, tzOffset, size, hash });
    out.photoId = row.id;
    out.status = duplicate ? 'duplicate' : 'imported';
    if (sidecar) applySidecar(row, sidecar);
    remember.run(owner.id, source, row.id, hash);
  } else {
    // Not sent: only allowed when a photo with exactly these bytes is already in the library.
    const row = libraryHas(hash);
    if (!row) throw Object.assign(new Error('File needed'), { status: 400 });
    out.photoId = row.id;
    out.status = 'linked';
    if (sidecar) applySidecar(row, sidecar);
    remember.run(owner.id, source, row.id, hash);
  }
  // A Live Photo's clip is shown through its still, so it isn't added to albums itself.
  if (album && !db.prepare('SELECT live_photo_id FROM photos WHERE id = ?').get(out.photoId)?.live_photo_id) {
    let albumId = albumIds.get(album.title);
    if (!albumId) {
      const r = albumFor(owner, album);
      albumId = r.id; out.albumCreated = r.created;
      albumIds.set(album.title, albumId);
    }
    out.albumAdded = db.prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_by, added_at) VALUES (?, ?, ?, ?)').run(albumId, out.photoId, owner.id, now()).changes;
    if (out.albumAdded) db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(now(), albumId);
  }
  return out;
}

/** Reuse this user's album of the same name (so re-running doesn't duplicate), or create it. */
function albumFor(owner, album) {
  const a = db.prepare('SELECT id FROM albums WHERE owner_id = ? AND title = ?').get(LIB, album.title);
  if (a) return { id: a.id, created: false };
  const id = newId();
  db.prepare('INSERT INTO albums (id, owner_id, created_by, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, LIB, owner.id, album.title, album.description, now(), now());
  return { id, created: true };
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
