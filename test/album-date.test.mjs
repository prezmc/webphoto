// Album dates: an album can carry its own date (e.g. old or scanned photos), which stands in for
// its photos' dates in sorting and display, falls back to them when cleared, and follows share settings.
//   node test/album-date.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-album-date-'));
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
// A photo with no EXIF date: like a scan, it's dated when it arrived (today), not when it was taken.
const buf = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 120, g: 90, b: 60 } } }).jpeg().toBuffer();
const fd = new FormData(); fd.append('name', 'scan.jpg'); fd.append('file', new Blob([buf]), 'scan.jpg');
const photo = (await api('POST', '/api/photos/upload', fd)).data.photo;
ok(!!photo?.id, 'uploaded a photo');

let r = await api('POST', '/api/albums', { title: 'Scans', photoIds: [photo.id], date: '1998-03-12' });
const scans = r.data.album;
const at1998 = Date.parse('1998-03-12T00:00:00Z');
ok(r.status === 201 && scans.date === '1998-03-12', 'an album can be created with a date');
ok(scans.firstAt === at1998 && scans.lastAt === at1998, 'its dates are the album date, not the photos’');
ok(scans.photosFirstAt != null && scans.photosFirstAt > at1998, 'the photos’ own dates are still there');
r = await api('POST', '/api/albums', { title: 'No date' });
ok(r.status === 201 && r.data.album.date === null && r.data.album.firstAt == null, 'the date is optional');
const empty = r.data.album;

for (const bad of ['1998-02-30', '12/03/1998', '1998-3-1', 'soon', 19980312]) {
  r = await api('POST', '/api/albums', { title: 'Bad', date: bad });
  ok(r.status === 400, `create refuses date ${JSON.stringify(bad)}`);
  r = await api('PATCH', `/api/albums/${empty.id}`, { date: bad });
  ok(r.status === 400, `change refuses date ${JSON.stringify(bad)}`);
}
ok(!(await api('GET', '/api/albums')).data.albums.some((a) => a.title === 'Bad'), 'no album was made with a bad date');

r = await api('PATCH', `/api/albums/${empty.id}`, { date: '2016-01-31' });
ok(r.status === 200 && r.data.album.date === '2016-01-31' && r.data.album.lastAt === Date.parse('2016-01-31T00:00:00Z'), 'the date can be set later');
r = await api('GET', `/api/albums/${empty.id}`);
ok(r.data.album.date === '2016-01-31', '…and is stored');
r = await api('PATCH', `/api/albums/${empty.id}`, { title: 'Renamed' });
ok(r.data.album.date === '2016-01-31', 'changing something else keeps the date');
r = await api('PATCH', `/api/albums/${scans.id}`, { date: null });
ok(r.status === 200 && r.data.album.date === null && r.data.album.firstAt === r.data.album.photosFirstAt && r.data.album.firstAt > at1998, 'clearing it goes back to the photos’ dates');
r = await api('PATCH', `/api/albums/${scans.id}`, { date: '' });
ok(r.status === 200 && r.data.album.date === null, 'an empty date clears it too');
await api('PATCH', `/api/albums/${scans.id}`, { date: '1998-03-12' });

// Shared albums: the date shows only when the share shows dates.
r = await api('PUT', `/api/albums/${scans.id}/sharing`, { visibility: 'link' });
const token = r.data.album.shareToken;
r = await api('GET', `/api/public/albums/${token}`);
ok(r.status === 200 && r.data.album.date === '1998-03-12' && r.data.album.lastAt === at1998, 'a shared album shows its date');
await api('PUT', `/api/albums/${scans.id}/sharing`, { shareMeta: { date: false } });
r = await api('GET', `/api/public/albums/${token}`);
const pa = r.data.album;
ok(r.status === 200 && pa.date == null && pa.firstAt == null && pa.lastAt == null && pa.photosFirstAt == null && pa.photosLastAt == null, '…and hides it when dates are hidden');

if (fails) console.log(`\n${fails} failed\n--- server log ---\n${serverLog.slice(-3000)}`);
else console.log('\nAll album-date tests passed');
process.exit(fails ? 1 : 0);
