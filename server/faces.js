// Face grouping: detects faces through the ML service, stores an ArcFace
// embedding per face and clusters them into "people" per user.
import sharp from 'sharp';
import { config } from './config.js';
import { db, now, newId } from './db.js';
import { getDerivative, disk } from './cache.js';
import { ml, mlHealth, refreshHealth, smartEnabled, onNudge } from './smart.js';

export const facesEnabled = smartEnabled && config.faceSearch;
const MATCH = 0.5;        // cosine similarity to count as the same person (nearest neighbour)
const MIN_SCORE = 0.65;   // detector confidence needed to take part in grouping
const MIN_SIZE = 0.035;   // face must be ≥ 3.5 % of the shorter image side

const index = new Map();  // ownerId -> Map(faceId -> { vec, person, pinned })
const failed = new Map();
const stats = { running: false, scanned: 0, failures: 0, lastError: null };
let faceModel = null;

const toVec = (blob) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
const toBlob = (arr) => Buffer.from(new Float32Array(arr).buffer);
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const ownerIndex = (owner) => { if (!index.has(owner)) index.set(owner, new Map()); return index.get(owner); };

function loadIndex() {
  index.clear();
  for (const f of db.prepare('SELECT id, owner_id, photo_id, person_id, vec, pinned FROM faces').all()) {
    ownerIndex(f.owner_id).set(f.id, { vec: toVec(f.vec), person: f.person_id, pinned: f.pinned, photoId: f.photo_id });
  }
}

/** Assign a face to the best-matching person, or start a new person with a matching ungrouped face. */
function cluster(ownerId, faceId) {
  const idx = ownerIndex(ownerId);
  const me = idx.get(faceId);
  if (!me || me.person || me.pinned === 2) return;
  let best = null, bestSim = -1;
  const loose = [];
  for (const [id, f] of idx) {
    if (id === faceId || f.pinned === 2) continue;
    const s = dot(me.vec, f.vec);
    if (f.person) { if (s > bestSim) { bestSim = s; best = f.person; } }
    else if (s >= MATCH) loose.push(id);
  }
  const setPerson = db.prepare('UPDATE faces SET person_id = ? WHERE id = ?');
  if (best && bestSim >= MATCH) {
    setPerson.run(best, faceId); me.person = best;
    return;
  }
  if (loose.length) {
    const pid = newId();
    db.prepare('INSERT INTO people (id, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?)').run(pid, ownerId, now(), now());
    for (const id of [faceId, ...loose]) { setPerson.run(pid, id); idx.get(id).person = pid; }
  }
}

async function scanPhoto(p) {
  const base = await getDerivative(p, 'base'); // unedited, ≤1600 px, already rotated upright
  const { faces, model } = await ml('/faces', { method: 'POST', headers: { 'Content-Type': 'image/webp' }, body: base, timeout: 120000 });
  const keep = faces.filter((f) => f.score >= MIN_SCORE && Math.max(f.box.w, f.box.h) >= MIN_SIZE);
  const ids = [];
  db.transaction(() => {
    for (const old of db.prepare('SELECT id FROM faces WHERE photo_id = ?').all(p.id)) ownerIndex(p.owner_id).delete(old.id);
    db.prepare('DELETE FROM faces WHERE photo_id = ?').run(p.id);
    const ins = db.prepare('INSERT INTO faces (photo_id, owner_id, x, y, w, h, score, vec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const f of keep) {
      const id = Number(ins.run(p.id, p.owner_id, f.box.x, f.box.y, f.box.w, f.box.h, f.score, toBlob(f.embedding)).lastInsertRowid);
      ownerIndex(p.owner_id).set(id, { vec: new Float32Array(f.embedding), person: null, pinned: 0, photoId: p.id });
      ids.push(id);
    }
    db.prepare(`INSERT INTO face_scans (photo_id, model, faces, scanned_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(photo_id) DO UPDATE SET model = excluded.model, faces = excluded.faces, scanned_at = excluded.scanned_at`).run(p.id, model, keep.length, now());
  })();
  for (const id of ids) cluster(p.owner_id, id);
  faceModel = model;
}

let timer = null;
const schedule = (ms) => { clearTimeout(timer); timer = setTimeout(tick, ms); timer.unref?.(); };

async function tick() {
  if (stats.running) return;
  let h = mlHealth();
  if (!h.reachable) h = await refreshHealth();
  if (!h.faces?.ready) return schedule(60000);
  const model = h.faces.model;
  stats.running = true;
  try {
    const t = now();
    const batch = db.prepare(`SELECT p.* FROM photos p LEFT JOIN face_scans s ON s.photo_id = p.id
      WHERE p.deleted_at IS NULL AND p.locked = 0 AND (s.photo_id IS NULL OR s.model != ?)
      ORDER BY p.uploaded_at DESC LIMIT 32`).all(model).filter((p) => !(failed.get(p.id) > t));
    if (!batch.length) return schedule(60000);
    for (const p of batch) {
      try { await scanPhoto(p); stats.scanned++; failed.delete(p.id); }
      catch (e) { stats.failures++; stats.lastError = e.message; failed.set(p.id, now() + 15 * 60000); }
    }
    schedule(200);
  } finally {
    stats.running = false;
  }
}

