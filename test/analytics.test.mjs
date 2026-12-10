// Visitor analytics: what is recorded (and what isn't), privacy, the admin report, retention
// roll-up and the admin-only counts. Starts its own server on a spare port with throwaway data.
//   npm test
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import sharp from 'sharp';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-analytics-'));
const port = await new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
// Clients' addresses come from X-Forwarded-For (the test is the "proxy").
const env = { ...process.env, STORAGE_ROOT: path.join(tmp, 'photos'), CACHE_DIR: path.join(tmp, 'cache'), DATA_DIR: path.join(tmp, 'db'),
  PORT: String(port), HOST: '127.0.0.1', FACES: 'false', PREWARM_PREVIEWS: 'false', ML_URL: '', TRUST_PROXY: 'loopback', COOKIE_SECURE: '' };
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

function client() {
  const jar = new Map();
  return async (method, url, body, headers = {}) => {
    const h = { 'X-WebPhoto': '1', ...headers };
    const ck = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) h.cookie = ck;
    let b = body;
    if (body !== undefined && !(body instanceof FormData)) { h['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    const r = await fetch(BASE + url, { method, headers: h, body: b, redirect: 'manual' });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.arrayBuffer(), headers: r.headers };
  };
}
const PW = 'P' + crypto.randomBytes(12).toString('base64url') + '9x';
const admin = client();
ok((await admin('POST', '/api/auth/setup', { username: 'admin', password: PW })).status === 200, 'setup admin');
const member = client();
await admin('POST', '/api/admin/users', { username: 'family', password: PW, role: 'user' });
ok((await member('POST', '/api/auth/login', { username: 'family', password: PW })).status === 200, 'family member signs in');

async function upload(name, r) {
  const buf = await sharp({ create: { width: 320, height: 200, channels: 3, background: { r, g: 140, b: 200 } } }).jpeg().toBuffer();
  const fd = new FormData(); fd.append('name', name); fd.append('file', new Blob([buf]), name);
  return (await admin('POST', '/api/photos/upload', fd)).data.photo.id;
}
const p1 = await upload('one.jpg', 20), p2 = await upload('two.jpg', 120), p3 = await upload('three.jpg', 220);
const album = (await admin('POST', '/api/albums', { title: 'Summer', photoIds: [p1, p2] })).data.album;
let r = await admin('PUT', `/api/albums/${album.id}/sharing`, { visibility: 'public', allowDownload: true });
const token = r.data.album.shareToken;
ok(!!token, 'album shared publicly');

// Visitors: a browser user agent and their own address.
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const visitor = (ip, ua = CHROME, extra = {}) => { const c = client(); return (m, u, b, hh = {}) => c(m, u, b, { 'User-Agent': ua, 'X-Forwarded-For': ip, ...extra, ...hh }); };
const v1 = visitor('8.8.8.8');               // US
const v2 = visitor('81.2.69.142', IPHONE);   // GB, phone
const quiet = visitor('8.8.4.4', CHROME, { 'Sec-GPC': '1' });
const bot = visitor('66.249.66.1', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');

const hit = (c, body) => c('POST', '/api/public/analytics', body);
ok((await hit(v1, { kind: 'explore', ref: 'https://www.google.com/search?q=secret' })).status === 204, 'beacon answers 204');
await hit(v1, { kind: 'album', token, internal: true });
await hit(v1, { kind: 'photo', token, photoId: p1, internal: true });
await hit(v1, { kind: 'photo', token, photoId: p1, internal: true }); // again soon: counts once
await hit(v1, { kind: 'photo', token, photoId: p2, internal: true });
await hit(v2, { kind: 'album', token, ref: 'https://www.facebook.com/some/post?id=1' });
await hit(v2, { kind: 'photo', token, photoId: p1 });
await hit(quiet, { kind: 'album', token, ref: 'https://friend.example/blog' });
await hit(quiet, { kind: 'photo', token, photoId: p1 });
await hit(bot, { kind: 'album', token });
ok((await hit(v1, { kind: 'photo', token, photoId: p3 })).status === 204, 'a photo not in the album answers the same…');
ok((await hit(v1, { kind: 'album', token: 'nope' })).status === 204, '…and so does an unknown album');
// Signed-in people aren't recorded, even on public pages.
await member('POST', '/api/public/analytics', { kind: 'album', token }, { 'User-Agent': CHROME });
await admin('POST', '/api/public/analytics', { kind: 'photo', token, photoId: p2 }, { 'User-Agent': CHROME });

// Downloads.
ok((await v1('GET', `/api/public/albums/${token}/photos/${p1}/original`)).status === 200, 'visitor downloads a photo');
await v2('GET', `/api/public/albums/${token}/zip`);

// A WordPress page showing the album: its thumbnails carry the page as referrer.
const wpPage = 'https://blog.example.org/2026/summer-trip/?utm=x';
const wp = visitor('81.2.69.142', IPHONE, { Referer: wpPage });
ok((await wp('GET', `/api/public/albums/${token}/photos/${p1}/img/thumb`)).status === 200, 'embedded thumbnail loads');
await wp('GET', `/api/public/albums/${token}/photos/${p2}/img/thumb`); // same page: one showing
ok((await wp('GET', `/api/public/albums/${token}/photos/${p2}/seen`)).status === 204, 'lightbox beacon answers 204');
const cr = await wp('GET', `/api/public/albums/${token}/photos/${p2}/seen`);
ok(cr.headers.get('cross-origin-resource-policy') === 'cross-origin', 'beacon is loadable from other sites');
// Not counted: an album-list cover, and the site's own editor.
await visitor('9.9.9.9', CHROME, { Referer: 'https://other.example.net/albums/' })('GET', `/api/public/albums/${token}/photos/${p1}/img/thumb?card=1`);
await visitor('9.9.9.9', CHROME, { Referer: 'https://blog.example.org/wp-admin/post.php?post=4' })('GET', `/api/public/albums/${token}/photos/${p1}/img/thumb`);
// WebPhoto's own pages load images with a same-site referrer: not an embed.
await visitor('9.9.9.9', CHROME, { Referer: `${BASE}/g/summer` })('GET', `/api/public/albums/${token}/photos/${p1}/img/thumb`);

// ---- the report ----
const today = new Date(); const pad = (n) => String(n).padStart(2, '0');
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
r = await admin('GET', '/api/admin/analytics');
ok(r.status === 200, 'admin gets the report'); if (r.status !== 200) { console.log(r.status, r.data, serverLog.slice(-3000)); process.exit(1); }
const rep = r.data;
const t = rep.totals;
ok(t.explore === 1, `explore page counted (${t.explore})`);
ok(t.album === 3, `album views: visitor, phone, private browser; not the bot or signed-in people (${t.album})`);
ok(t.photo === 5, `photo views: p1 once per visitor, p2, and the lightbox once (${t.photo})`);
ok(t.download === 1 && t.zip === 1 && t.downloads === 2, 'downloads counted');
ok(t.embed === 1, `one website showing for the page (${t.embed})`);
ok(t.visitors === 2, `two distinct visitors; private browsers not counted as visitors (${t.visitors})`);
ok(rep.days.length === 30 && rep.days.at(-1).day === day(today), 'last 30 days by default, ending today');
ok(rep.topPhotos[0]?.id === p1 && rep.topPhotos[0].views === 3, 'most-opened photo first');
ok(rep.topAlbums[0]?.id === album.id && rep.topAlbums[0].embedViews === 1, 'album breakdown');
const src = Object.fromEntries(rep.sources.map((s) => [s.k, s.n]));
ok(src.private === 2 && src.social >= 1 && src.search === 1 && src.internal >= 3, `sources classified ${JSON.stringify(src)}`);
ok(rep.referrers.some((x) => x.host === 'facebook.com') && !rep.referrers.some((x) => x.host === 'friend.example'), 'referrers kept, but not for private browsers');
ok(rep.websites[0]?.host === 'blog.example.org' && rep.websites[0].shown === 1 && rep.websites[0].opened === 1, 'website showing and lightbox opening attributed to the site');
ok(rep.pages[0]?.path === '/2026/summer-trip/', 'the page path is kept, without its query string');
ok(!rep.websites.some((x) => x.host === 'other.example.net'), 'album-list covers are not counted');
const dev = Object.fromEntries(rep.devices.map((s) => [s.k, s.n]));
ok(dev.mobile >= 1 && dev.desktop >= 1, `devices ${JSON.stringify(dev)}`);
if (rep.geo.available) {
  const cc = Object.fromEntries(rep.countries.map((s) => [s.k, s.n]));
  ok(cc.US >= 1 && cc.GB >= 1, `countries looked up locally ${JSON.stringify(cc)}`);
} else console.log('SKIP  countries (no GEOIP_DB on this machine)');

// Nothing identifying is stored.
const dbFile = path.join(env.DATA_DIR, 'webphoto.db');
let d = new Database(dbFile, { readonly: true });
const rows = d.prepare('SELECT * FROM analytics_events').all();
const dump = JSON.stringify(rows);
ok(!dump.includes('8.8.8.8') && !dump.includes('81.2.69.142') && !dump.includes('utm') && !dump.includes('secret'), 'no IP addresses or query strings stored');
if (rows.filter((x) => x.kind === 'photo').length !== 5) console.log(rows.map((x) => `${x.kind} ${x.photo_id} ${x.source} ${x.visitor}`).join('\n'), [p1, p2, p3]);
const priv = rows.filter((x) => x.source === 'private');
ok(priv.length === 2 && priv.every((x) => !x.visitor && !x.device && !x.country && !x.ref_host), 'private browsers: a count and nothing else');
d.close();

// Permissions.
ok((await member('GET', '/api/admin/analytics')).status === 403, 'non-admins can’t see analytics');
ok((await v1('GET', '/api/admin/analytics')).status === 401, 'visitors can’t see analytics');

// Admin-only counts on the album and photo.
r = await admin('GET', `/api/albums/${album.id}`);
ok(r.data.album.views?.allTime.photo === 5 && r.data.album.views.allTime.album === 3, 'album page shows view counts to admins');
ok((await member('GET', `/api/albums/${album.id}`)).data.album.views === undefined, '…and not to other users');
r = await admin('GET', `/api/photos/${p1}`);
ok(r.data.photo.views?.allTime.photo === 3 && r.data.photo.views.allTime.downloads === 1, 'photo Info shows view counts to admins');
ok((await admin('GET', `/api/photos/${p3}`)).data.photo.views === undefined, 'a photo visitors can’t reach shows no counts');

// ---- retention: old events fold into daily totals and still count ----
d = new Database(dbFile);
const old = new Date(today); old.setDate(old.getDate() - 120);
const oldDay = day(old);
const ins = d.prepare("INSERT INTO analytics_events (at, day, kind, album_id, photo_id, source, visitor, device) VALUES (?, ?, 'photo', ?, ?, 'direct', ?, 'desktop')");
for (const v of ['a', 'a', 'b']) ins.run(old.getTime(), oldDay, album.id, p2, v);
d.close();
r = await admin('PUT', '/api/admin/analytics/settings', { retentionDays: 100 });
ok(r.status === 200 && r.data.retentionDays === 100, 'retention saved');
ok((await admin('PUT', '/api/admin/analytics/settings', { retentionDays: 2 })).status === 400, 'retention below a week refused');
d = new Database(dbFile, { readonly: true });
ok(d.prepare('SELECT COUNT(*) AS n FROM analytics_events WHERE day = ?').get(oldDay).n === 0, 'events older than the retention period are removed…');
const folded = d.prepare('SELECT * FROM analytics_daily WHERE day = ?').all(oldDay);
ok(folded.length === 1 && folded[0].views === 3 && folded[0].visitors === 2, '…into a daily total');
ok(d.prepare('SELECT visitors FROM analytics_days WHERE day = ?').get(oldDay)?.visitors === 2, '…with that day’s unique visitors');
d.close();
r = await admin('GET', `/api/admin/analytics?from=${oldDay}&to=${oldDay}`);
ok(r.data.totals.photo === 3 && r.data.totals.visitors === 2, 'reports include rolled-up days');
ok((await admin('GET', `/api/admin/analytics?from=${day(today)}&to=${oldDay}`)).status === 400, 'backwards range refused');

// ---- turning it off, and deleting ----
await admin('PUT', '/api/admin/analytics/settings', { enabled: false });
await hit(visitor('1.1.1.1'), { kind: 'explore' });
r = await admin('GET', '/api/admin/analytics');
ok(r.data.totals.explore === 1 && r.data.settings.enabled === false, 'nothing recorded while analytics is off');
await admin('PUT', '/api/admin/analytics/settings', { enabled: true });
ok((await member('DELETE', '/api/admin/analytics')).status === 403, 'non-admins can’t delete analytics');
ok((await admin('DELETE', '/api/admin/analytics')).status === 200, 'admin deletes analytics');
r = await admin('GET', `/api/admin/analytics?from=${oldDay}`);
ok(r.data.totals.photo === 0 && r.data.totals.album === 0 && r.data.topPhotos.length === 0, 'everything is gone');

if (fails) console.log(serverLog.split('\n').slice(-30).join('\n'));
console.log(fails ? `\n${fails} FAILED` : '\nAll analytics tests passed');
process.exit(fails ? 1 : 0);
