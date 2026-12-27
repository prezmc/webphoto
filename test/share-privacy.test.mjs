// Shared albums that hide the location never give it to visitors: single downloads, zips,
// video playback, converted videos and Live Photo clips. Admins still get the originals.
//   node test/share-privacy.test.mjs   (the video checks need ffmpeg)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import exifr from 'exifr';
import yauzl from 'yauzl';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-share-privacy-'));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const env = { ...process.env, STORAGE_ROOT: path.join(tmp, 'photos'), CACHE_DIR: path.join(tmp, 'cache'), DATA_DIR: path.join(tmp, 'db'),
  PORT: String(port), HOST: '127.0.0.1', FACES: 'false', PREWARM_PREVIEWS: 'false', ML_URL: '', TRUST_PROXY: '', COOKIE_SECURE: '' };
fs.mkdirSync(env.STORAGE_ROOT, { recursive: true });
const server = spawn(process.execPath, ['server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }
process.on('exit', () => { server.kill(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {} });
let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) { fails++; process.exitCode = 1; } };

const pw = () => `P${crypto.randomBytes(12).toString('base64url')}9x`;

const adminJar = new Map();
const setup = await fetch(`${BASE}/api/auth/setup`, { method: 'POST', headers: { 'X-WebPhoto': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: pw() }) });
for (const sc of setup.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); adminJar.set(kv.slice(0, i), kv.slice(i + 1)); }
const cookie = [...adminJar].map(([k, v]) => `${k}=${v}`).join('; ');
const api = async (method, url, body) => {
  const form = body instanceof FormData;
  const res = await fetch(BASE + url, { method, headers: { 'X-WebPhoto': '1', cookie, ...(form ? {} : { 'Content-Type': 'application/json' }) }, body: form ? body : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
};
ok(setup.status === 200, 'setup admin');
const upload = async (buf, name) => { const f = new FormData(); f.append('file', new Blob([buf]), name); return (await api('POST', '/api/photos/upload', f)).data.photo.id; };
const get = async (url, asAdmin = false, headers = {}) => { const r = await fetch(BASE + url, { headers: { ...(asAdmin ? { cookie } : {}), ...headers } }); return { status: r.status, type: r.headers.get('content-type') || '', buf: Buffer.from(await r.arrayBuffer()) }; };
const gps = async (buf) => { try { return !!(await exifr.gps(buf))?.latitude; } catch { return false; } };
const unzip = (buf) => new Promise((done, no) => yauzl.fromBuffer(buf, { lazyEntries: true }, (e, z) => {
  if (e) return no(e);
  const out = {}; z.on('end', () => done(out)); z.on('error', no);
  z.on('entry', (en) => z.openReadStream(en, async (er, st) => { if (er) return no(er); const c = []; for await (const x of st) c.push(x); out[en.fileName] = Buffer.concat(c); z.readEntry(); }));
  z.readEntry();
}));

// A photo with GPS whose left half (red) is cropped away, and one without edits.
const GPS = { IFD0: { Make: 'TestCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 20/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '45/1 40/1 0/1' } };
const red = await sharp({ create: { width: 200, height: 300, channels: 3, background: '#ff0000' } }).png().toBuffer();
const base = (bg) => sharp({ create: { width: 400, height: 300, channels: 3, background: bg } });
const cropJpg = await base('#0000ff').composite([{ input: red, left: 0, top: 0 }]).withExif(GPS).jpeg().toBuffer();
const plainJpg = await base('#00aa00').withExif(GPS).jpeg().toBuffer();
ok(await gps(cropJpg) && await gps(plainJpg), 'test photos carry GPS');
const crop = await upload(cropJpg, 'crop.jpg'), plain = await upload(plainJpg, 'plain.jpg');
ok((await api('PUT', `/api/photos/${crop}/edits`, { edits: { crop: { x: 0.5, y: 0, w: 0.5, h: 1 } } })).status === 200, 'crop saved');

const LOC = '+12.3456';
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let vid = null, avi = null, vidBuf = null, aviBuf = null;
if (hasFfmpeg) {
  const make = (name, args) => {
    const f = path.join(tmp, name);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=160x120:d=1', '-f', 'lavfi', '-i', 'sine=d=1', ...args, f]);
    if (r.status !== 0) throw new Error(String(r.stderr));
    return fs.readFileSync(f);
  };
  vidBuf = make('v.mov', ['-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', '-metadata', `location=${LOC}+045.6789/`, '-metadata', `com.apple.quicktime.location.ISO6709=${LOC}+045.6789/`, '-movflags', 'use_metadata_tags']);
  aviBuf = make('v.avi', ['-c:v', 'mpeg4', '-c:a', 'mp3', '-metadata', `comment=${LOC}`]);
  ok(vidBuf.includes(LOC) && aviBuf.includes(LOC), 'test videos carry a location');
  vid = await upload(vidBuf, 'clip.mov'); avi = await upload(aviBuf, 'old.avi');
} else console.log('SKIP  video checks: ffmpeg is not installed');
const ids = [crop, plain, vid, avi].filter(Boolean);

const album = (await api('POST', '/api/albums', { title: 'Trip', photoIds: ids })).data.album;
const share = async (shareMeta) => (await api('PUT', `/api/albums/${album.id}/sharing`, { visibility: 'link', allowDownload: true, shareMeta })).data.album.shareToken;
const token = await share({ location: false, filename: true });
const pub = `/api/public/albums/${token}`;

// ---- visitors, location hidden ----
let r = await get(`${pub}/photos/${plain}/original`);
ok(r.status === 200 && !await gps(r.buf) && !r.buf.includes('TestCam'), 'single photo: no location');
let z = await unzip((await get(`${pub}/zip`)).buf);
ok(Object.keys(z).length === ids.length, `zip has every file (${Object.keys(z).join(', ')})`);
ok(!await gps(z['plain.jpg']) && !await gps(z['crop.jpg']) && !Object.values(z).some((b) => b.includes('TestCam')), 'zip: no location in photos');
const m = await sharp(z['crop.jpg']).metadata(), st = await sharp(z['crop.jpg']).stats();
ok(m.width === 200 && st.channels[0].mean < 20, 'zip: the crop is applied, what was cut off is gone');
if (vid) {
  ok(!z['clip.mov'].includes(LOC) && !z['old.avi'].includes(LOC), 'zip: no location in videos');
  r = await get(`${pub}/photos/${vid}/original`);
  ok(r.status === 200 && r.buf.length > 1000 && !r.buf.includes(LOC), 'video download: no location');
  fs.writeFileSync(path.join(tmp, 'out.mov'), r.buf);
  const pr = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path.join(tmp, 'out.mov')]).stdout);
  ok(pr.streams.map((s) => s.codec_name).join() === 'h264,aac' && pr.streams[0].width === 160, 'video download still has its picture and sound');
  r = await get(`${pub}/photos/${vid}/video`);
  ok(r.status === 200 && r.type.startsWith('video/mp4') && !r.buf.includes(LOC), 'video playback: no location');
  r = await get(`${pub}/photos/${vid}/video`, false, { Range: 'bytes=0-99' });
  ok(r.status === 206 && r.buf.length === 100, 'video playback: seeking works');
  for (let i = 0; i < 60; i++) { r = await get(`${pub}/photos/${avi}/video?compat=1`); if (r.status !== 202) break; await new Promise((x) => setTimeout(x, 250)); }
  ok(r.status === 200 && !r.buf.includes(LOC), 'converted video: no location');
}

// ---- admins keep the originals ----
r = await get(`${pub}/photos/${plain}/original`, true);
ok(r.buf.equals(plainJpg), 'admin, shared page: the untouched photo');
z = await unzip((await get(`${pub}/zip`, true)).buf);
ok(z['plain.jpg'].equals(plainJpg) && z['crop.jpg'].equals(cropJpg) && (!vid || z['clip.mov'].equals(vidBuf)), 'admin, shared page: zip of the untouched files');
r = await get(`/api/photos/${plain}/original`, true);
ok(r.buf.equals(plainJpg), 'admin, library: the untouched photo');
const lib = await fetch(`${BASE}/api/albums/${album.id}/zip`, { method: 'POST', headers: { 'X-WebPhoto': '1', cookie } });
z = await unzip(Buffer.from(await lib.arrayBuffer()));
ok(z['plain.jpg'].equals(plainJpg), 'admin, library: album zip has the untouched files');

// ---- a file that can't be cleaned is left out, never sent as it is ----
if (vid) {
  const bad = await upload(Buffer.concat([vidBuf, Buffer.from('x')]), 'bad.mov');
  await api('POST', `/api/albums/${album.id}/photos`, { ids: [bad] });
  const find = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(d, e.name)) : [path.join(d, e.name)]));
  const onDisk = find(env.STORAGE_ROOT).find((f) => /bad[^/]*\.mov$/.test(f));
  fs.writeFileSync(onDisk, `not a video ${LOC}`);
  r = await get(`${pub}/photos/${bad}/original`);
  ok(r.status === 503 && !r.buf.includes(LOC), 'unreadable video: refused');
  z = await unzip((await get(`${pub}/zip`)).buf);
  ok(!z['bad.mov'] && z['Not included.txt']?.includes('bad.mov') && !!z['plain.jpg'], 'unreadable video: the zip says it was left out');
}

// ---- location shown: visitors get it ----
await share({ location: true });
r = await get(`${pub}/photos/${plain}/original`);
ok(r.buf.equals(plainJpg), 'location shown: the original photo');
if (vid) ok((await get(`${pub}/photos/${vid}/original`)).buf.includes(LOC), 'location shown: the original video');
z = await unzip((await get(`${pub}/zip`)).buf);
ok(await gps(z['plain.jpg']) && (await sharp(z['crop.jpg']).metadata()).width === 200, 'location shown: zip keeps it, edits still applied');

console.log(fails ? `\n${fails} FAILED` : '\nAll passed');
if (fails) console.log(serverLog.slice(-1500));
process.exit(fails ? 1 : 0);
