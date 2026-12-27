// Media beyond what sharp decodes natively:
//   • HEIC/HEIF (iPhone photos)  → libheif compiled to WebAssembly (heic-decode)
//   • Camera RAW (CR2, NEF, ARW, DNG, …) → the full-size JPEG preview every RAW
//     file carries; falls back to dcraw when it is installed
//   • Video → ffprobe for metadata, ffmpeg for a poster frame and for H.264
//     transcodes of formats browsers can't play
// Each decoder returns a display-oriented JPEG that the normal render pipeline uses.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import sharp from 'sharp';
import decodeHeic from 'heic-decode';
import exifr from 'exifr';

export { IMAGE_EXT, HEIC_EXT, RAW_EXT, VIDEO_EXT, ALL_EXT } from '../public/js/takeout-plan.js';
import { IMAGE_EXT, HEIC_EXT, RAW_EXT, VIDEO_EXT } from '../public/js/takeout-plan.js';

const VIDEO_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.3gp': 'video/3gpp', '.3g2': 'video/3gpp2', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv',
};

/** 'image' | 'heic' | 'raw' | 'video' | null, by file extension. */
export function mediaKind(name) {
  const ext = path.extname(String(name)).toLowerCase();
  if (IMAGE_EXT.has(ext)) return 'image';
  if (HEIC_EXT.has(ext)) return 'heic';
  if (RAW_EXT.has(ext)) return 'raw';
  if (VIDEO_EXT.has(ext)) return 'video';
  return null;
}

/** How the stored photo row must be decoded: null = sharp reads the original directly. */
export function sourceKind(p) {
  if (p.media_type === 'video') return 'video';
  if (/^image\/(heic|heif)$/.test(p.mime || '')) return 'heic';
  if ((p.mime || '').startsWith('image/x-raw')) return 'raw';
  return null;
}

function hasTool(cmd, arg = '-version') {
  try { return spawnSync(cmd, [arg], { stdio: 'ignore', timeout: 5000 }).error == null; } catch { return false; }
}
export const tools = {
  ffmpeg: hasTool(process.env.FFMPEG_PATH || 'ffmpeg'),
  ffprobe: hasTool(process.env.FFPROBE_PATH || 'ffprobe'),
  dcraw: hasTool('dcraw', '-v'),
  heifConvert: hasTool('heif-convert', '--version'),
};
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

function run(cmd, args, { timeout = 120000, maxBytes = 200 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    let size = 0;
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeout);
    p.stdout.on('data', (d) => { size += d.length; if (size > maxBytes) p.kill('SIGKILL'); else out.push(d); });
    p.stderr.on('data', (d) => { if (err.length < 50) err.push(d); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} failed (${code}): ${Buffer.concat(err).toString().trim().split('\n').pop()}`));
    });
  });
}

const toJpeg = (img) => img.jpeg({ quality: 92, mozjpeg: false, chromaSubsampling: '4:4:4' }).toBuffer();

// ---- HEIC -----------------------------------------------------------------
/** HEIF/HEIC/AVIF files are ISO media files: "ftyp" at byte 4. */
const isIsoMedia = (head) => head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp';
export async function looksLikeHeif(file) {
  const fh = await fsp.open(file, 'r');
  // AVIF shares the container but sharp reads it natively.
  try { const b = Buffer.alloc(12); await fh.read(b, 0, 12, 0); return isIsoMedia(b) && !b.toString('latin1', 8, 12).startsWith('avi'); } finally { await fh.close(); }
}

export async function decodeHeicFile(file) {
  const buf = await fsp.readFile(file);
  // Some ".heic" files are really JPEG or PNG (saved or renamed by other apps): sharp reads those.
  if (!isIsoMedia(buf)) return toJpeg(sharp(buf).rotate());
  try {
    const { width, height, data } = await decodeHeic({ buffer: buf });
    // libheif already applies the stored rotation, so the result is display-oriented.
    return toJpeg(sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 } }).removeAlpha());
  } catch (e) {
    // The WebAssembly decoder can't do every HEIC (very large or unusual ones);
    // the native libheif tool, when installed, usually can.
    if (!tools.heifConvert) throw e;
    console.warn(`[heic] ${path.basename(file)}: ${e.message || e}; trying heif-convert`);
    return heifConvert(file);
  }
}

export async function heifConvert(file) {
  const base = path.join(os.tmpdir(), `heic-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await run('heif-convert', ['-q', '92', file, `${base}.jpg`], { timeout: 180000 });
    // With several top-level images it writes base-1.jpg, base-2.jpg, …; the first is the primary.
    const out = await fsp.readFile(`${base}.jpg`).catch(() => fsp.readFile(`${base}-1.jpg`));
    return toJpeg(sharp(out));
  } finally {
    const dir = path.dirname(base), stem = path.basename(base);
    for (const f of await fsp.readdir(dir).catch(() => [])) if (f.startsWith(stem)) await fsp.unlink(path.join(dir, f)).catch(() => {});
  }
}

