// Shared by browser (live editor preview via SVG feColorMatrix) and server
// (sharp recomb + linear), so what you see in the editor is what gets saved.

export const LUMA = [0.2126, 0.7152, 0.0722];
const GRAY = [LUMA, LUMA, LUMA];
const SEPIA = [
  [0.393, 0.769, 0.189],
  [0.349, 0.686, 0.168],
  [0.272, 0.534, 0.131],
];
const I = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

export const FILTERS = {
  none: { label: 'Original' },
  vivid: { label: 'Vivid', sat: 1.35, contrast: 1.08 },
  warm: { label: 'Warm', warmth: 0.45, sat: 1.05 },
  cool: { label: 'Cool', warmth: -0.45, sat: 1.02 },
  fade: { label: 'Fade', contrast: 0.85, lift: 20, sat: 0.78 },
  chrome: { label: 'Chrome', contrast: 1.15, sat: 1.18, lift: -4 },
  dramatic: { label: 'Dramatic', contrast: 1.38, sat: 0.82, bright: 0.96 },
  mono: { label: 'Mono', matrix: GRAY },
  noir: { label: 'Noir', matrix: GRAY, contrast: 1.4 },
  sepia: { label: 'Sepia', matrix: SEPIA },
};

export const DEFAULT_EDITS = Object.freeze({
  rotate: 0, flipH: false, flipV: false, crop: null,
  brightness: 0, contrast: 0, saturation: 0, warmth: 0, filter: 'none',
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);

export function normalizeEdits(input) {
  const e = { ...DEFAULT_EDITS };
  if (!input || typeof input !== 'object') return e;
  e.rotate = (((Math.round(num(input.rotate) / 90) * 90) % 360) + 360) % 360;
  e.flipH = !!input.flipH;
  e.flipV = !!input.flipV;
  for (const k of ['brightness', 'contrast', 'saturation', 'warmth']) e[k] = clamp(Math.round(num(input[k])), -100, 100);
  e.filter = Object.prototype.hasOwnProperty.call(FILTERS, input.filter) ? input.filter : 'none';
  if (input.crop && typeof input.crop === 'object') {
    const x = clamp(num(input.crop.x), 0, 0.99);
    const y = clamp(num(input.crop.y), 0, 0.99);
    const w = clamp(num(input.crop.w, 1), 0.01, 1 - x);
    const h = clamp(num(input.crop.h, 1), 0.01, 1 - y);
    if (!(x < 0.001 && y < 0.001 && w > 0.998 && h > 0.998)) e.crop = { x, y, w, h };
  }
  return e;
}

export function isIdentity(e) {
  return !e || (e.rotate === 0 && !e.flipH && !e.flipV && !e.crop && !e.brightness && !e.contrast &&
    !e.saturation && !e.warmth && e.filter === 'none');
}

/** Displayed size after rotation and crop. */
export function outputSize(w, h, e) {
  if (!e) return { w, h };
  let [W, H] = e.rotate % 180 ? [h, w] : [w, h];
  if (e.crop) { W = Math.max(1, Math.round(W * e.crop.w)); H = Math.max(1, Math.round(H * e.crop.h)); }
  return { w: W, h: H };
}

const mul = (A, B) => A.map((row) => [0, 1, 2].map((j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
const satMatrix = (s) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => (1 - s) * LUMA[j] + (i === j ? s : 0)));

/**
 * Colour pipeline: p' = M·p (filter → saturation → warmth → brightness),
 * then p'' = a·p' + b (contrast around mid-grey + lift). Values in 0..255.
 */
export function colorOps(e) {
  const f = FILTERS[e.filter] || FILTERS.none;
  const F = f.matrix || I;
  const S = satMatrix((1 + e.saturation / 100) * (f.sat ?? 1));
  const w = e.warmth / 100 + (f.warmth ?? 0);
  const W = [[1 + 0.12 * w, 0, 0], [0, 1 + 0.02 * w, 0], [0, 0, 1 - 0.12 * w]];
  const k = (1 + e.brightness / 200) * (f.bright ?? 1);
  const M = mul(mul(W, S), F).map((r) => r.map((v) => v * k));
  const a = (1 + e.contrast / 200) * (f.contrast ?? 1);
  const b = 128 * (1 - a) + (f.lift ?? 0);
  const identityM = M.every((r, i) => r.every((v, j) => Math.abs(v - (i === j ? 1 : 0)) < 1e-6));
  const identityL = Math.abs(a - 1) < 1e-6 && Math.abs(b) < 1e-6;
  if (identityM && identityL) return null;
  return { matrix: identityM ? null : M, linear: !identityL, a, b };
}

/** SVG feColorMatrix "values" equivalent of colorOps (0..1 colour space). */
export function svgMatrixValues(ops) {
  if (!ops) return '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0';
  const M = ops.matrix || I;
  const a = ops.linear ? ops.a : 1;
  const b = ops.linear ? ops.b / 255 : 0;
  const rows = [0, 1, 2].map((i) => `${a * M[i][0]} ${a * M[i][1]} ${a * M[i][2]} 0 ${b}`);
  return `${rows.join(' ')} 0 0 0 1 0`;
}
