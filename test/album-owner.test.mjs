// Changing the owner shown on albums: who may, to whom, where the name shows, that album order
// stays put, the option to change who added the photos, and undo.
//   node test/album-owner.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import Database from 'better-sqlite3';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-album-owner-'));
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

/** A client with its own cookies, or an API key. */
function client(key) {
  const jar = new Map();
  return async (method, url, body) => {
    const headers = { 'X-WebPhoto': '1', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
    const ck = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.cookie = ck;
    let b = body;
    if (body !== undefined && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    const r = await fetch(BASE + url, { method, headers, body: b });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return { status: r.status, data: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() };
  };
}
const pw = () => `P${crypto.randomBytes(12).toString('base64url')}9x`;

const admin = client(), anon = client();
const adminPw = pw();
ok((await admin('POST', '/api/auth/setup', { username: 'admin', displayName: 'Ada Admin', password: adminPw })).status === 200, 'setup admin');
const people = {};
for (const [username, displayName] of [['blair', 'Blair Example'], ['casey', 'Casey Example'], ['gone', 'Gone Example']]) {
  const password = pw();
  const { data } = await admin('POST', '/api/admin/users', { username, displayName, password });
  const c = client();
  ok((await c('POST', '/api/auth/login', { username, password })).status === 200, `${username} can sign in`);
  people[username] = { id: data.user.id, api: c };
}
const { blair, casey, gone } = people;
const adminId = (await admin('GET', '/api/auth/me')).data.user.id;
await admin('PATCH', `/api/admin/users/${gone.id}`, { disabled: true });
const db = new Database(path.join(env.DATA_DIR, fs.readdirSync(env.DATA_DIR).find((f) => /\.(db|sqlite3?)$/.test(f))));
db.pragma('busy_timeout = 5000');
const LIB = db.prepare("SELECT id FROM users WHERE username = '~library'").get().id;

let shade = 0;
async function upload(api) {
  shade += 9;
  const buf = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: shade, g: 90, b: 255 - shade } } }).jpeg().toBuffer();
  const fd = new FormData(); fd.append('name', `p${shade}.jpg`); fd.append('file', new Blob([buf]), `p${shade}.jpg`);
  return (await api('POST', '/api/photos/upload', fd)).data.photo.id;
}
const addedBy = (id) => db.prepare('SELECT uploaded_by FROM photos WHERE id = ?').get(id).uploaded_by;
const [p1, p2, p3, trashed, locked, clip] = [await upload(admin), await upload(admin), await upload(casey.api), await upload(admin), await upload(admin), await upload(admin)];
const make = async (api, title, photoIds) => (await api('POST', '/api/albums', { title, photoIds })).data.album;
const a1 = await make(admin, 'Import one', [p1, p2, p3, trashed, locked]);
const a2 = await make(admin, 'Import two', [p1]);
ok(a1.ownerId === adminId && a1.ownerName === 'Ada Admin', 'an album belongs to whoever made it');
// p2 is a Live Photo with a hidden clip; one photo is in the trash, one in the admin's locked folder.
db.prepare('UPDATE photos SET live_video_id = ? WHERE id = ?').run(clip, p2);
db.prepare('UPDATE photos SET live_photo_id = ? WHERE id = ?').run(p2, clip);
db.prepare('UPDATE photos SET deleted_at = ? WHERE id = ?').run(Date.now(), trashed);
db.prepare('UPDATE photos SET locked = 1, owner_id = ? WHERE id = ?').run(adminId, locked);
const setOwner = (api, album, userId, extra) => api('PUT', `/api/albums/${album.id}/owner`, { userId, ...extra });
const undo = (api, token) => api('POST', '/api/albums/owner/undo', { token });
const row = (a) => db.prepare('SELECT * FROM albums WHERE id = ?').get(a.id);

// ---- Who may, and to whom ----
let r = await setOwner(blair.api, a1, blair.id);
ok(r.status === 403 && row(a1).created_by === adminId, 'someone else’s album can’t be taken over');
ok([401, 403].includes((await setOwner(anon, a1, blair.id)).status), 'nor by a signed-out visitor');
for (const [what, id] of [['the shared-library account', LIB], ['a disabled account', gone.id], ['an unknown id', 99999], ['nothing', undefined], ['null', null], ['text', 'blair'], ['a numeric string', String(blair.id)], ['a list', [blair.id]]]) {
  r = await setOwner(admin, a1, id);
  ok(r.status === 400 && row(a1).created_by === adminId, `refuses ${what}`);
}
ok((await admin('PUT', '/api/albums/nope/owner', { userId: blair.id })).status === 404, 'unknown album: 404');
for (const scope of ['full', 'read', 'sites']) {
  const { data } = await admin('POST', '/api/keys', { name: scope, scope, password: adminPw });
  ok(!!data.key && (await setOwner(client(data.key), a1, blair.id)).status === 403, `a ${scope} API key can’t change owners`);
}
ok(row(a1).created_by === adminId, '…and nothing changed');

