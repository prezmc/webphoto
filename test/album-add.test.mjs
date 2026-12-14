// Adding photos to an album: the picker's "hide ones already in this album" filter and the
// add endpoint's limits (big selections go in batches; nothing is silently dropped).
//   node test/album-add.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-album-add-'));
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
async function api(method, url, body) {
  const headers = { 'X-WebPhoto': '1' };
  const ck = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  if (ck) headers.cookie = ck;
  let b = body;
  if (body !== undefined && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
  const r = await fetch(BASE + url, { method, headers, body: b });
  for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  return { status: r.status, data: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() };
}

ok((await api('POST', '/api/auth/setup', { username: 'admin', password: `P${crypto.randomBytes(12).toString('base64url')}9x` })).status === 200, 'setup admin');
const ids = [];
for (let i = 0; i < 4; i++) {
  const buf = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 40 * i, g: 90, b: 200 - 40 * i } } }).jpeg().toBuffer();
  const fd = new FormData(); fd.append('name', `p${i}.jpg`); fd.append('file', new Blob([buf]), `p${i}.jpg`);
  ids.push((await api('POST', '/api/photos/upload', fd)).data.photo.id);
}
const album = (await api('POST', '/api/albums', { title: 'Picker', photoIds: [ids[0]] })).data.album;
ok(!!album?.id, 'album created with one photo');

let r = await api('GET', `/api/photos?limit=50&notInAlbum=${album.id}`);
ok(r.status === 200 && r.data.photos.length === 3 && !r.data.photos.some((p) => p.id === ids[0]), 'notInAlbum leaves out photos already in the album');
r = await api('GET', `/api/photos?limit=50&notInAlbum=${album.id}&sort=oldest&q=p2`);
ok(r.status === 200 && r.data.photos.length === 1 && r.data.photos[0].id === ids[2], 'notInAlbum works together with search');
r = await api('GET', '/api/photos?limit=50&notInAlbum=nope');
ok(r.status === 404, 'notInAlbum with an unknown album is refused');

r = await api('POST', `/api/albums/${album.id}/photos`, { ids: [ids[0], ids[1], ids[2]] });
ok(r.status === 200 && r.data.added === 2, 'adding counts only photos new to the album');
r = await api('POST', `/api/albums/${album.id}/photos`, { ids: [ids[1], ids[2]] });
ok(r.status === 200 && r.data.added === 0, 'adding again is harmless (a retry after a failed batch)');

const tooMany = Array.from({ length: 5001 }, (_, i) => (i === 0 ? ids[3] : crypto.randomBytes(8).toString('hex')));
r = await api('POST', `/api/albums/${album.id}/photos`, { ids: tooMany });
ok(r.status === 400, 'more than 5,000 in one request is refused, not cut short');
r = await api('GET', `/api/albums/${album.id}`);
ok(r.data.photos.length === 3, '…and nothing was added');
const before = (await api('GET', '/api/albums')).data.albums.length;
r = await api('POST', '/api/albums', { title: 'Too big', photoIds: tooMany });
ok(r.status === 400 && (await api('GET', '/api/albums')).data.albums.length === before, 'creating an album with too many photos is refused before the album exists');

if (fails) console.log(`\n${fails} failed\n--- server log ---\n${serverLog.slice(-3000)}`);
else console.log('\nAll album-add tests passed');
process.exit(fails ? 1 : 0);
