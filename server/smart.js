// Smart search: talks to the local ML service, keeps photo embeddings in
// SQLite plus an in-memory index, and indexes new/edited photos in the background.
import { config } from './config.js';
import { db, now } from './db.js';
import { getDerivative } from './cache.js';

export const smartEnabled = !!config.mlUrl;

const index = new Map();   // photoId -> { owner, vec: Float32Array }
let model = null;          // model name reported by the ML service
let health = { reachable: false, ready: false, error: smartEnabled ? 'Not checked yet' : 'ML_URL not set' };
const failed = new Map();  // photoId -> retry-after timestamp
const stats = { indexedThisRun: 0, failures: 0, lastError: null, running: false };

export async function ml(path, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (config.mlApiKey) headers.Authorization = `Bearer ${config.mlApiKey}`;
  const res = await fetch(`${config.mlUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(init.timeout || 60000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `ML service returned ${res.status}`);
  return data;
}

export const mlHealth = () => health;
export async function refreshHealth() {
  if (!smartEnabled) return health;
  try {
    const h = await ml('/health', { timeout: 5000 });
    health = { reachable: true, ready: !!h.ready, error: h.error || (h.ready ? null : 'Model loading'), dims: h.dims, queued: h.queued, faces: h.faces || null };
    if (h.ready && h.model !== model) { model = h.model; loadIndex(); }
  } catch (e) {
    health = { reachable: false, ready: false, error: `ML service unreachable: ${e.cause?.code || e.message}` };
  }
  return health;
}

function loadIndex() {
  index.clear();
  const rows = db.prepare('SELECT e.photo_id, e.vec, p.owner_id FROM photo_embeddings e JOIN photos p ON p.id = e.photo_id WHERE e.model = ?').all(model);
  for (const r of rows) index.set(r.photo_id, { owner: r.owner_id, vec: toVec(r.vec) });
  console.log(`[smart] model ${model}: ${index.size} photos indexed`);
}

const toVec = (blob) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
const toBlob = (arr) => Buffer.from(new Float32Array(arr).buffer);

async function indexPhoto(p) {
  const thumb = await getDerivative(p, 'thumb'); // from cache when possible; reflects edits
  const { embedding, model: m } = await ml('/embed/image', { method: 'POST', headers: { 'Content-Type': 'image/webp' }, body: thumb });
  db.prepare(`INSERT INTO photo_embeddings (photo_id, model, version, vec, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(photo_id) DO UPDATE SET model = excluded.model, version = excluded.version, vec = excluded.vec, created_at = excluded.created_at`)
    .run(p.id, m, p.version, toBlob(embedding), now());
  index.set(p.id, { owner: p.owner_id, vec: new Float32Array(embedding) });
}

let timer = null;
function schedule(ms) { clearTimeout(timer); timer = setTimeout(tick, ms); timer.unref?.(); }

async function tick() {
  if (stats.running) return;
  await refreshHealth();
  if (!health.ready) return schedule(30000);
  stats.running = true;
  try {
    const t = now();
    const batch = db.prepare(`SELECT p.* FROM photos p LEFT JOIN photo_embeddings e ON e.photo_id = p.id
      WHERE p.deleted_at IS NULL AND p.locked = 0 AND (e.photo_id IS NULL OR e.model != ? OR e.version != p.version)
      ORDER BY p.uploaded_at DESC LIMIT 64`).all(model).filter((p) => !(failed.get(p.id) > t));
    if (!batch.length) return schedule(60000);
    // Small worker pool so indexing keeps the ML service busy without flooding it.
    let i = 0;
    await Promise.all(Array.from({ length: Math.max(1, config.mlConcurrency) }, async () => {
      while (i < batch.length) {
        const p = batch[i++];
        try { await indexPhoto(p); stats.indexedThisRun++; failed.delete(p.id); }
        catch (e) { stats.failures++; stats.lastError = e.message; failed.set(p.id, now() + 15 * 60000); }
      }
    }));
    schedule(200);
  } finally {
    stats.running = false;
  }
}

/** Kick the indexer soon (after uploads, edits, imports). */
const nudgers = [];
export const onNudge = (fn) => nudgers.push(fn);
export function nudgeIndexer() {
  if (smartEnabled && !stats.running) schedule(1500);
  for (const fn of nudgers) fn();
}

export function startSmartIndexer() {
  if (!smartEnabled) return;
  console.log(`[smart] using ML service at ${config.mlUrl}`);
  schedule(3000);
}

/**
 * Rank a user's photos against a text query. Returns [{ id, score }] best first,
 * dropping clear non-matches (scores far below the best hit).
 */
export async function smartSearch(userId, query, { limit = 300, minScore = 0 } = {}) {
  if (!smartEnabled || !health.ready || !index.size) return null;
  const { embeddings: [q] } = await ml('/embed/text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ texts: [`a photo of ${query}`] }), timeout: 15000 });
  const qv = new Float32Array(q);
  const scored = [];
  // The caller re-checks every hit against the database (owner, locked, trash), so
  // the in-memory owner is only a pre-filter and may lag a lock/unlock.
  for (const [id, { vec }] of index) {
    let s = 0;
    for (let k = 0; k < qv.length; k++) s += qv[k] * vec[k];
    scored.push({ id, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  const cutoff = Math.max(minScore, 0.21, top - 0.035);
  return scored.filter((r) => r.score >= cutoff).slice(0, limit);
}

/** The stored image embedding for a photo, if indexed (used by the duplicate finder). */
export const embeddingOf = (id) => index.get(id)?.vec || null;

export function forgetPhotos(ids) { for (const id of ids) index.delete(id); }

export async function smartStatus() {
  await refreshHealth();
  const total = db.prepare('SELECT COUNT(*) AS n FROM photos WHERE deleted_at IS NULL AND locked = 0').get().n;
  const indexed = model
    ? db.prepare(`SELECT COUNT(*) AS n FROM photo_embeddings e JOIN photos p ON p.id = e.photo_id
        WHERE p.deleted_at IS NULL AND p.locked = 0 AND e.model = ? AND e.version = p.version`).get(model).n
    : 0;
  return { enabled: smartEnabled, url: config.mlUrl || null, model, ...health, total, indexed, failures: stats.failures, lastError: stats.lastError, indexing: stats.running };
}

export function rebuildIndex() {
  db.prepare('DELETE FROM photo_embeddings').run();
  index.clear();
  failed.clear();
  stats.failures = 0; stats.lastError = null;
  nudgeIndexer();
}

export const smartReady = () => smartEnabled && health.ready && index.size > 0;