// ---- The change, and where it shows ----
await admin('PUT', `/api/albums/${a1.id}/sharing`, { visibility: 'public' });
await admin('PUT', `/api/albums/${a2.id}/sharing`, { visibility: 'public', password: pw() });
const before = row(a1);
const order = async () => (await anon('GET', '/api/public/explore')).data.albums.map((a) => a.id).join();
const orderBefore = await order();
r = await setOwner(admin, a1, blair.id);
ok(r.status === 200 && r.data.album.ownerName === 'Blair Example' && r.data.album.ownerId === blair.id && r.data.photosChanged === 0 && r.data.undo, 'an admin can change it');
const undo1 = r.data.undo;
ok(row(a1).owner_id === LIB, 'the album stays in the shared library');
ok(row(a1).updated_at === before.updated_at && (await order()) === orderBefore, 'album order is unchanged');
ok([p1, p2, clip, trashed, locked].every((p) => addedBy(p) === adminId), 'photos keep who added them unless asked');
await setOwner(admin, a2, blair.id);
ok((await admin('GET', `/api/albums/${a1.id}`)).data.album.ownerName === 'Blair Example', 'shown on the album page');
ok((await admin('GET', '/api/albums')).data.albums.every((a) => a.ownerName === 'Blair Example'), 'shown in the Albums list');
const listed = (await anon('GET', '/api/public/explore')).data.albums;
ok(listed.length === 2 && listed.every((a) => a.ownerName === 'Blair Example'), 'shown in Public galleries');
ok(listed.every((a) => !('ownerId' in a)), 'visitors don’t get account ids');
r = await anon('GET', `/api/public/albums/${row(a1).share_token}`);
ok(r.status === 200 && r.data.album.ownerName === 'Blair Example', 'shown on the public gallery page');
r = await anon('GET', `/api/public/albums/${row(a2).share_token}`);
ok(r.status === 401 && r.data.ownerName === 'Blair Example', 'shown on the password page');
ok(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'album_owner'").get().n === 2, 'each change is in the audit log');

// ---- Undo ----
ok((await undo(blair.api, undo1)).status === 410, 'only the person who made a change can undo it');
r = await undo(admin, undo1);
ok(r.status === 200 && r.data.album.ownerId === adminId && row(a1).updated_at === before.updated_at, 'undo puts the owner back');
ok((await undo(admin, undo1)).status === 410, 'undo works once');
ok((await undo(admin, 'nope')).status === 410 && (await undo(admin)).status === 410, 'unknown undo refused');

// The owner (not an admin) can give an album away, then can't change it any more except to undo.
r = await setOwner(blair.api, a2, casey.id);
ok(r.status === 200 && r.data.album.ownerName === 'Casey Example', 'an album’s owner can hand it over');
ok((await setOwner(blair.api, a2, blair.id)).status === 403, '…and then no longer controls it');
ok((await undo(blair.api, r.data.undo)).status === 200 && row(a2).created_by === blair.id, '…but can undo it');
r = await setOwner(blair.api, a2, casey.id);
await setOwner(admin, a2, adminId);
ok((await undo(blair.api, r.data.undo)).status === 409 && row(a2).created_by === adminId, 'undo doesn’t override a later change');

// ---- Photos too ----
const u1 = (await setOwner(admin, a1, blair.id, { photos: true })).data;
ok(u1.photosChanged === 4 && [p1, p2, p3, clip].every((p) => addedBy(p) === blair.id), 'with the photo option, its photos and Live Photo clips change');
ok(addedBy(trashed) === adminId && addedBy(locked) === adminId, 'locked and deleted photos don’t');
const u2 = (await setOwner(admin, a2, blair.id, { photos: true })).data;
ok(u2.photosChanged === 0, 'a photo in two albums changes once');
ok((await admin('GET', `/api/photos/${p1}`)).data.photo.ownerName === 'Blair Example', 'photo details say who');
const stats = (await admin('GET', '/api/admin/users')).data.users;
ok(stats.find((u) => u.id === blair.id).photos === 4, 'photo counts follow');
db.prepare('UPDATE photos SET locked = 1, owner_id = ? WHERE id = ?').run(blair.id, p1);
for (const t of [u2.undo, u1.undo]) await undo(admin, t);
ok(addedBy(p2) === adminId && addedBy(clip) === adminId && addedBy(p3) === casey.id, 'undo gives each photo its own uploader back');
ok(addedBy(p1) === blair.id, '…except one locked since');
db.prepare('UPDATE photos SET locked = 0, owner_id = ? WHERE id = ?').run(LIB, p1);

r = await setOwner(admin, a1, adminId, { photos: true });
ok(r.data.photosChanged === 2 && addedBy(p3) === adminId, 'the photos can be changed on their own, keeping the owner');
await undo(admin, r.data.undo);
await setOwner(admin, a1, blair.id);
r = await setOwner(blair.api, a1, casey.id, { photos: true });
ok(r.data.photosChanged === 1 && addedBy(p1) === casey.id && addedBy(p2) === adminId, 'a non-admin hands over only photos they added');
r = await setOwner(admin, a1, blair.id, { photos: 'false' });
ok(r.status === 200 && r.data.photosChanged === 0, 'the photo option must be exactly true');

// An owner whose account is deleted: only admins can choose a new one.
await setOwner(admin, a1, casey.id);
await admin('DELETE', `/api/admin/users/${casey.id}`);
r = await admin('GET', `/api/albums/${a1.id}`);
ok(r.data.album.ownerId === null && r.data.album.ownerName === 'Shared library', 'a deleted owner shows as the shared library');
ok((await setOwner(blair.api, a1, blair.id)).status === 403 && (await setOwner(admin, a1, blair.id)).status === 200, '…and an admin can choose a new one');

// ---- A whole import ----
const many = [];
for (let i = 0; i < 60; i++) many.push(await make(admin, `Bulk ${i}`, [p2]));
const undos = [];
for (const a of many) undos.push((await setOwner(admin, a, blair.id, { photos: true })).data.undo);
ok(many.every((a) => row(a).created_by === blair.id) && addedBy(p2) === blair.id, '60 albums change');
for (const t of undos.reverse()) await undo(admin, t);
ok(many.every((a) => row(a).created_by === adminId) && addedBy(p2) === adminId, '…and all change back');
db.close();

if (fails) console.log(`\n${fails} failed\n--- server log ---\n${serverLog.slice(-3000)}`);
else console.log('\nAll album-owner tests passed');
process.exit(fails ? 1 : 0);
