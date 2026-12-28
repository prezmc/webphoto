// Downloads: whole files arrive intact, and a download the visitor cancels closes its file
// on the server, for single photos and zips.
//   node test/downloads.test.mjs   (counting open files needs lsof or /proc)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import yauzl from 'yauzl';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-downloads-')));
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

const jar = new Map();
const setup = await fetch(`${BASE}/api/auth/setup`, { method: 'POST', headers: { 'X-WebPhoto': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: `P${crypto.randomBytes(12).toString('base64url')}9x` }) });
for (const sc of setup.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
const api = async (method, url, body) => {
  const form = body instanceof FormData;
  const res = await fetch(BASE + url, { method, headers: { 'X-WebPhoto': '1', cookie, ...(form ? {} : { 'Content-Type': 'application/json' }) }, body: form ? body : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
};
ok(setup.status === 200, 'setup admin');

// A photo far bigger than the network buffers (noise doesn't compress), so a visitor who
// stops reading leaves the server in the middle of the file.
const makeNoise = () => sharp(crypto.randomBytes(2600 * 2600 * 3), { raw: { width: 2600, height: 2600, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
const noise = await makeNoise(), noise2 = await makeNoise();
const upload = async (buf, name) => { const f = new FormData(); f.append('file', new Blob([buf]), name); return (await api('POST', '/api/photos/upload', f)).data.photo; };
const photo = await upload(noise, 'big.png');
ok(photo?.id && noise.length > 15e6, `uploaded a ${(noise.length / 1e6).toFixed(0)} MB photo`);
const second = await upload(noise2, 'second.png');
const album = (await api('POST', '/api/albums', { title: 'Downloads', photoIds: [photo.id, second.id] })).data.album;
const token = (await api('PUT', `/api/albums/${album.id}/sharing`, { visibility: 'link', allowDownload: true, shareMeta: { location: true, filename: true } })).data.album.shareToken;
const single = `/api/public/albums/${token}/photos/${photo.id}/original`, zip = `/api/public/albums/${token}/zip`;

/** How many files the server has open under the photo folder. */
const openPhotos = () => {
  const fd = `/proc/${server.pid}/fd`;
  if (fs.existsSync(fd)) return fs.readdirSync(fd).filter((n) => { try { return fs.readlinkSync(path.join(fd, n)).startsWith(env.STORAGE_ROOT); } catch { return false; } }).length;
  const r = spawnSync('lsof', ['-nP', '-p', String(server.pid)], { encoding: 'utf8' });
  if (r.error) return null;
  return r.stdout.split('\n').filter((l) => l.includes(env.STORAGE_ROOT)).length;
};
const until = async (test, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (test()) return true; await new Promise((r) => setTimeout(r, 100)); } return test(); };
/** Start a download, wait for its first bytes, stop reading; returns a function that hangs up. */
const start = (url, headers = {}) => new Promise((done, no) => {
  const rq = http.get(BASE + url, { agent: false, headers }, (res) => { res.once('data', () => { res.pause(); done(() => rq.destroy()); }); });
  rq.on('error', (e) => { if (!rq.destroyed) no(e); });
});
const get = async (url, headers = {}) => { const r = await fetch(BASE + url, { headers }); return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) }; };
const unzip = (buf) => new Promise((done, no) => yauzl.fromBuffer(buf, { lazyEntries: true }, (e, z) => {
  if (e) return no(e);
  const out = {}; z.on('end', () => done(out)); z.on('error', no);
  z.on('entry', (en) => z.openReadStream(en, async (er, st) => { if (er) return no(er); const c = []; for await (const x of st) c.push(x); out[en.fileName] = Buffer.concat(c); z.readEntry(); }));
  z.readEntry();
}));
const wholeZip = async (url, headers) => { const z = await unzip((await get(url, headers)).buf); return Object.keys(z).length === 2 && z['big.png'].equals(noise) && z['second.png'].equals(noise2); };

// ---- finished downloads ----
for (const [who, headers] of [['visitor', {}], ['admin', { cookie }]]) {
  const r = await get(single, headers);
  ok(r.status === 200 && r.buf.equals(noise) && r.headers.get('content-length') === String(noise.length), `${who}: the whole photo arrives`);
  ok(await wholeZip(zip, headers), `${who}: the whole zip arrives`);
}
const head = await fetch(BASE + single, { method: 'HEAD' });
ok(head.status === 200 && head.headers.get('content-length') === String(noise.length), 'asking only for the size works');

// ---- cancelled downloads ----
if (openPhotos() === null) console.log('SKIP  cancelled downloads: no lsof or /proc to count open files');
else {
  ok(await until(() => openPhotos() === 0), 'finished downloads leave no file open');
  for (const [name, url, headers] of [['photo', single, {}], ['visitor zip', zip, {}], ['admin zip', zip, { cookie }]]) {
    const stops = await Promise.all(Array.from({ length: 8 }, () => start(url, headers)));
    const during = openPhotos();
    for (const stop of stops) stop();
    ok(await until(() => openPhotos() === 0), `cancelled ${name} downloads close their files (${during} open before, ${openPhotos()} after)`);
  }
  // One visitor hanging up doesn't touch another's download.
  const stop = await start(single), other = get(single), otherZip = wholeZip(zip);
  stop();
  ok((await other).buf.equals(noise) && await otherZip, 'other downloads carry on when one is cancelled');
}

// ---- a file that can't be read ----
const find = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(d, e.name)) : [path.join(d, e.name)]));
const onDisk = find(env.STORAGE_ROOT).find((f) => /big[^/]*\.png$/.test(f));
if (process.getuid?.() !== 0) {
  fs.chmodSync(onDisk, 0);
  const r = await get(single);
  ok(r.status === 500 && JSON.parse(r.buf).error, 'an unreadable file gives an error message, not a dropped connection');
  fs.chmodSync(onDisk, 0o644);
}
fs.rmSync(onDisk);
ok((await get(single)).status === 503, 'a missing file says it is not reachable');
ok((await fetch(`${BASE}/healthz`)).ok && !/unhandled|uncaught/i.test(serverLog), 'the server is still up');

console.log(fails ? `\n${fails} failed\n${serverLog.slice(-2000)}` : '\nAll passed');
process.exit();
