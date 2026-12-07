// Face detection (SCRFD) + recognition (ArcFace) with ONNX Runtime on CPU.
// Models: InsightFace "buffalo" packs (ONNX exports hosted on Hugging Face),
// downloaded once into MODEL_CACHE/faces/<pack>/.
//
// detect(imageBuffer) → [{ box: {x,y,w,h} (0..1), score, landmarks, embedding: number[512] }]
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';

const PACK = process.env.FACE_MODEL || 'buffalo_l';
const REPO = process.env.FACE_MODEL_REPO || `immich-app/${PACK}`;
const DET_SIZE = 640;
const DET_THRESH = +process.env.FACE_MIN_SCORE || 0.6;
const NMS_THRESH = 0.4;
const MIN_FACE_PX = 36;

export const faceState = { enabled: process.env.FACES !== 'false', ready: false, loading: false, error: null, model: PACK };
let det, rec;

async function download(url, dest) {
  if (fs.existsSync(dest)) return;
  if (process.env.ML_OFFLINE === 'true') throw new Error(`${dest} missing and ML_OFFLINE=true`);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  console.log(`[faces] downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}) for ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  await fsp.rename(tmp, dest);
}

export async function loadFaces(cacheDir) {
  if (!faceState.enabled) { faceState.error = 'Disabled (FACES=false)'; return; }
  faceState.loading = true;
  try {
    const dir = path.join(cacheDir, 'faces', PACK);
    const base = `https://huggingface.co/${REPO}/resolve/main`;
    await download(`${base}/detection/model.onnx`, path.join(dir, 'detection.onnx'));
    await download(`${base}/recognition/model.onnx`, path.join(dir, 'recognition.onnx'));
    const opts = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
    det = await ort.InferenceSession.create(path.join(dir, 'detection.onnx'), opts);
    rec = await ort.InferenceSession.create(path.join(dir, 'recognition.onnx'), opts);
    faceState.ready = true;
    faceState.error = null;
    console.log(`[faces] ready — ${PACK} (detector outputs: ${det.outputNames.length})`);
  } catch (e) {
    faceState.error = e.message;
    console.error('[faces] load failed:', e.message, '— retrying in 5 min');
    setTimeout(() => loadFaces(cacheDir), 300000).unref();
  } finally {
    faceState.loading = false;
  }
}

// ---- detection --------------------------------------------------------------
function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter);
}

async function runDetector(rgb, W, H) {
  // Letterbox into DET_SIZE×DET_SIZE (top-left aligned), normalise (x − 127.5) / 128.
  const scale = Math.min(DET_SIZE / W, DET_SIZE / H);
  const w = Math.round(W * scale), h = Math.round(H * scale);
  const resized = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).resize(w, h, { fit: 'fill' }).raw().toBuffer();
  const input = new Float32Array(3 * DET_SIZE * DET_SIZE);
  const plane = DET_SIZE * DET_SIZE;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 3, d = y * DET_SIZE + x;
      input[d] = (resized[s] - 127.5) / 128;
      input[plane + d] = (resized[s + 1] - 127.5) / 128;
      input[2 * plane + d] = (resized[s + 2] - 127.5) / 128;
    }
  }
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, DET_SIZE, DET_SIZE]) });
  const outs = det.outputNames.map((n) => out[n].data);
  const strides = [8, 16, 32];
  const fmc = strides.length;
  const found = [];
  strides.forEach((stride, si) => {
    const scores = outs[si], boxes = outs[si + fmc], kps = outs[si + fmc * 2];
    const fw = Math.ceil(DET_SIZE / stride), fh = Math.ceil(DET_SIZE / stride);
    const anchors = scores.length / (fw * fh); // 2 for SCRFD
    for (let i = 0; i < scores.length; i++) {
      const score = scores[i];
      if (score < DET_THRESH) continue;
      const cell = Math.floor(i / anchors);
      const cx = (cell % fw) * stride, cy = Math.floor(cell / fw) * stride;
      const b = boxes.subarray(i * 4, i * 4 + 4);
      const box = [(cx - b[0] * stride) / scale, (cy - b[1] * stride) / scale, (cx + b[2] * stride) / scale, (cy + b[3] * stride) / scale];
      const k = kps.subarray(i * 10, i * 10 + 10);
      const lm = Array.from({ length: 5 }, (_, j) => [(cx + k[j * 2] * stride) / scale, (cy + k[j * 2 + 1] * stride) / scale]);
      found.push({ box, score, lm });
    }
  });
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of found) if (keep.every((k) => iou(k.box, f.box) < NMS_THRESH)) keep.push(f);
  return keep;
}

