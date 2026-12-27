// On-demand H.264 transcodes for videos browsers can't play (AVI, MKV, MPEG-2,
// or HEVC in browsers without HEVC support). One job at a time; files live in
// CACHE_DIR/video and are trimmed oldest-first beyond VIDEO_CACHE_MB. Copies without
// metadata, for visitors to shared albums that hide the location, are kept there too.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { resolveSafe, storageHealth } from './storage.js';
import { transcodeVideo, stripVideo, cleanVideoExt, fileExists, tools } from './media.js';
import { semaphore } from './cache.js';
import { httpError } from './db.js';

const dir = path.join(config.cacheDir, 'video');
const queue = semaphore(1);
const jobs = new Map(); // id -> { promise, error, startedAt }
// "h264": conversions made before metadata was left out were named <id>.mp4; they are never served again.
const fileFor = (photo) => path.join(dir, `${photo.id}.h264.mp4`);
/** Mark a cached file as used, for trimming. Not on every request: it would change the ETag mid-playback. */
const touch = (file) => fsp.stat(file).then((st) => (Date.now() - st.mtimeMs > 6 * 3600000 ? fsp.utimes(file, new Date(), new Date()) : null)).catch(() => {});

export async function ensureTranscode(photo) {
  const file = fileFor(photo);
  if (await fileExists(file)) {
    touch(file);
    return { ready: true, file };
  }
  const j = jobs.get(photo.id);
  if (j) return { ready: false, error: j.error };
  if (!tools.ffmpeg) return { ready: false, error: 'ffmpeg is not installed on the server' };
  if (!storageHealth().online) return { ready: false, error: 'Photo storage (NAS) is offline' };
  const job = { error: null, startedAt: Date.now() };
  jobs.set(photo.id, job);
  job.promise = queue(() => transcodeVideo(resolveSafe(photo.rel_path), file))
    .then(() => { jobs.delete(photo.id); trim(); })
    .catch((e) => { job.error = `Could not convert this video: ${e.message}`; setTimeout(() => jobs.delete(photo.id), 10 * 60000).unref(); });
  return { ready: false };
}

const cleanQueue = semaphore(2);
const cleaning = new Map(); // file -> promise

/** The video without location or other metadata: the path of a cached copy, made on first use. Throws rather than ever giving the original. */
export async function cleanVideo(photo) {
  const file = path.join(dir, `${photo.id}.clean${cleanVideoExt(photo.rel_path)}`);
  if (await fileExists(file)) { touch(file); return file; }
  if (!tools.ffmpeg) throw httpError(503, 'This video can’t be shared without its location: ffmpeg is not installed on the server');
  if (!storageHealth().online) throw httpError(503, 'Photo storage (NAS) is offline');
  if (!cleaning.has(file)) {
    cleaning.set(file, cleanQueue(() => stripVideo(resolveSafe(photo.rel_path), file)).then(() => { trim(file); })
      .finally(() => cleaning.delete(file)));
  }
  try { await cleaning.get(file); } catch (e) {
    console.warn(`[video] could not remove metadata from ${photo.id}: ${e.message}`);
    throw httpError(503, 'This video could not be prepared without its location');
  }
  return file;
}

export function dropTranscode(id) {
  fsp.readdir(dir).then((files) => Promise.all(files.filter((f) => f.startsWith(`${id}.`)).map((f) => fsp.unlink(path.join(dir, f)))))
    .catch(() => {});
}

/** keep: a file just made, about to be sent. */
async function trim(keep) {
  const max = config.videoCacheBytes;
  let files;
  try { files = await fsp.readdir(dir); } catch { return; }
  const stats = [];
  for (const f of files) {
    if (f.includes('.part')) continue;
    const st = await fsp.stat(path.join(dir, f)).catch(() => null);
    if (st) stats.push({ f, size: st.size, t: st.mtimeMs });
  }
  let total = stats.reduce((s, x) => s + x.size, 0);
  for (const x of stats.sort((a, b) => a.t - b.t)) {
    if (total <= max) break;
    if (keep && x.f === path.basename(keep)) continue;
    await fsp.unlink(path.join(dir, x.f)).catch(() => {});
    total -= x.size;
  }
}

export async function videoCacheStats() {
  let bytes = 0, count = 0;
  try {
    for (const f of await fsp.readdir(dir)) {
      const st = await fsp.stat(path.join(dir, f)).catch(() => null);
      if (st) { bytes += st.size; count++; }
    }
  } catch {}
  return { bytes, count, max: config.videoCacheBytes, transcoding: [...jobs.values()].filter((j) => !j.error).length };
}
