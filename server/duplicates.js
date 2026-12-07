// Duplicate finder.
//
//  • Duplicates: the same picture saved more than once — resized, recompressed,
//    re-saved by a messaging app, screenshots of photos. Found with a perceptual
//    fingerprint (64-bit difference hash of the thumbnail), so it works without the
//    ML service. Byte-identical files never get this far: uploads are deduplicated.
//  • Similar shots: bursts and near-identical frames taken seconds apart. Found with
//    the smart-search image embeddings, so only when the ML service is in use.
import sharp from 'sharp';
import { db, now } from './db.js';
import { getDerivative, renderQueue } from './cache.js';
import { storageHealth } from './storage.js';
import { embeddingOf } from './smart.js';
import { nudgeGeocoder } from './geocode.js';

db.exec(`CREATE TABLE IF NOT EXISTS duplicate_dismissed (
  owner_id INTEGER NOT NULL,
  a TEXT NOT NULL, b TEXT NOT NULL,          -- photo ids, a < b
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, a, b)
)`);

const MAX_DISTANCE = 4;        // differing bits out of 64 that still count as the same picture
const SIMILAR_SECONDS = 30;    // similar shots must be taken this close together
const SIMILAR_SCORE = 0.95;    // and look this alike (cosine of CLIP embeddings)