export function startFaceIndexer() {
  if (!facesEnabled) return;
  loadIndex();
  onNudge(() => { if (!stats.running) schedule(2500); });
  schedule(5000);
}

export function facesStatus() {
  const h = mlHealth();
  const total = db.prepare('SELECT COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND locked = 0').get().n;
  const scanned = db.prepare(`SELECT COUNT(*) AS n FROM face_scans s JOIN photos p ON p.id = s.photo_id
    WHERE p.deleted_at IS NULL AND p.locked = 0 ${h.faces?.model ? 'AND s.model = ?' : ''}`).get(...(h.faces?.model ? [h.faces.model] : [])).n;
  return {
    enabled: facesEnabled, model: h.faces?.model || faceModel, ready: !!h.faces?.ready, error: h.faces?.error || null,
    total, scanned, faces: db.prepare('SELECT COUNT(*) AS n FROM faces').get().n,
    people: db.prepare('SELECT COUNT(*) AS n FROM people').get().n,
    failures: stats.failures, lastError: stats.lastError, indexing: stats.running,
  };
}

/** Re-run grouping from scratch, keeping names and anything the user confirmed. */
export function regroupFaces(ownerId) {
  db.transaction(() => {
    const q = ownerId ? ' AND owner_id = ?' : '';
    const args = ownerId ? [ownerId] : [];
    db.prepare(`UPDATE faces SET person_id = NULL WHERE pinned = 0${q}`).run(...args);
    db.prepare(`DELETE FROM people WHERE name IS NULL AND id NOT IN (SELECT person_id FROM faces WHERE person_id IS NOT NULL)${q}`).run(...args);
  })();
  loadIndex();
  for (const [owner, idx] of index) {
    if (ownerId && owner !== ownerId) continue;
    // Highest-confidence faces first gives cleaner seeds.
    const order = db.prepare('SELECT id FROM faces WHERE owner_id = ? AND person_id IS NULL ORDER BY score DESC').all(owner).map((r) => r.id);
    for (const id of order) if (idx.has(id)) cluster(owner, id);
  }
}

export function rescanFaces() {
  db.prepare('DELETE FROM face_scans').run();
  failed.clear();
  stats.failures = 0; stats.lastError = null;
  if (facesEnabled) schedule(500);
}

// ---- helpers for the people API ----------------------------------------------
export function mergePeople(ownerId, fromId, intoId) {
  db.transaction(() => {
    db.prepare('UPDATE faces SET person_id = ?, pinned = CASE WHEN pinned = 2 THEN 2 ELSE 1 END WHERE person_id = ? AND owner_id = ?').run(intoId, fromId, ownerId);
    db.prepare('DELETE FROM people WHERE id = ? AND owner_id = ?').run(fromId, ownerId);
    db.prepare('UPDATE people SET updated_at = ? WHERE id = ?').run(now(), intoId);
  })();
  for (const f of ownerIndex(ownerId).values()) if (f.person === fromId) f.person = intoId;
}

export function pinPerson(personId) {
  db.prepare('UPDATE faces SET pinned = 1 WHERE person_id = ? AND pinned = 0').run(personId);
  for (const idx of index.values()) for (const f of idx.values()) if (f.person === personId && !f.pinned) f.pinned = 1;
}

/** Remove photos from a person; those faces never get auto-assigned again. */
export function detachPhotos(ownerId, personId, photoIds) {
  const faces = db.prepare(`SELECT id FROM faces WHERE person_id = ? AND owner_id = ? AND photo_id IN (${photoIds.map(() => '?').join(',')})`).all(personId, ownerId, ...photoIds);
  const upd = db.prepare('UPDATE faces SET person_id = NULL, pinned = 2 WHERE id = ?');
  for (const { id } of faces) { upd.run(id); const f = ownerIndex(ownerId).get(id); if (f) { f.person = null; f.pinned = 2; } }
  db.prepare('UPDATE people SET cover_face_id = NULL WHERE id = ? AND cover_face_id IN (SELECT id FROM faces WHERE person_id IS NULL)').run(personId);
  return faces.length;
}

/** Square face crop (cached) for avatars. */
export async function faceThumb(face) {
  const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(face.photo_id);
  const key = `${photo.id}_0_face${face.id}.webp`;
  const hit = await disk.get(key);
  if (hit) return hit;
  const base = await getDerivative(photo, 'base');
  const meta = await sharp(base).metadata();
  const W = meta.width, H = meta.height;
  const cx = (face.x + face.w / 2) * W, cy = (face.y + face.h / 2) * H;
  const side = Math.min(W, H, Math.max(face.w * W, face.h * H) * 1.7);
  const left = Math.round(Math.min(W - side, Math.max(0, cx - side / 2)));
  const top = Math.round(Math.min(H - side, Math.max(0, cy - side / 2 - side * 0.05)));
  const buf = await sharp(base).extract({ left, top, width: Math.round(side), height: Math.round(side) }).resize(256, 256).webp({ quality: 82 }).toBuffer();
  await disk.set(key, buf);
  return buf;
}

export function forgetFaces(photoIds) {
  const set = new Set(photoIds);
  for (const idx of index.values()) for (const [id, f] of idx) if (set.has(f.photoId)) idx.delete(id);
}
