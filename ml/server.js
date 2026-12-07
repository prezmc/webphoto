// WebPhoto ML service — runs a CLIP model locally (ONNX Runtime on CPU) and
// turns images and text into comparable embedding vectors.
//
//   GET  /health                 → { ready, model, dims, error }
//   POST /embed/image  (image/*) → { embedding: number[] }
//   POST /embed/text   {texts}   → { embeddings: number[][] }
//   POST /faces        (image/*) → { faces: [{ box, score, landmarks, embedding }] }
//
// No image or text ever leaves this container; the model is downloaded once
// from Hugging Face into MODEL_CACHE (or baked into the image at build time).
import http from 'node:http';
import crypto from 'node:crypto';
import {
  env, AutoProcessor, AutoTokenizer, CLIPVisionModelWithProjection, CLIPTextModelWithProjection, RawImage,
} from '@huggingface/transformers';
import { faceState, loadFaces, detectFaces } from './faces.js';

const MODEL = process.env.ML_MODEL || 'Xenova/clip-vit-base-patch16';
const DTYPE = process.env.ML_DTYPE || 'fp32';
const PORT = +process.env.PORT || 3003;
const KEY = process.env.ML_API_KEY || '';
if (!KEY) console.warn('[ml] ML_API_KEY is not set: anyone who can reach this port can use the service. Keep it off public networks or set a key.');
const CONCURRENCY = Math.max(1, +process.env.ML_CONCURRENCY || 1);
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

env.cacheDir = process.env.MODEL_CACHE || new URL('./models/', import.meta.url).pathname;
env.allowRemoteModels = process.env.ML_OFFLINE !== 'true';

const state = { ready: false, loading: false, error: null, model: MODEL, dtype: DTYPE, dims: null, served: 0, startedAt: Date.now() };
const m = {};

async function load() {
  state.loading = true;
  const t = Date.now();
  try {
    console.log(`[ml] loading ${MODEL} (${DTYPE}) from ${env.cacheDir}${env.allowRemoteModels ? ' — will download if missing' : ''}`);
    [m.processor, m.tokenizer, m.vision, m.text] = await Promise.all([
      AutoProcessor.from_pretrained(MODEL),
      AutoTokenizer.from_pretrained(MODEL),
      CLIPVisionModelWithProjection.from_pretrained(MODEL, { dtype: DTYPE }),
      CLIPTextModelWithProjection.from_pretrained(MODEL, { dtype: DTYPE }),
    ]);
    const [probe] = await textEmbeddings(['a photo']);
    state.dims = probe.length;
    state.ready = true;
    state.error = null;
    console.log(`[ml] ready in ${((Date.now() - t) / 1000).toFixed(1)}s — ${state.dims}-dim embeddings`);
  } catch (e) {
    state.error = e.message;
    console.error('[ml] model load failed:', e.message, '— retrying in 60s');
    setTimeout(load, 60000).unref();
  } finally {
    state.loading = false;
  }
}

function normalize(data) {
  let n = 0;
  for (const v of data) n += v * v;
  n = Math.sqrt(n) || 1;
  return Array.from(data, (v) => +(v / n).toFixed(6));
}

async function textEmbeddings(texts) {
  const inputs = m.tokenizer(texts, { padding: true, truncation: true });
  const { text_embeds: out } = await m.text(inputs);
  const [rows, dims] = out.dims;
  return Array.from({ length: rows }, (_, i) => normalize(out.data.subarray(i * dims, (i + 1) * dims)));
}

async function imageEmbedding(buf) {
  const image = await RawImage.fromBlob(new Blob([buf]));
  const inputs = await m.processor(image);
  const { image_embeds: out } = await m.vision(inputs);
  return normalize(out.data);
}

// Simple FIFO limiter so a big indexing run can't starve search queries of CPU forever.
let active = 0;
const queue = [];
function limit(fn, priority = false) {
  return new Promise((resolve, reject) => {
    const job = { fn, resolve, reject };
    priority ? queue.unshift(job) : queue.push(job);
    pump();
  });
}
function pump() {
  while (active < CONCURRENCY && queue.length) {
    const { fn, resolve, reject } = queue.shift();
    active++;
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; pump(); });
  }
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const keyMatches = (auth) => {
  const a = Buffer.from(String(auth || '')), b = Buffer.from(`Bearer ${KEY}`);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return send(res, 200, { ...state, queued: queue.length, active, faces: faceState });
    }
    if (KEY && !keyMatches(req.headers.authorization)) return send(res, 401, { error: 'Unauthorized' });
    if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });
    if (req.url === '/faces') {
      if (!faceState.ready) return send(res, 503, { error: faceState.error || 'Face models are still loading' });
      const buf = await readBody(req, MAX_IMAGE_BYTES);
      if (!buf.length) return send(res, 400, { error: 'Empty body' });
      const out = await limit(() => detectFaces(buf));
      state.served++;
      return send(res, 200, out);
    }
    if (!state.ready) return send(res, 503, { error: state.error ? `Model failed to load: ${state.error}` : 'Model is still loading' });

    if (req.url === '/embed/image') {
      const buf = await readBody(req, MAX_IMAGE_BYTES);
      if (!buf.length) return send(res, 400, { error: 'Empty body' });
      const embedding = await limit(() => imageEmbedding(buf));
      state.served++;
      return send(res, 200, { embedding, model: MODEL });
    }
    if (req.url === '/embed/text') {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
      const texts = (Array.isArray(body.texts) ? body.texts : [body.text]).filter((t) => typeof t === 'string' && t.trim()).slice(0, 16);
      if (!texts.length) return send(res, 400, { error: 'No text' });
      const embeddings = await limit(() => textEmbeddings(texts.map((t) => t.slice(0, 300))), true);
      state.served++;
      return send(res, 200, { embeddings, model: MODEL });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : `Inference failed: ${e.message}` });
  }
});

if (process.argv.includes('--download-only')) {
  // Used at image build time to bake the model in (offline deployments).
  await load();
  await loadFaces(env.cacheDir);
  process.exit(state.ready && (faceState.ready || !faceState.enabled) ? 0 : 1);
} else {
  server.listen(PORT, '0.0.0.0', () => console.log(`[ml] WebPhoto ML service on :${PORT} (build ${(process.env.WEBPHOTO_COMMIT || 'dev').slice(0, 7)}${process.env.WEBPHOTO_BUILD_DATE ? `, ${process.env.WEBPHOTO_BUILD_DATE}` : ''})`));
  load();
  loadFaces(env.cacheDir);
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
}
