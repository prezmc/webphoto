// Duplicate finder: review groups, keep one, trash the rest, or mark as not duplicates.
import { Router } from 'express';
import { db, audit, httpError } from '../db.js';
import { requireAuth } from '../auth.js';
import { photoSummary } from '../library.js';
import { findDuplicates, resolveGroup, dismissGroup, hashProgress } from '../duplicates.js';
import { LIB } from '../shared-library.js';

const r = Router();
r.use(requireAuth);

/** Best one to keep: favourite, in more albums, most pixels, has camera details, uploaded first, biggest file. */
function suggest(rows) {
  const albums = db.prepare('SELECT COUNT(*) AS n FROM album_photos WHERE photo_id = ?');
  const score = (p) => [p.favorite, albums.get(p.id).n, p.width * p.height, p.camera_make || p.camera_model ? 1 : 0, -p.uploaded_at, p.size];
  return rows.reduce((best, p) => {
    const a = score(p), b = score(best);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i] ? p : best;
    return best;
  }).id;
}

r.get('/', (req, res) => {
  const get = db.prepare('SELECT * FROM photos WHERE id = ?');
  const albums = db.prepare('SELECT COUNT(*) AS n FROM album_photos WHERE photo_id = ?');
  const groups = findDuplicates(LIB).map((g) => {
    const rows = g.ids.map((id) => get.get(id));
    return {
      kind: g.kind,
      keep: suggest(rows),
      photos: rows.sort((a, b) => a.taken_at - b.taken_at).map((p) => ({
        ...photoSummary(p), size: p.size, origWidth: p.width, origHeight: p.height, albums: albums.get(p.id).n,
        gps: p.gps_lat != null, uploadedAt: p.uploaded_at,
      })),
    };
  }).sort((a, b) => (a.kind === b.kind ? b.photos[0].takenAt - a.photos[0].takenAt : a.kind === 'duplicate' ? -1 : 1));
  res.json({ groups, progress: hashProgress(LIB) });
});

r.post('/resolve', (req, res) => {
  const items = Array.isArray(req.body?.groups) ? req.body.groups : [req.body];
  let trashed = 0;
  for (const g of items.slice(0, 2000)) {
    const keep = String(g?.keep || '');
    const ids = Array.isArray(g?.trash) ? g.trash.map(String).slice(0, 100) : [];
    if (!keep || !ids.length) continue;
    trashed += resolveGroup(LIB, keep, ids);
  }
  if (!trashed && !items.length) throw httpError(400, 'Nothing to resolve');
  audit(req, 'duplicates_resolved', `${trashed} moved to trash`);
  res.json({ ok: true, trashed });
});

r.post('/dismiss', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))].slice(0, 100) : [];
  if (ids.length < 2) throw httpError(400, 'Need at least two photos');
  const own = db.prepare('SELECT 1 FROM photos WHERE id = ? AND owner_id = ?');
  if (!ids.every((id) => own.get(id, LIB))) throw httpError(404, 'Photo not found');
  dismissGroup(LIB, ids);
  res.json({ ok: true });
});

export default r;