/** 64-bit difference hash of an image, as 16 hex characters. */
export async function dhash(input) {
  const { data } = await sharp(input).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let hex = '';
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (data[y * 9 + x] < data[y * 9 + x + 1] ? 1 : 0);
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

const POP = new Uint8Array(256).map((_, i) => { let c = 0; for (let v = i; v; v >>= 1) c += v & 1; return c; });
function distance(a, b) {
  let d = 0;
  for (let i = 0; i < 8; i++) d += POP[a[i] ^ b[i]];
  return d;
}
const bytesOf = (hex) => Uint8Array.from(hex.match(/../g), (x) => parseInt(x, 16));

// ---- Fingerprint the existing library in the background (new uploads get one at ingest).
let hashing = false, hashTimer = null;
const hashStats = { done: 0, failed: 0 };
export function startHasher(delay = 20000) {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(hashMissing, delay);
  hashTimer.unref?.();
}
async function hashMissing() {
  if (hashing) return;
  hashing = true;
  try {
    const next = db.prepare(`SELECT * FROM photos WHERE dhash IS NULL AND media_type = 'image' AND deleted_at IS NULL ORDER BY taken_at DESC LIMIT 50`);
    const save = db.prepare('UPDATE photos SET dhash = ? WHERE id = ?');
    while (true) {
      if (!storageHealth().online) return startHasher(60000);
      const batch = next.all();
      if (!batch.length) return;
      for (const p of batch) {
        const s = renderQueue.stats();
        if (s.active || s.queued) await new Promise((r) => setTimeout(r, 1500)); // stay out of the way
        try { save.run(await dhash(await getDerivative(p, 'thumb')), p.id); hashStats.done++; } catch { save.run('', p.id); hashStats.failed++; }
      }
    }
  } finally {
    hashing = false;
  }
}
export function hashProgress(ownerId) {
  const r = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN dhash IS NULL THEN 1 ELSE 0 END) AS pending FROM photos
    WHERE owner_id = ? AND media_type = 'image' AND deleted_at IS NULL`).get(ownerId);
  return { total: r.total, pending: r.pending || 0 };
}

/** Groups of duplicate / similar photos for one user: [{ kind, ids }] */
export function findDuplicates(ownerId) {
  const rows = db.prepare(`SELECT id, dhash, taken_at FROM photos WHERE owner_id = ? AND deleted_at IS NULL AND locked = 0
    AND media_type = 'image' AND live_photo_id IS NULL AND dhash IS NOT NULL AND dhash != ''`).all(ownerId);
  const dismissed = new Set(db.prepare('SELECT a, b FROM duplicate_dismissed WHERE owner_id = ?').all(ownerId).map((d) => `${d.a}|${d.b}`));
  const pairKey = (x, y) => (x < y ? `${x}|${y}` : `${y}|${x}`);

  const parent = rows.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const similarEdge = new Set();
  const join = (i, j, kind) => {
    if (dismissed.has(pairKey(rows[i].id, rows[j].id))) return;
    const a = find(i), b = find(j);
    if (a !== b) parent[a] = b;
    if (kind === 'similar') similarEdge.add(i).add(j);
  };

  // Duplicates. Split the 64 bits into 5 chunks: two hashes within 4 bits of each
  // other must agree exactly on at least one chunk, so only those pairs are compared.
  const hashes = rows.map((r) => bytesOf(r.dhash));
  const big = rows.map((r) => BigInt(`0x${r.dhash}`));
  const CHUNKS = [[0, 13], [13, 26], [26, 39], [39, 52], [52, 64]];
  for (const [lo, hi] of CHUNKS) {
    const buckets = new Map();
    const mask = (1n << BigInt(hi - lo)) - 1n;
    big.forEach((v, i) => {
      const k = Number((v >> BigInt(lo)) & mask);
      const b = buckets.get(k);
      if (b) b.push(i); else buckets.set(k, [i]);
    });
    for (const b of buckets.values()) {
      if (b.length < 2 || b.length > 400) continue; // a huge bucket is flat images (all black/white), not duplicates
      for (let x = 0; x < b.length; x++) for (let y = x + 1; y < b.length; y++) {
        if (distance(hashes[b[x]], hashes[b[y]]) <= MAX_DISTANCE) join(b[x], b[y], 'duplicate');
      }
    }
  }

  // Similar shots: compare each photo with the ones taken just after it.
  const order = rows.map((_, i) => i).sort((a, b) => rows[a].taken_at - rows[b].taken_at);
  for (let x = 0; x < order.length; x++) {
    const va = embeddingOf(rows[order[x]].id);
    if (!va) continue;
    for (let y = x + 1; y < order.length && rows[order[y]].taken_at - rows[order[x]].taken_at <= SIMILAR_SECONDS * 1000; y++) {
      const vb = embeddingOf(rows[order[y]].id);
      if (!vb) continue;
      let s = 0;
      for (let k = 0; k < va.length; k++) s += va[k] * vb[k];
      if (s >= SIMILAR_SCORE) join(order[x], order[y], 'similar');
    }
  }

  const groups = new Map();
  rows.forEach((r, i) => { const g = find(i); (groups.get(g) || groups.set(g, []).get(g)).push(i); });
  return [...groups.values()].filter((g) => g.length > 1).map((g) => ({
    kind: g.some((i) => similarEdge.has(i)) ? 'similar' : 'duplicate',
    ids: g.map((i) => rows[i].id),
  }));
}

export function dismissGroup(ownerId, ids) {
  const ins = db.prepare('INSERT OR IGNORE INTO duplicate_dismissed (owner_id, a, b, created_at) VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const [a, b] = ids[i] < ids[j] ? [ids[i], ids[j]] : [ids[j], ids[i]];
      ins.run(ownerId, a, b, now());
    }
  })();
}

/**
 * Keep one photo and move the others to the trash. The kept photo inherits what the
 * others had that it lacks: album membership, favourite, caption, location.
 */
export function resolveGroup(ownerId, keepId, trashIds) {
  const get = db.prepare('SELECT * FROM photos WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND locked = 0');
  const keep = get.get(keepId, ownerId);
  if (!keep) return 0;
  const others = trashIds.filter((id) => id !== keepId).map((id) => get.get(id, ownerId)).filter(Boolean);
  let n = 0;
  db.transaction(() => {
    const k = { ...keep };
    for (const o of others) {
      db.prepare(`INSERT OR IGNORE INTO album_photos (album_id, photo_id, added_by, added_at, position)
        SELECT album_id, ?, added_by, added_at, position FROM album_photos WHERE photo_id = ?`).run(keep.id, o.id);
      if (o.favorite) k.favorite = 1;
      if (!k.description && o.description) k.description = o.description;
      if (k.gps_lat == null && o.gps_lat != null) { k.gps_lat = o.gps_lat; k.gps_lng = o.gps_lng; }
      n += db.prepare('UPDATE photos SET deleted_at = ? WHERE id = ?').run(now(), o.id).changes;
      db.prepare('UPDATE photos SET deleted_at = ? WHERE live_photo_id = ? AND deleted_at IS NULL').run(now(), o.id);
    }
    db.prepare('UPDATE photos SET favorite = ?, description = ?, gps_lat = ?, gps_lng = ? WHERE id = ?')
      .run(k.favorite, k.description, k.gps_lat, k.gps_lng, keep.id);
    if (keep.gps_lat == null && k.gps_lat != null) db.prepare('UPDATE photos SET place_country = NULL WHERE id = ?').run(keep.id);
  })();
  nudgeGeocoder();
  return n;
}
