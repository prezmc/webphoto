import { Router } from 'express';
import multer from 'multer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { db, now, audit, httpError } from '../db.js';
import { viewCounts } from '../analytics.js';
import { requireAuth } from '../auth.js';
import { requireWritable } from '../storage.js';
import { render, FORMATS, parseEdits, autoEnhance } from '../imaging.js';
import { normalizeEdits, isIdentity } from '../../public/js/edits-math.js';
import { purgePhoto, renderQueue, sourceFor, getDerivative } from '../cache.js';
import {
  photoSummary, photoDetails, getViewablePhoto, getOwnedPhoto, sendDerivative, sendOriginal, sendZip, sendVideo,
  purgePhotos, escapeLike, contentDisposition, lockPhotos,
  sendCleanOriginal,
} from '../library.js';
import { albumAccess } from './albums.js';
import { smartReady, smartSearch, nudgeIndexer } from '../smart.js';
import { ingestFile } from '../ingest.js';
import { prewarm } from '../prewarm.js';
import { clipsOf } from '../live.js';
import { tagsOf } from './tags.js';
import { recordCaption, capNorm } from '../captions.js';
import { LIB, canEdit } from '../shared-library.js';

const upload = multer({
  dest: path.join(config.cacheDir, 'tmp'),
  limits: { fileSize: config.maxUploadBytes, files: 1, fields: 10 },
});

const r = Router();
r.use(requireAuth);

const requireUnlocked = (req) => { if (!req.user.unlocked) throw httpError(423, 'Locked folder is locked', { locked: true }); };

const toTime = (v, endOfDay) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return Date.parse(`${v}T00:00:00Z`) + (endOfDay ? 86400000 - 1 : 0);
  return Number.isFinite(+v) && v !== '' ? +v : null;
};
const many = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(',')).map(String).filter(Boolean).slice(0, 20);

/** Search filters for the photo list. Returns true if any applied (a date range alone doesn't count: see below). */
function applyFilters(qs, ownerId, where, params) {
  let any = false;
  for (const t of many(qs.tag)) {
    any = true;
    where.push('id IN (SELECT pt.photo_id FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.owner_id = ? AND (t.id = ? OR t.name = ?))');
    params.push(ownerId, /^\d+$/.test(t) ? +t : -1, t);
  }
  for (const pid of many(qs.person)) {
    any = true;
    where.push('id IN (SELECT f.photo_id FROM faces f JOIN people pe ON pe.id = f.person_id WHERE pe.owner_id = ? AND pe.id = ?)');
    params.push(ownerId, +pid || -1);
  }
  if (qs.country) { any = true; where.push('place_country = ?'); params.push(String(qs.country)); }
  if (qs.city) { any = true; where.push('place_city = ?'); params.push(String(qs.city)); }
  if (qs.camera) { any = true; where.push("TRIM(COALESCE(camera_make, '') || ' ' || COALESCE(camera_model, '')) = ?"); params.push(String(qs.camera)); }
  const from = qs.from != null ? toTime(String(qs.from), false) : null;
  const to = qs.to != null ? toTime(String(qs.to), true) : null;
  if (from != null) { where.push('taken_at >= ?'); params.push(from); }
  if (to != null) { where.push('taken_at <= ?'); params.push(to); }
  if (qs.type === 'photo') { any = true; where.push("media_type = 'image'"); }
  else if (qs.type === 'video') { any = true; where.push("media_type = 'video'"); }
  else if (qs.type === 'live') { any = true; where.push('live_video_id IS NOT NULL'); }
  if (qs.fav === '1' || qs.fav === 'true') { any = true; where.push('favorite = 1'); }
  if (qs.folder != null && qs.folder !== '') {
    any = true;
    const clean = String(qs.folder).replace(/^\/+|\/+$/g, '');
    const prefix = clean ? `${clean}/` : '';
    where.push("substr(rel_path, 1, ?) = ?"); params.push(prefix.length, prefix);
    if (qs.direct === '1') { where.push("instr(substr(rel_path, ?), '/') = 0"); params.push(prefix.length + 1); }
  }
  return any;
}

