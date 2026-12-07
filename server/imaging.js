import sharp from 'sharp';
import exifr from 'exifr';
import { normalizeEdits, isIdentity, colorOps } from '../public/js/edits-math.js';

sharp.cache(false);

export const VARIANTS = {
  thumb: { w: 720, h: 480, quality: 76, mem: true },
  preview: { w: 2048, h: 2048, quality: 84 },
  full: { w: 4096, h: 4096, quality: 88 },
  base: { w: 1600, h: 1600, quality: 85, unedited: true }, // editor source
};

export const FORMATS = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  webp: { mime: 'image/webp', ext: 'webp' },
  png: { mime: 'image/png', ext: 'png' },
  avif: { mime: 'image/avif', ext: 'avif' },
};

const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', tiff: 'image/tiff', avif: 'image/avif', heif: 'image/heif' };

export function parseEdits(json) {
  if (!json) return null;
  try {
    const e = normalizeEdits(typeof json === 'string' ? JSON.parse(json) : json);
    return isIdentity(e) ? null : e;
  } catch {
    return null;
  }
}

function encode(img, format, quality) {
  switch (format) {
    case 'jpeg': return img.jpeg({ quality, mozjpeg: true });
    case 'png': return img.png({ compressionLevel: 8 });
    case 'avif': return img.avif({ quality, effort: 4 });
    default: return img.webp({ quality, effort: 4 });
  }
}

/**
 * Render an image with non-destructive edits applied, fitting inside w×h.
 * Three stages: orient+downscale → rotate/flip/colour matrix → crop/contrast/encode.
 */
export async function render(src, edits, { w, h, format = 'webp', quality = 82 } = {}) {
  const e = edits ? normalizeEdits(edits) : null;
  const opts = { failOn: 'none' };
  const meta = await sharp(src, opts).metadata();
  let W = meta.width, H = meta.height;
  if ((meta.orientation || 1) >= 5) [W, H] = [H, W];

  if (!e || isIdentity(e)) {
    let img = sharp(src, opts).rotate();
    if (w || h) img = img.resize({ width: w, height: h, fit: 'inside', withoutEnlargement: true });
    return encode(img, format, quality).toBuffer();
  }

  const [RW, RH] = e.rotate % 180 ? [H, W] : [W, H];
  const crop = e.crop || { x: 0, y: 0, w: 1, h: 1 };
  const scale = Math.min(1, (w || Infinity) / (crop.w * RW), (h || Infinity) / (crop.h * RH));
  const color = colorOps(e);

  let s1 = sharp(src, opts).rotate();
  if (scale < 1) s1 = s1.resize({ width: Math.max(1, Math.round(W * scale)), height: Math.max(1, Math.round(H * scale)), fit: 'fill' });
  if (color && meta.hasAlpha) s1 = s1.flatten({ background: '#ffffff' });
  s1 = s1.toColourspace('srgb');
  let { data, info } = await s1.raw().toBuffer({ resolveWithObject: true });

  if (e.rotate || e.flipH || e.flipV || color?.matrix) {
    let s2 = sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
    if (e.rotate) s2 = s2.rotate(e.rotate);
    if (e.flipV) s2 = s2.flip();
    if (e.flipH) s2 = s2.flop();
    if (color?.matrix) s2 = s2.recomb(color.matrix);
    ({ data, info } = await s2.raw().toBuffer({ resolveWithObject: true }));
  }

  let s3 = sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
  if (e.crop) {
    const left = Math.min(info.width - 1, Math.round(crop.x * info.width));
    const top = Math.min(info.height - 1, Math.round(crop.y * info.height));
    const width = Math.max(1, Math.min(info.width - left, Math.round(crop.w * info.width)));
    const height = Math.max(1, Math.min(info.height - top, Math.round(crop.h * info.height)));
    s3 = s3.extract({ left, top, width, height });
  }
  if (color?.linear) s3 = s3.linear(color.a, color.b);
  return encode(s3, format, quality).toBuffer();
}

const finite = (v) => (Number.isFinite(v) ? v : null);
function fmtExposure(t) {
  if (!Number.isFinite(t) || t <= 0) return null;
  return t >= 1 ? `${+t.toFixed(1)}s` : `1/${Math.round(1 / t)}s`;
}

