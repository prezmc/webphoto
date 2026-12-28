// "Update available": compares this build with the newest published image, using a
// pretend registry. Only administrators can see it.
//   node test/updates.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-updates-'));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) { fails++; process.exitCode = 1; } };

// ---- pretend registry ----
let mode = 'ok', published = { commit: 'a'.repeat(40), date: '2026-01-01T00:00:00Z' };
const asked = [];
const registry = http.createServer((req, res) => {
  asked.push(req);
  const send = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(typeof o === 'string' ? o : JSON.stringify(o)); };
  if (mode === 'down') return send({}, 503);
  if (mode === 'garbage') return send('<html>');
  if (mode === 'huge') return send(JSON.stringify({ token: 'x'.repeat(3e6) }));
  if (req.url.startsWith('/token')) return send({ token: 't' });
  if (req.headers.authorization !== 'Bearer t') return send({}, 401);
  if (req.url.endsWith('/manifests/latest')) return send({ manifests: [
    { digest: 'sha256:att', platform: { os: 'unknown', architecture: 'unknown' } },
    { digest: 'sha256:amd', platform: { os: 'linux', architecture: 'amd64' } }, { digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } }] });
  if (/manifests\/sha256:(amd|arm)$/.test(req.url)) return send({ config: { digest: 'sha256:cfg' } });
  if (req.url.endsWith('/blobs/sha256:cfg')) return send({ config: { Env: mode === 'noenv' ? ['PATH=/bin'] : ['PATH=/bin', `WEBPHOTO_COMMIT=${published.commit}`, `WEBPHOTO_BUILD_DATE=${published.date}`] } });
  return send({}, 404);
});
await new Promise((r) => registry.listen(0, '127.0.0.1', r));

const servers = [];
process.on('exit', () => { for (const s of servers) s.kill(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {} });
async function start(name, extra) {
  const port = await freePort(), dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'photos'), { recursive: true });
  const s = spawn(process.execPath, ['server/index.js'], { cwd: root, stdio: 'ignore', env: { ...process.env, STORAGE_ROOT: path.join(dir, 'photos'), CACHE_DIR: path.join(dir, 'cache'),
    DATA_DIR: path.join(dir, 'db'), PORT: String(port), HOST: '127.0.0.1', FACES: 'false', PREWARM_PREVIEWS: 'false', ML_URL: '', TRUST_PROXY: '', COOKIE_SECURE: '',
    UPDATE_CHECK: '', UPDATE_IMAGE: '', UPDATE_REGISTRY: `http://127.0.0.1:${registry.address().port}`, WEBPHOTO_COMMIT: 'b'.repeat(40), WEBPHOTO_BUILD_DATE: '2026-02-01T00:00:00Z', ...extra } });
  servers.push(s);
  const B = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${B}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }
  const call = async (method, url, { cookie = '', body } = {}) => {
    const r = await fetch(B + url, { method, headers: { 'X-WebPhoto': '1', cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; '), data: await r.json().catch(() => null) };
  };
  const pass = () => `P${crypto.randomBytes(12).toString('base64url')}9x`;
  const admin = (await call('POST', '/api/auth/setup', { body: { username: 'admin', password: pass() } })).cookie;
  return { call, admin, pass, check: async () => (await call('POST', '/api/admin/update/check', { cookie: admin })).data.update };
}

const a = await start('a', {});
let u = (await a.call('GET', '/api/admin/update', { cookie: a.admin })).data.update;
ok(u.enabled && !u.available && u.latest === null && u.checkedAt === null, 'nothing claimed before the first check');
u = await a.check();
ok(!u.available && u.latest.commit === 'aaaaaaa' && u.checkedAt && !u.error, 'an older published build is not an update');
published = { commit: 'b'.repeat(40), date: '2026-02-01T00:00:00Z' };
u = await a.check();
ok(!u.available && !u.changesUrl, 'the same build is up to date');
published = { commit: 'b'.repeat(40), date: '2026-02-08T05:23:00Z' };
u = await a.check();
ok(u.available && u.rebuild && !u.changesUrl, 'the weekly rebuild of the same code is an update, marked as a rebuild');
published = { commit: 'c'.repeat(40), date: '2026-02-09T10:00:00+02:00' };
u = await a.check();
ok(u.available && !u.rebuild && u.latest.commit === 'ccccccc', 'newer code is an update');
ok(u.changesUrl === 'https://github.com/prezmc/webphoto/compare/bbbbbbb...ccccccc', 'links to what changed');
for (const m of ['down', 'garbage', 'huge', 'noenv']) {
  mode = m; u = await a.check();
  ok(u.error && u.available && u.latest.commit === 'ccccccc', `registry ${m}: reports a problem, keeps the last answer`);
}
mode = 'ok'; u = await a.check();
ok(!u.error, 'recovers');
published = { commit: '"><script>', date: '2027-01-01T00:00:00Z' }; u = await a.check();
ok(u.error && u.latest.commit === 'ccccccc', 'refuses a build id that is not a commit');
published = { commit: 'c'.repeat(40), date: '2026-02-09T10:00:00Z' };
asked.length = 0; await Promise.all([a.check(), a.check(), a.check()]);
ok(asked.length === 4, 'checks at the same moment share one look');
ok(asked.every((r) => !r.headers.cookie && !/bbbbbbb/.test(r.url + JSON.stringify(r.headers))), 'the registry is not told which build this is');

ok((await a.call('GET', '/api/admin/update')).status === 401, 'visitors cannot see it');
const p = a.pass();
const made = await a.call('POST', '/api/admin/users', { cookie: a.admin, body: { username: 'sam', displayName: 'Sam', password: p, role: 'user' } });
const sam = (await a.call('POST', '/api/auth/login', { body: { username: 'sam', password: p } })).cookie;
ok(made.status === 201 && sam && (await a.call('GET', '/api/admin/update', { cookie: sam })).status === 403 && (await a.call('POST', '/api/admin/update/check', { cookie: sam })).status === 403, 'other users cannot see it or start a check');

asked.length = 0;
const off = await start('off', { UPDATE_CHECK: 'false' }), src = await start('src', { WEBPHOTO_COMMIT: '', WEBPHOTO_BUILD_DATE: '' });
u = await off.check(); ok(!u.enabled && u.reason === 'off' && !u.available, 'UPDATE_CHECK=false switches it off');
u = await src.check(); ok(!u.enabled && u.reason === 'source' && !u.available, 'a copy run from source does not check');
ok(asked.length === 0, 'neither contacts the registry');
const fork = await start('fork', { UPDATE_IMAGE: 'someone/webphoto' });
u = await fork.check();
ok(u.available && !u.changesUrl && asked.every((r) => r.url.includes('someone/webphoto')), 'a fork looks at its own image');

console.log(`\n${fails} failures`);
process.exit(fails ? 1 : 0);