// ---- RAW ------------------------------------------------------------------
/** Find embedded JPEG streams (SOI … EOI) and return the largest decodable one. */
async function largestEmbeddedJpeg(buf) {
  const candidates = [];
  for (let i = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff])); i !== -1 && candidates.length < 64; i = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]), i + 3)) {
    candidates.push(i);
  }
  let best = null;
  for (const start of candidates) {
    // Walk the JPEG markers to the start of scan, then look for EOI.
    let p = start + 2, ok = false;
    while (p + 4 < buf.length) {
      if (buf[p] !== 0xff) break;
      const marker = buf[p + 1];
      const len = buf.readUInt16BE(p + 2);
      if (marker === 0xda) { ok = true; p += 2 + len; break; }
      p += 2 + len;
    }
    if (!ok) continue;
    const end = buf.indexOf(Buffer.from([0xff, 0xd9]), p);
    if (end === -1) continue;
    const size = end + 2 - start;
    if (best && size <= best.size) continue;
    try {
      const jpeg = buf.subarray(start, end + 2);
      const m = await sharp(jpeg).metadata();
      if (m.width >= 320) best = { jpeg, size, meta: m };
    } catch {}
  }
  return best;
}

const ORIENT_DEG = { 3: 180, 6: 90, 8: 270 };

export async function decodeRawFile(file, orientation) {
  if (orientation == null) orientation = await exifr.orientation(file).catch(() => 1) || 1;
  const buf = await fsp.readFile(file);
  const best = await largestEmbeddedJpeg(buf);
  if (best && (best.meta.width >= 1200 || !tools.dcraw)) {
    // Previews carry their own orientation only sometimes; otherwise use the RAW's.
    const img = (best.meta.orientation || 1) > 1 ? sharp(best.jpeg).rotate() : sharp(best.jpeg).rotate(ORIENT_DEG[orientation] || 0);
    return toJpeg(img);
  }
  if (tools.dcraw) {
    const tiff = await run('dcraw', ['-c', '-w', '-T', '-h', file], { timeout: 180000 }); // half-size, camera WB, TIFF out
    return toJpeg(sharp(tiff).rotate(ORIENT_DEG[orientation] || 0));
  }
  throw new Error('No embedded preview in this RAW file and dcraw is not installed');
}

// ---- Video ----------------------------------------------------------------
function parseIso6709(s) {
  const m = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/.exec(String(s || ''));
  return m ? { lat: +m[1], lng: +m[2] } : null;
}
function parseVideoDate(tags) {
  // Apple stores local time with an offset; keep the wall-clock time (as photos do).
  const apple = tags['com.apple.quicktime.creationdate'];
  const m = apple && /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(apple);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const t = Date.parse(tags.creation_time || tags.date || '');
  return Number.isFinite(t) && t > 0 ? { utc: t } : null;
}

// Untrusted input: only read local files, and only with real video demuxers, so a crafted
// "video" (e.g. an HLS playlist) can't make ffmpeg fetch URLs or read other files.
const SAFE_INPUT = ['-protocol_whitelist', 'file', '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,mpegvideo,asf,flv,dv,h264,hevc,mjpeg,ogg'];