/** Validate an image and pull out dimensions + EXIF. Throws for non-images. */
export async function readMetadata(file, { decoded } = {}) {
  // decoded: display-oriented JPEG made by a decoder (HEIC/RAW); EXIF still comes from the file.
  const meta = await sharp(decoded || file, { failOn: 'none' }).metadata();
  if (!meta.width || !meta.height) throw new Error('Not an image');
  let width = meta.width, height = meta.height;
  if (!decoded && (meta.orientation || 1) >= 5) [width, height] = [height, width];

  let ex = {};
  try {
    ex = (await exifr.parse(file, { translateValues: false, tiff: true, ifd0: true, exif: true, gps: true, xmp: false, icc: false, iptc: false, jfif: false })) || {};
  } catch {}
  const dt = ex.DateTimeOriginal || ex.CreateDate || ex.ModifyDate;
  // Store EXIF wall-clock time as if it were UTC (cameras record no zone).
  const takenAt = dt instanceof Date && !Number.isNaN(+dt)
    ? Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate(), dt.getHours(), dt.getMinutes(), dt.getSeconds())
    : null;
  const iso = Array.isArray(ex.ISO) ? ex.ISO[0] : ex.ISO;
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);

  return {
    width, height,
    mime: MIME[meta.format] || `image/${meta.format}`,
    takenAt,
    cameraMake: str(ex.Make),
    cameraModel: str(ex.Model),
    lens: str(ex.LensModel),
    iso: finite(iso),
    exposure: fmtExposure(ex.ExposureTime),
    aperture: finite(ex.FNumber),
    focalLength: finite(ex.FocalLength),
    gpsLat: finite(ex.latitude),
    gpsLng: finite(ex.longitude),
    orientation: ex.Orientation,
  };
}

/**
 * Auto-enhance: analyse a small copy of the photo and suggest slider values
 * (brightness, contrast, saturation, warmth on the editor's −100…100 scale).
 * Gentle by design — it corrects dull, dark or colour-cast photos without
 * flattening ones that are already well exposed.
 */
export async function autoEnhance(input) {
  const { data, info } = await sharp(input, { failOn: 'none' }).rotate().resize(256, 256, { fit: 'inside' })
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const n = info.width * info.height;
  const hist = new Uint32Array(256);
  let sr = 0, sg = 0, sb = 0, chroma = 0, neutral = 0, nr = 0, nb = 0;
  for (let i = 0; i < data.length; i += 3) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    hist[y]++;
    sr += r; sg += g; sb += b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    chroma += mx - mn;
    // Grey-ish mid-tones are the best evidence of a colour cast.
    if (mx - mn < 25 && y > 40 && y < 220) { neutral++; nr += r; nb += b; }
  }
  const pct = (p) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= p * n) return v; } return 255; };
  const lo = pct(0.01), mid = pct(0.5), hi = pct(0.99);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  // Brightness: only fix clearly dark or washed-out photos (factor k = 1 + brightness/200).
  let k = mid < 105 ? 115 / Math.max(mid, 1) : mid > 180 ? 165 / mid : 1;
  k = 1 + (clamp(k, 0.85, 1.4) - 1) * 0.6;
  const brightness = Math.round(clamp((k - 1) * 200, -20, 45));

  // Contrast: stretch a narrow 1–99 % range towards 10…245, never flatten (a = 1 + contrast/200).
  const spread = Math.max(1, (hi - lo) * k);
  const a = 1 + (clamp(235 / spread, 1, 1.3) - 1) * 0.6;
  const contrast = Math.round(clamp((a - 1) * 200, 0, 36));

  // Warmth: neutralise a clear cast measured on near-grey pixels, at modest strength.
  let warmth = 0;
  if (neutral > n * 0.05) {
    const R = nr / neutral, B = nb / neutral;
    const cast = (B - R) / (R + B);
    if (Math.abs(cast) > 0.03) warmth = Math.round(clamp((cast / 0.12) * 100 * 0.4, -20, 20));
  }

  // Saturation: a small lift for dull photos only.
  const avgChroma = chroma / n / 255;
  const saturation = Math.round(clamp((0.25 - avgChroma) * 80, 0, 15));

  return { brightness, contrast, saturation, warmth, stats: { lo, mid, hi, chroma: +avgChroma.toFixed(3) } };
}
