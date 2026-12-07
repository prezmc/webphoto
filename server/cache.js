// Two-tier derivative cache:
//   1. In-memory LRU (bytes-bounded) for hot thumbnails.
//   2. Local-disk LRU (bytes-bounded) for all rendered variants.
// Renders are de-duplicated in flight and bounded by a concurrency queue so a
// scroll through 10k photos does not hammer the NAS.
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { VARIANTS, render, parseEdits } from './imaging.js';
import { resolveSafe, storageHealth } from './storage.js';
import { httpError } from './db.js';
import { sourceKind, decodeHeicFile, decodeRawFile, videoPoster } from './media.js';

class MemLRU {
  constructor(max) { this.max = max; this.map = new Map(); this.bytes = 0; this.hits = 0; this.misses = 0; }
  get(k) {
    const v = this.map.get(k);
    if (!v) { this.misses++; return null; }
    this.map.delete(k); this.map.set(k, v); this.hits++;
    return v;
  }
  set(k, v) {
    if (v.length > this.max / 8) return;
    this.delete(k);
    this.map.set(k, v); this.bytes += v.length;
    while (this.bytes > this.max && this.map.size) {
      const [ok, ov] = this.map.entries().next().value;
      this.map.delete(ok); this.bytes -= ov.length;
    }
  }
  delete(k) { const v = this.map.get(k); if (v) { this.map.delete(k); this.bytes -= v.length; } }
  deletePrefix(p) { for (const k of [...this.map.keys()]) if (k.startsWith(p)) this.delete(k); }
  clear() { this.map.clear(); this.bytes = 0; }
  stats() { return { bytes: this.bytes, max: this.max, entries: this.map.size, hits: this.hits, misses: this.misses }; }
}

class DiskLRU {
  constructor(dir, max) { this.dir = dir; this.max = max; this.index = new Map(); this.bytes = 0; this.hits = 0; this.misses = 0; }
  file(k) { return path.join(this.dir, k.slice(0, 2), k); }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    const entries = [];
    for (const shard of await fsp.readdir(this.dir)) {
      if (shard.length !== 2) continue;
      const sdir = path.join(this.dir, shard);
      let files = [];
      try { files = await fsp.readdir(sdir); } catch { continue; }
      for (const f of files) {
        const full = path.join(sdir, f);
        if (f.endsWith('.tmp')) { await fsp.unlink(full).catch(() => {}); continue; }
        try {
          const st = await fsp.stat(full);
          entries.push({ k: f, size: st.size, t: Math.max(st.atimeMs, st.mtimeMs) });
        } catch {}
      }
    }
    entries.sort((a, b) => a.t - b.t);
    for (const e of entries) { this.index.set(e.k, e.size); this.bytes += e.size; }
    this.evict();
  }

  async get(k) {
    if (!this.index.has(k)) { this.misses++; return null; }
    try {
      const buf = await fsp.readFile(this.file(k));
      const size = this.index.get(k);
      this.index.delete(k); this.index.set(k, size); // touch
      this.hits++;
      return buf;
    } catch {
      this.remove(k); this.misses++;
      return null;
    }
  }

  async set(k, buf) {
    const f = this.file(k);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, f);
    if (this.index.has(k)) this.bytes -= this.index.get(k);
    this.index.delete(k);
    this.index.set(k, buf.length);
    this.bytes += buf.length;
    this.evict();
  }

  remove(k) {
    if (!this.index.has(k)) return;
    this.bytes -= this.index.get(k);
    this.index.delete(k);
    fsp.unlink(this.file(k)).catch(() => {});
  }
  evict() {
    while (this.bytes > this.max && this.index.size) this.remove(this.index.keys().next().value);
  }
  deletePrefix(p) { for (const k of [...this.index.keys()]) if (k.startsWith(p)) this.remove(k); }
  clear() { for (const k of [...this.index.keys()]) this.remove(k); }
  stats() { return { bytes: this.bytes, max: this.max, entries: this.index.size, hits: this.hits, misses: this.misses }; }
}