export async function probeVideo(file) {
  if (!tools.ffprobe) throw new Error('Video support needs ffmpeg/ffprobe installed');
  const out = JSON.parse((await run(FFPROBE, ['-v', 'quiet', ...SAFE_INPUT, '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 60000 })).toString());
  const v = (out.streams || []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!v) throw new Error('No video stream found');
  const tags = Object.fromEntries(Object.entries({ ...(out.format?.tags || {}), ...(v.tags || {}) }).map(([k, val]) => [k.toLowerCase(), val]));
  let rotation = +(v.tags?.rotate || 0);
  for (const sd of v.side_data_list || []) if (sd.rotation != null) rotation = +sd.rotation;
  let width = v.width, height = v.height;
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  const gps = parseIso6709(tags['com.apple.quicktime.location.iso6709'] || tags.location || tags['location-eng']);
  const str = (s) => (typeof s === 'string' && s.trim() ? s.trim().slice(0, 120) : null);
  return {
    width, height,
    duration: +out.format?.duration || +v.duration || null,
    codec: v.codec_name || null,
    takenAt: parseVideoDate(tags),
    gpsLat: gps?.lat ?? null, gpsLng: gps?.lng ?? null,
    cameraMake: str(tags['com.apple.quicktime.make'] || tags.make),
    cameraModel: str(tags['com.apple.quicktime.model'] || tags.model),
  };
}

export const videoMime = (name) => VIDEO_MIME[path.extname(name).toLowerCase()] || 'video/mp4';

export async function videoPoster(file, duration) {
  if (!tools.ffmpeg) throw new Error('Video support needs ffmpeg installed');
  const at = duration > 2 ? Math.min(1, duration / 3) : 0;
  const frame = await run(FFMPEG, ['-v', 'error', '-ss', String(at), ...SAFE_INPUT, '-i', file, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'], { timeout: 60000 });
  if (!frame.length) throw new Error('Could not extract a video frame');
  return toJpeg(sharp(frame));
}

// Codecs/containers that browsers generally play without transcoding.
const PLAYABLE_CODECS = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const PLAYABLE_CONTAINERS = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
export const isWebPlayable = (p) => PLAYABLE_CONTAINERS.has(p.mime) && PLAYABLE_CODECS.has(p.video_codec);

/** Transcode to a web-friendly H.264/AAC MP4 (max 1080p) at outFile. */
export async function transcodeVideo(file, outFile) {
  const tmp = `${outFile}.part.mp4`;
  await fsp.mkdir(path.dirname(outFile), { recursive: true });
  await run(FFMPEG, ['-v', 'error', '-y', ...SAFE_INPUT, '-i', file,
    '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1', // no location: visitors get these too
    '-vf', "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp], { timeout: 6 * 3600000, maxBytes: 1024 * 1024 });
  await fsp.rename(tmp, outFile);
}

// Extension → ffmpeg container for metadata-free copies; anything else becomes Matroska.
const CLEAN_FORMATS = { '.mp4': 'mp4', '.m4v': 'mp4', '.mov': 'mov', '.qt': 'mov', '.3gp': '3gp', '.3g2': '3g2', '.mkv': 'matroska', '.webm': 'webm',
  '.avi': 'avi', '.mts': 'mpegts', '.m2ts': 'mpegts', '.ts': 'mpegts', '.wmv': 'asf', '.mpg': 'mpeg', '.mpeg': 'mpeg' };
export const cleanVideoExt = (name) => { const e = path.extname(name || '').toLowerCase(); return CLEAN_FORMATS[e] ? e : '.mkv'; };

/**
 * Copy a video without its metadata (location, camera, dates) at outFile. Picture and sound are
 * copied as they are, so it's quick and loses no quality. Only the main video and audio tracks
 * are kept: phones and action cameras also store GPS in extra data tracks.
 */
export async function stripVideo(file, outFile) {
  const ext = path.extname(outFile), format = CLEAN_FORMATS[ext];
  const tmp = `${outFile}.part${ext}`;
  await fsp.mkdir(path.dirname(outFile), { recursive: true });
  try {
    await run(FFMPEG, ['-v', 'error', '-y', ...SAFE_INPUT, '-i', file,
      '-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1',
      '-strict', 'unofficial', // keeps Dolby Vision
      ...(['mp4', 'mov', '3gp', '3g2'].includes(format) ? ['-movflags', '+faststart'] : []),
      '-f', format, tmp], { timeout: 30 * 60000, maxBytes: 1024 * 1024 });
    await fsp.rename(tmp, outFile);
  } catch (e) { await fsp.unlink(tmp).catch(() => {}); throw e; }
}

export const fileExists = (f) => fs.promises.access(f).then(() => true, () => false);