// ---- alignment + recognition ---------------------------------------------------
const ARCFACE_DST = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

/** Least-squares similarity transform (rotation+scale+translation) src → dst. */
function similarity(src, dst) {
  const n = src.length;
  const ms = [0, 0], md = [0, 0];
  for (let i = 0; i < n; i++) { ms[0] += src[i][0] / n; ms[1] += src[i][1] / n; md[0] += dst[i][0] / n; md[1] += dst[i][1] / n; }
  let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const xs = src[i][0] - ms[0], ys = src[i][1] - ms[1], xd = dst[i][0] - md[0], yd = dst[i][1] - md[1];
    num1 += xs * xd + ys * yd; num2 += xs * yd - ys * xd; den += xs * xs + ys * ys;
  }
  const a = num1 / den, b = num2 / den;
  return { a, b, tx: md[0] - (a * ms[0] - b * ms[1]), ty: md[1] - (b * ms[0] + a * ms[1]) };
}

/** Warp the face to 112×112 ArcFace layout (bilinear) as a normalised NCHW tensor. */
function alignedTensor(rgb, W, H, lm) {
  const { a, b, tx, ty } = similarity(lm, ARCFACE_DST);
  const det2 = a * a + b * b;
  const S = 112, plane = S * S;
  const out = new Float32Array(3 * plane);
  for (let v = 0; v < S; v++) {
    for (let u = 0; u < S; u++) {
      // inverse map: src = M⁻¹ (dst − t)
      const dx = u - tx, dy = v - ty;
      const x = (a * dx + b * dy) / det2, y = (-b * dx + a * dy) / det2;
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      for (let c = 0; c < 3; c++) {
        const px = (xx, yy) => (xx < 0 || yy < 0 || xx >= W || yy >= H ? 0 : rgb[(yy * W + xx) * 3 + c]);
        const val = px(x0, y0) * (1 - fx) * (1 - fy) + px(x0 + 1, y0) * fx * (1 - fy) + px(x0, y0 + 1) * (1 - fx) * fy + px(x0 + 1, y0 + 1) * fx * fy;
        out[c * plane + v * S + u] = (val - 127.5) / 127.5;
      }
    }
  }
  return out;
}

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Array.from(v, (x) => +(x / n).toFixed(6));
}

export async function detectFaces(buf) {
  const { data: rgb, info } = await sharp(buf, { failOn: 'none' }).rotate().removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const faces = (await runDetector(rgb, W, H))
    .filter((f) => Math.min(f.box[2] - f.box[0], f.box[3] - f.box[1]) >= MIN_FACE_PX)
    .slice(0, 40);
  const results = [];
  for (const f of faces) {
    const t = new ort.Tensor('float32', alignedTensor(rgb, W, H, f.lm), [1, 3, 112, 112]);
    const out = await rec.run({ [rec.inputNames[0]]: t });
    const [x1, y1, x2, y2] = f.box.map((v, i) => Math.min(i % 2 ? H : W, Math.max(0, v)));
    results.push({
      box: { x: x1 / W, y: y1 / H, w: (x2 - x1) / W, h: (y2 - y1) / H },
      score: +f.score.toFixed(4),
      landmarks: f.lm.map(([x, y]) => [+(x / W).toFixed(4), +(y / H).toFixed(4)]),
      embedding: normalize(out[rec.outputNames[0]].data),
    });
  }
  return { faces: results, width: W, height: H, model: PACK };
}