r.get('/', async (req, res) => {
  const view = String(req.query.view || 'library');
  const q = String(req.query.q || '').trim().slice(0, 100);
  const limit = Math.min(500, Math.max(1, +req.query.limit || 200));
  // The shared library, or (locked view) this person's own locked folder.
  const where = ['owner_id = ?', 'live_photo_id IS NULL'];
  const params = [view === 'locked' ? req.user.id : LIB];
  const fWhere = [], fParams = [];
  const hasFilters = applyFilters(req.query, LIB, fWhere, fParams);

  if (view === 'locked') {
    requireUnlocked(req);
    where.push('locked = 1', 'deleted_at IS NULL');
  } else {
    where.push('locked = 0');
    if (view === 'trash') where.push('deleted_at IS NOT NULL');
    else {
      where.push('deleted_at IS NULL');
      if (view === 'archive') where.push('archived = 1');
      else if (view === 'favorites') where.push('favorite = 1');
      else if (view === 'videos') where.push("media_type = 'video'");
      // Search and filters look in the archive too; a date range on Photos doesn't.
      else if (!q && !hasFilters && !(view === 'search' && (req.query.from || req.query.to))) where.push('archived = 0');
    }
  }
  if (q && view !== 'locked') {
    const like = escapeLike(q);
    where.push(`(filename LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR camera_make LIKE ? ESCAPE '\\'
      OR place_city LIKE ? ESCAPE '\\' OR place_region LIKE ? ESCAPE '\\' OR place_country LIKE ? ESCAPE '\\'
      OR camera_model LIKE ? ESCAPE '\\' OR lens LIKE ? ESCAPE '\\' OR strftime('%Y', taken_at / 1000, 'unixepoch') = ?
      OR id IN (SELECT ap.photo_id FROM album_photos ap JOIN albums a ON a.id = ap.album_id WHERE a.owner_id = ? AND a.title LIKE ? ESCAPE '\\')
      OR id IN (SELECT f.photo_id FROM faces f JOIN people pe ON pe.id = f.person_id WHERE pe.owner_id = ? AND pe.name LIKE ? ESCAPE '\\')
      OR id IN (SELECT pt.photo_id FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.owner_id = ? AND t.name LIKE ? ESCAPE '\\')
      OR (? = 1 AND media_type = 'video'))`);
    params.push(like, like, like, like, like, like, like, like, q, LIB, like, LIB, like, LIB, like, /^videos?$/i.test(q) ? 1 : 0);
  }
  // The add-photos picker can leave out what's already in an album you can see.
  if (req.query.notInAlbum) {
    const acc = albumAccess(String(req.query.notInAlbum), req.user);
    if (!acc) throw httpError(404, 'Album not found');
    fWhere.push('id NOT IN (SELECT photo_id FROM album_photos WHERE album_id = ?)'); fParams.push(acc.album.id);
  }
  where.push(...fWhere); params.push(...fParams);
  // Order: newest or oldest taken first, or most recently added (uploaded / imported).
  const sort = ['oldest', 'added'].includes(req.query.sort) ? req.query.sort : 'newest';
  const col = sort === 'added' ? 'uploaded_at' : 'taken_at';
  const dir = sort === 'oldest' ? 'ASC' : 'DESC';
  const cmp = sort === 'oldest' ? '>' : '<';
  if (req.query.cursor) {
    const [t, id] = String(req.query.cursor).split('_');
    where.push(`(${col} ${cmp} ? OR (${col} = ? AND id ${cmp} ?))`);
    params.push(+t, +t, id);
  }
  // Smart search: exact metadata matches first, then photos ranked by visual similarity
  // (unless a sort order was asked for).
  if (q && !req.query.cursor && !req.query.sort && view !== 'trash' && view !== 'locked' && smartReady()) {
    const exact = db.prepare(`SELECT * FROM photos WHERE ${where.join(' AND ')} ORDER BY taken_at DESC, id DESC LIMIT 500`).all(...params);
    let ranked = null;
    // With exact text hits (e.g. a camera name), only add strong visual matches.
    try { ranked = await smartSearch(LIB, q, { minScore: exact.length ? 0.26 : 0 }); } catch (e) { console.warn('[smart] search failed:', e.message); }
    if (ranked) {
      const seen = new Set(exact.map((p) => p.id));
      const byId = db.prepare(`SELECT * FROM photos WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND locked = 0 AND live_photo_id IS NULL
        ${fWhere.length ? `AND ${fWhere.join(' AND ')}` : ''}`);
      const similar = [];
      for (const { id, score } of ranked) {
        if (seen.has(id)) continue;
        const p = byId.get(id, LIB, ...fParams);
        if (p) similar.push({ ...photoSummary(p), score: +score.toFixed(3) });
      }
      return res.json({ photos: [...exact.map(photoSummary), ...similar], nextCursor: null, smart: true, exactCount: exact.length });
    }
  }
  const rows = db.prepare(`SELECT * FROM photos WHERE ${where.join(' AND ')} ORDER BY ${col} ${dir}, id ${dir} LIMIT ?`).all(...params, limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  res.json({
    photos: page.map((p) => (sort === 'added' ? { ...photoSummary(p), addedAt: p.uploaded_at } : photoSummary(p))),
    nextCursor: rows.length > limit ? `${last[col]}_${last.id}` : null,
  });
});

/** What the search filters can offer: tags, named people, places, cameras, years. */
r.get('/facets', (req, res) => {
  const u = LIB;
  const base = 'owner_id = ? AND deleted_at IS NULL AND locked = 0 AND live_photo_id IS NULL';
  res.json({
    tags: db.prepare(`SELECT t.id, t.name, COUNT(p.id) AS count FROM tags t JOIN photo_tags pt ON pt.tag_id = t.id
      JOIN photos p ON p.id = pt.photo_id AND p.deleted_at IS NULL AND p.locked = 0 WHERE t.owner_id = ? GROUP BY t.id ORDER BY t.name`).all(u),
    people: db.prepare(`SELECT pe.id, pe.name, COUNT(DISTINCT f.photo_id) AS count FROM people pe JOIN faces f ON f.person_id = pe.id
      JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL AND p.locked = 0
      WHERE pe.owner_id = ? AND pe.hidden = 0 AND pe.name IS NOT NULL GROUP BY pe.id ORDER BY pe.name`).all(u),
    countries: db.prepare(`SELECT place_country AS name, COUNT(*) AS count FROM photos WHERE ${base} AND place_country != ''
      GROUP BY place_country ORDER BY count DESC`).all(u),
    cities: db.prepare(`SELECT place_city AS name, place_country AS country, COUNT(*) AS count FROM photos WHERE ${base} AND place_city IS NOT NULL AND place_city != ''
      GROUP BY place_city, place_country ORDER BY count DESC LIMIT 300`).all(u),
    cameras: db.prepare(`SELECT TRIM(COALESCE(camera_make, '') || ' ' || COALESCE(camera_model, '')) AS name, COUNT(*) AS count FROM photos
      WHERE ${base} AND (camera_make IS NOT NULL OR camera_model IS NOT NULL) GROUP BY name ORDER BY count DESC LIMIT 100`).all(u),
    years: db.prepare(`SELECT strftime('%Y', taken_at / 1000, 'unixepoch') AS name, COUNT(*) AS count FROM photos WHERE ${base}
      GROUP BY name ORDER BY name DESC`).all(u),
  });
});

/** Folder view: the subfolders of a path on the storage share, with counts and a cover photo. */
r.get('/folders', (req, res) => {
  const at = String(req.query.path || '').replace(/^\/+|\/+$/g, '');
  const prefix = at ? `${at}/` : '';
  const rows = db.prepare(`SELECT id, version, rel_path, taken_at FROM photos WHERE owner_id = ? AND deleted_at IS NULL AND locked = 0
    AND live_photo_id IS NULL AND substr(rel_path, 1, ?) = ? ORDER BY taken_at DESC`).all(LIB, prefix.length, prefix);
  const folders = new Map();
  let here = 0;
  for (const p of rows) {
    const rest = p.rel_path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) { here++; continue; }
    const name = rest.slice(0, slash);
    const f = folders.get(name);
    if (f) f.count++;
    else folders.set(name, { name, path: prefix + name, count: 1, coverId: p.id, coverVersion: p.version, latest: p.taken_at });
  }
  res.json({ path: at, photoCount: here, folders: [...folders.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })) });
});