export const mem = new MemLRU(config.memCacheBytes);
export const disk = new DiskLRU(path.join(config.cacheDir, 'derivatives'), config.cacheMaxBytes);
export const initCache = () => disk.init();

export function semaphore(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  const run = (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
  run.stats = () => ({ active, queued: queue.length, limit: n });
  return run;
}
export const renderQueue = semaphore(config.renderConcurrency);

const inflight = new Map();
let renders = 0;

export const cacheKey = (photo, variant) => `${photo.id}_${VARIANTS[variant].unedited ? 0 : photo.version}_${variant}.webp`;

export async function getDerivative(photo, variant) {
  const spec = VARIANTS[variant];
  if (!spec) throw httpError(404, 'Unknown size');
  const key = cacheKey(photo, variant);
  let buf = mem.get(key);
  if (buf) return buf;
  buf = await disk.get(key);
  if (buf) { if (spec.mem) mem.set(key, buf); return buf; }
  if (inflight.has(key)) return inflight.get(key);

  if (!storageHealth().online) throw httpError(503, 'Photo storage (NAS) is offline and this image is not cached');
  const src = await sourceFor(photo);
  const p = renderQueue(async () => {
    const out = await render(src, spec.unedited ? null : parseEdits(photo.edits), { w: spec.w, h: spec.h, quality: spec.quality });
    renders++;
    await disk.set(key, out);
    if (spec.mem) mem.set(key, out);
    return out;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ---- Decoded sources -------------------------------------------------------
// HEIC, RAW and video can't be read by sharp directly. Their decoded, display-
// oriented JPEG ("source") is cached on local disk so the NAS file is decoded once.
const sourceKey = (photo) => `${photo.id}_0_source.jpg`;
const sourceInflight = new Map();

export async function decodeSource(abs, kind, { orientation, duration } = {}) {
  if (kind === 'heic') return decodeHeicFile(abs);
  if (kind === 'raw') return decodeRawFile(abs, orientation);
  if (kind === 'video') return videoPoster(abs, duration);
  throw new Error(`Unknown source kind ${kind}`);
}

/** A path or Buffer that sharp can read for this photo. */
export async function sourceFor(photo) {
  const kind = sourceKind(photo);
  if (!kind) return resolveSafe(photo.rel_path);
  const key = sourceKey(photo);
  const hit = await disk.get(key);
  if (hit) return hit;
  if (sourceInflight.has(key)) return sourceInflight.get(key);
  if (!storageHealth().online) throw httpError(503, 'Photo storage (NAS) is offline and this image is not cached');
  const p = renderQueue(() => decodeSource(resolveSafe(photo.rel_path), kind, { duration: photo.duration }))
    .then(async (buf) => { await disk.set(key, buf); return buf; })
    .finally(() => sourceInflight.delete(key));
  sourceInflight.set(key, p);
  return p;
}
export const primeSource = (photo, buf) => disk.set(sourceKey(photo), buf);

/** Store a pre-rendered derivative (e.g. thumbnail made at upload time). */
export async function primeDerivative(photo, variant, buf) {
  const key = cacheKey(photo, variant);
  await disk.set(key, buf);
  if (VARIANTS[variant].mem) mem.set(key, buf);
}

/** Drop cached renders for a photo. keepBase keeps the unedited editor source. */
export function purgePhoto(id, { keepBase = false } = {}) {
  for (const c of [mem, disk]) {
    if (keepBase) {
      for (const v of Object.keys(VARIANTS)) if (!VARIANTS[v].unedited) {
        for (const k of [...(c === mem ? c.map.keys() : c.index.keys())]) if (k.startsWith(`${id}_`) && k.endsWith(`_${v}.webp`)) (c === mem ? c.delete(k) : c.remove(k));
      }
    } else {
      c.deletePrefix(`${id}_`);
    }
  }
}

export function cacheStats() {
  return { memory: mem.stats(), disk: disk.stats(), renders, queue: renderQueue.stats() };
}
export function clearCache() { mem.clear(); disk.clear(); }
