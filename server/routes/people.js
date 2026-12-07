// People (face groups): list, view, rename, merge, hide, remove photos.
import { Router } from 'express';
import { db, now, audit, httpError } from '../db.js';
import { requireAuth } from '../auth.js';
import { photoSummary } from '../library.js';
import { faceThumb, mergePeople, pinPerson, detachPhotos, facesStatus } from '../faces.js';
import { LIB } from '../shared-library.js';

const r = Router();
r.use(requireAuth);

const PERSON_COLS = `pe.*,
  (SELECT COUNT(DISTINCT f.photo_id) FROM faces f JOIN photos p ON p.id = f.photo_id
     WHERE f.person_id = pe.id AND p.deleted_at IS NULL AND p.locked = 0) AS photo_count`;
const personJson = (pe) => ({ id: pe.id, name: pe.name, hidden: !!pe.hidden, count: pe.photo_count, updatedAt: pe.updated_at });

function ownPerson(id, user) {
  const pe = db.prepare(`SELECT ${PERSON_COLS} FROM people pe WHERE pe.id = ? AND pe.owner_id = ?`).get(String(id), LIB);
  if (!pe) throw httpError(404, 'Person not found');
  return pe;
}

r.get('/', (req, res) => {
  const rows = db.prepare(`SELECT ${PERSON_COLS} FROM people pe WHERE pe.owner_id = ?`).all(LIB)
    .filter((pe) => pe.photo_count >= (pe.name ? 1 : 2) && (req.query.hidden === '1' || !pe.hidden))
    .sort((a, b) => (!!b.name - !!a.name) || b.photo_count - a.photo_count);
  const st = facesStatus();
  res.json({ people: rows.map(personJson), status: { enabled: st.enabled, ready: st.ready, scanned: st.scanned, total: st.total, error: st.error } });
});

r.get('/:id', (req, res) => {
  const pe = ownPerson(req.params.id, req.user);
  const photos = db.prepare(`SELECT DISTINCT p.* FROM faces f JOIN photos p ON p.id = f.photo_id
    WHERE f.person_id = ? AND p.deleted_at IS NULL AND p.locked = 0 AND p.live_photo_id IS NULL ORDER BY p.taken_at DESC`).all(pe.id);
  res.json({ person: personJson(pe), photos: photos.map((p) => ({ ...photoSummary(p), addedAt: p.uploaded_at })) });
});

r.get('/:id/thumb', async (req, res) => {
  const pe = ownPerson(req.params.id, req.user);
  const face = (pe.cover_face_id && db.prepare('SELECT f.* FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.id = ? AND f.person_id = ? AND p.locked = 0 AND p.deleted_at IS NULL').get(pe.cover_face_id, pe.id))
    || db.prepare(`SELECT f.* FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.person_id = ? AND p.locked = 0 AND p.deleted_at IS NULL
        ORDER BY (f.w * f.h) * f.score DESC LIMIT 1`).get(pe.id);
  if (!face) throw httpError(404, 'No face');
  const buf = await faceThumb(face);
  res.set({ 'Content-Type': 'image/webp', 'Cache-Control': 'private, max-age=300' });
  res.end(buf);
});

r.patch('/:id', (req, res) => {
  const pe = ownPerson(req.params.id, req.user);
  const b = req.body || {};
  if ('name' in b) {
    const name = String(b.name || '').trim().slice(0, 80) || null;
    // Naming someone who already exists merges the two groups.
    const same = name && db.prepare('SELECT id FROM people WHERE owner_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(LIB, name, pe.id);
    if (same) {
      mergePeople(LIB, pe.id, same.id);
      audit(req, 'people_merged', name);
      return res.json({ person: personJson(ownPerson(same.id, req.user)), mergedInto: same.id });
    }
    db.prepare('UPDATE people SET name = ?, updated_at = ? WHERE id = ?').run(name, now(), pe.id);
    if (name) pinPerson(pe.id);
  }
  if ('hidden' in b) db.prepare('UPDATE people SET hidden = ?, updated_at = ? WHERE id = ?').run(b.hidden ? 1 : 0, now(), pe.id);
  if ('coverPhotoId' in b) {
    const f = db.prepare('SELECT id FROM faces WHERE person_id = ? AND photo_id = ? ORDER BY score DESC LIMIT 1').get(pe.id, String(b.coverPhotoId));
    if (!f) throw httpError(400, 'That photo is not of this person');
    db.prepare('UPDATE people SET cover_face_id = ? WHERE id = ?').run(f.id, pe.id);
  }
  res.json({ person: personJson(ownPerson(pe.id, req.user)) });
});

r.post('/:id/merge', (req, res) => {
  const from = ownPerson(req.params.id, req.user);
  const into = ownPerson(req.body?.into, req.user);
  if (from.id === into.id) throw httpError(400, 'Pick a different person');
  mergePeople(LIB, from.id, into.id);
  pinPerson(into.id);
  audit(req, 'people_merged', `${from.name || from.id} → ${into.name || into.id}`);
  res.json({ person: personJson(ownPerson(into.id, req.user)) });
});

r.post('/:id/remove', (req, res) => {
  const pe = ownPerson(req.params.id, req.user);
  const ids = Array.isArray(req.body?.photoIds) ? req.body.photoIds.map(String).slice(0, 2000) : [];
  if (!ids.length) throw httpError(400, 'No photos selected');
  res.json({ removed: detachPhotos(LIB, pe.id, ids) });
});

export default r;