r.get('/stats', (req, res) => {
  const s = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes,
    SUM(favorite) AS favorites, SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed,
    SUM(CASE WHEN media_type = 'video' THEN 1 ELSE 0 END) AS videos
    FROM photos WHERE owner_id = ? AND locked = 0`).get(LIB);
  res.json(s);
});

/** Map view: every geotagged photo as [id, lat, lng, version, takenAt]. */
r.get('/geo', (req, res) => {
  const rows = db.prepare(`SELECT id, gps_lat, gps_lng, version, taken_at FROM photos
    WHERE owner_id = ? AND deleted_at IS NULL AND locked = 0 AND archived = 0 AND live_photo_id IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL
      AND NOT (gps_lat = 0 AND gps_lng = 0)
    ORDER BY taken_at DESC`).all(LIB);
  res.json({ points: rows.map((p) => [p.id, p.gps_lat, p.gps_lng, p.version, p.taken_at]) });
});

/** Summaries for a list of ids (map view), in the order given. */
r.post('/summaries', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 1000) : [];
  const stmt = db.prepare('SELECT * FROM photos WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND locked = 0');
  res.json({ photos: ids.map((id) => stmt.get(id, LIB)).filter(Boolean).map(photoSummary) });
});

/** Backup helpers: which of these SHA-256 hashes are already in the library? */
r.post('/exists', (req, res) => {
  const hashes = Array.isArray(req.body?.hashes) ? req.body.hashes.filter((x) => /^[a-f0-9]{64}$/.test(x)).slice(0, 5000) : [];
  const stmt = db.prepare('SELECT 1 FROM photos WHERE owner_id = ? AND hash = ?');
  res.json({ existing: hashes.filter((x) => stmt.get(LIB, x)) });
});

r.post('/upload', requireWritable, upload.single('file'), async (req, res) => {
  const f = req.file;
  if (!f) throw httpError(400, 'No file received');
  try {
    const albumId = req.body.albumId ? String(req.body.albumId) : null;
    const name = String(req.body.name || f.originalname || 'photo').slice(0, 200);
    const lm = +req.body.lastModified;
    const { row, duplicate } = await ingestFile({
      file: f.path, owner: req.user, name, size: f.size,
      fallbackTime: Number.isFinite(lm) && lm > 0 ? lm : now(), tzOffset: +req.body.tzOffset || 0,
    });
    if (albumId && !row.locked) {
      const acc = albumAccess(albumId, req.user);
      if (acc && (acc.role === 'owner' || acc.role === 'contributor')) {
        db.prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_by, added_at) VALUES (?, ?, ?, ?)').run(albumId, row.id, req.user.id, now());
        db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(now(), albumId);
      }
    }
    if (!duplicate) audit(req, 'upload', row.rel_path);
    res.status(duplicate ? 200 : 201).json({ photo: photoSummary(row), duplicate });
  } finally {
    fsp.unlink(f.path).catch(() => {});
  }
});

const BATCH = {
  favorite: 'UPDATE photos SET favorite = 1 WHERE id = ? AND owner_id = ?',
  unfavorite: 'UPDATE photos SET favorite = 0 WHERE id = ? AND owner_id = ?',
  archive: 'UPDATE photos SET archived = 1 WHERE id = ? AND owner_id = ?',
  unarchive: 'UPDATE photos SET archived = 0 WHERE id = ? AND owner_id = ?',
  trash: 'UPDATE photos SET deleted_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND locked = 0',
  restore: 'UPDATE photos SET deleted_at = NULL WHERE id = ? AND owner_id = ?',
};

r.post('/batch', async (req, res) => {
  const { action } = req.body || {};
  let ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 5000) : [];
  if (!ids.length) throw httpError(400, 'No photos selected');
  // Photos in the locked folder can only be touched while it is unlocked.
  if (!req.user.unlocked) {
    const isLocked = db.prepare('SELECT locked FROM photos WHERE id = ?');
    ids = ids.filter((id) => !isLocked.get(id)?.locked);
  }
  // A Live Photo's hidden clip goes wherever its still goes.
  const clips = ['trash', 'restore', 'lock', 'unlock', 'delete'].includes(action) ? clipsOf(ids) : [];
  if (action === 'lock' || action === 'unlock') {
    if (action === 'lock' && !db.prepare('SELECT lock_pin_hash FROM users WHERE id = ?').get(req.user.id)?.lock_pin_hash) {
      throw httpError(400, 'Set up the locked folder first', { needPin: true });
    }
    if (action === 'unlock') requireUnlocked(req);
    const count = lockPhotos(ids, req.user.id, action === 'lock');
    if (clips.length) lockPhotos(clips, req.user.id, action === 'lock');
    audit(req, `photos_${action}ed`, `${count} photos`);
    return res.json({ ok: true, count });
  }
  if (action === 'delete') {
    // Trash items, or (inside the unlocked locked folder) locked items, are deleted for good.
    const rows = [...ids, ...clips].map((id) => db.prepare('SELECT * FROM photos WHERE id = ? AND ((owner_id = ? AND deleted_at IS NOT NULL) OR (owner_id = ? AND locked = 1))').get(id, LIB, req.user.id)).filter(Boolean);
    await purgePhotos(rows);
    audit(req, 'photos_deleted', `${rows.length} photos`);
    return res.json({ ok: true, count: rows.length });
  }
  const sql = BATCH[action];
  if (!sql) throw httpError(400, 'Unknown action');
  const stmt = db.prepare(sql);
  const run = db.transaction(() => {
    let n = 0;
    for (const id of ids) n += (action === 'trash' ? stmt.run(now(), id, LIB) : stmt.run(id, LIB)).changes;
    return n;
  });
  const count = run();
  if (clips.length) db.transaction(() => { for (const id of clips) (action === 'trash' ? stmt.run(now(), id, LIB) : stmt.run(id, LIB)); })();
  if (action === 'trash' || action === 'restore') audit(req, `photos_${action}`, `${count} photos`);
  res.json({ ok: true, count });
});

r.post('/trash/empty', async (req, res) => {
  const rows = db.prepare('SELECT * FROM photos WHERE owner_id = ? AND deleted_at IS NOT NULL AND locked = 0').all(LIB);
  await purgePhotos(rows);
  audit(req, 'trash_emptied', `${rows.length} photos`);
  res.json({ ok: true, count: rows.length });
});

r.post('/zip', async (req, res) => {
  const ids = String(req.body?.ids || '').split(',').filter(Boolean).slice(0, 5000);
  const photos = ids.map((id) => { try { return getViewablePhoto(id, req.user); } catch { return null; } }).filter(Boolean);
  if (!photos.length) throw httpError(404, 'Nothing to download');
  await sendZip(res, photos, `WebPhoto-${new Date().toISOString().slice(0, 10)}.zip`);
});

r.get('/:id', (req, res) => {
  const p = getViewablePhoto(req.params.id, req.user);
  const albums = db.prepare(`SELECT a.id, a.title FROM album_photos ap JOIN albums a ON a.id = ap.album_id
    LEFT JOIN album_members m ON m.album_id = a.id AND m.user_id = ?
    WHERE ap.photo_id = ? AND (a.owner_id = ? OR m.user_id IS NOT NULL) ORDER BY a.title`).all(req.user.id, p.id, LIB);
  const owner = db.prepare('SELECT display_name FROM users WHERE id = ?').get(p.uploaded_by ?? p.owner_id);
  const isOwner = canEdit(p, req.user);
  const details = photoDetails(p, { publicView: !isOwner });
  const people = isOwner ? db.prepare(`SELECT DISTINCT pe.id, pe.name FROM faces f JOIN people pe ON pe.id = f.person_id
    WHERE f.photo_id = ? AND pe.hidden = 0 ORDER BY pe.name IS NULL, pe.name`).all(p.id) : [];
  // Admins see how often visitors opened this photo (public albums and websites).
  // Only for photos visitors can reach (in a shared album) or have seen before.
  let views;
  if (req.user.role === 'admin' && !req.apiKey) {
    const v = viewCounts({ photoId: p.id });
    const shared = db.prepare(`SELECT 1 FROM album_photos ap JOIN albums a ON a.id = ap.album_id
      WHERE ap.photo_id = ? AND a.visibility IN ('link', 'public') LIMIT 1`).get(p.id);
    if (shared || v.allTime.photo || v.allTime.downloads) views = v;
  }
  res.json({ photo: { ...details, albums, people, tags: isOwner ? tagsOf(p.id) : [], ownerName: owner?.display_name, isOwner, views } });
});

r.patch('/:id', (req, res) => {
  const p = getOwnedPhoto(req.params.id, req.user);
  const b = req.body || {};
  const sets = [], vals = [];
  let caption = null;
  if ('description' in b) {
    const next = b.description ? String(b.description).slice(0, 2000) : null;
    // Optimistic check: the caption the client loaded must still be the one stored, so a
    // save from a stale screen (another photo, another person's edit) can't overwrite it.
    if ('expectDescription' in b && capNorm(b.expectDescription) !== capNorm(p.description)) {
      throw httpError(409, 'This caption was changed somewhere else, so yours was not saved. Check it and try again.', { description: p.description ?? null });
    }
    // Clearing a caption must say which caption it means to clear. Older copies of the viewer
    // saved an empty box over real captions; they never sent expectDescription.
    if (!capNorm(next) && capNorm(p.description) && !('expectDescription' in b)) {
      throw httpError(409, 'To remove a caption, reload the page and try again.', { description: p.description ?? null });
    }
    if (next !== (p.description ?? null)) {
      sets.push('description = ?'); vals.push(next);
      caption = { old: p.description ?? null, next };
    }
  }
  if ('favorite' in b) { sets.push('favorite = ?'); vals.push(b.favorite ? 1 : 0); }
  if ('archived' in b) { sets.push('archived = ?'); vals.push(b.archived ? 1 : 0); }
  if ('takenAt' in b && Number.isFinite(+b.takenAt)) { sets.push('taken_at = ?'); vals.push(+b.takenAt); }
  if (sets.length) {
    db.transaction(() => {
      db.prepare(`UPDATE photos SET ${sets.join(', ')} WHERE id = ?`).run(...vals, p.id);
      if (caption) recordCaption(p.id, req.user.id, caption.old, caption.next, 'edit');
    })();
  }
  res.json({ photo: photoDetails(db.prepare('SELECT * FROM photos WHERE id = ?').get(p.id)) });
});

r.put('/:id/edits', (req, res) => {
  const p = getOwnedPhoto(req.params.id, req.user);
  if (p.media_type === 'video') throw httpError(400, 'Videos cannot be edited');
  const e = normalizeEdits(req.body?.edits);
  const json = isIdentity(e) ? null : JSON.stringify(e);
  db.prepare('UPDATE photos SET edits = ?, version = version + 1 WHERE id = ?').run(json, p.id);
  purgePhoto(p.id, { keepBase: true });
  prewarm(p.id);
  nudgeIndexer();
  audit(req, json ? 'photo_edited' : 'photo_reverted', p.id);
  res.json({ photo: photoDetails(db.prepare('SELECT * FROM photos WHERE id = ?').get(p.id)) });
});

/** Suggested brightness/contrast/saturation/warmth for one-tap auto-enhance. */
r.get('/:id/enhance', async (req, res) => {
  const p = getOwnedPhoto(req.params.id, req.user);
  const base = await getDerivative(p, 'base');
  res.json({ adjustments: await autoEnhance(base) });
});

r.get('/:id/img/:variant', async (req, res) => {
  const p = getViewablePhoto(req.params.id, req.user);
  // 'base' is the unedited image: only the owner sees what was cropped or edited away.
  if (req.params.variant === 'base' && !canEdit(p, req.user)) throw httpError(404, 'Not found');
  await sendDerivative(req, res, p, req.params.variant, p.locked ? 'private, no-store' : 'private, max-age=31536000, immutable');
});

r.get('/:id/video', async (req, res) => {
  const p = getViewablePhoto(req.params.id, req.user);
  await sendVideo(req, res, p, { compat: req.query.compat === '1' });
});

/** A Live Photo's motion clip. */
r.get('/:id/live', async (req, res) => {
  const p = getViewablePhoto(req.params.id, req.user);
  const clip = p.live_video_id && db.prepare('SELECT * FROM photos WHERE id = ? AND live_photo_id = ? AND locked = ?').get(p.live_video_id, p.id, p.locked);
  if (!clip) throw httpError(404, 'Not a Live Photo');
  await sendVideo(req, res, clip, { compat: req.query.compat === '1' });
});

r.get('/:id/original', async (req, res) => {
  const p = getViewablePhoto(req.params.id, req.user);
  // Album members get the edited photo without location metadata, not the owner's raw file.
  if (!canEdit(p, req.user)) return sendCleanOriginal(res, p, { stripLocation: true });
  await sendOriginal(res, p);
});

r.get('/:id/export', async (req, res) => {
  const p = getViewablePhoto(req.params.id, req.user);
  const format = FORMATS[req.query.format] ? String(req.query.format) : 'jpeg';
  const w = Math.min(16384, Math.max(0, Math.round(+req.query.w || 0))) || undefined;
  const h = Math.min(16384, Math.max(0, Math.round(+req.query.h || 0))) || undefined;
  const quality = Math.min(100, Math.max(1, Math.round(+req.query.q || 90)));
  const withEdits = req.query.edits !== '0' || !canEdit(p, req.user);
  const src = await sourceFor(p);
  const buf = await renderQueue(() => render(src, withEdits ? parseEdits(p.edits) : null, { w, h, format, quality }));
  const base = path.basename(p.filename, path.extname(p.filename));
  res.set({
    'Content-Type': FORMATS[format].mime,
    'Content-Disposition': contentDisposition(`${base}${w || h ? `-${w || h}px` : ''}.${FORMATS[format].ext}`),
    'Cache-Control': 'private, no-store',
  });
  res.end(buf);
});

export default r;
