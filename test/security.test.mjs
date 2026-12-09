// Security tests: two-step sign-in, recovery codes, the require-2FA policy, passkeys (with a
// software authenticator), brute-force backoff, API-key route hardening, share and PIN limits,
// and originals for non-owners. Starts its own server on a spare port with throwaway data.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-test-'));
const port = await new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const env = { ...process.env, STORAGE_ROOT: path.join(tmp, 'photos'), CACHE_DIR: path.join(tmp, 'cache'), DATA_DIR: path.join(tmp, 'db'),
  PORT: String(port), HOST: '127.0.0.1', FACES: 'false', PREWARM_PREVIEWS: 'false', ML_URL: '', TRUST_PROXY: '', COOKIE_SECURE: '' };
fs.mkdirSync(env.STORAGE_ROOT, { recursive: true });
const server = spawn(process.execPath, ['server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }
process.on('exit', () => { server.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });
const testJpeg = (exif) => sharp({ create: { width: 640, height: 400, channels: 3, background: { r: 200, g: 120, b: 40 } } }).withExif(exif || {}).jpeg().toBuffer();
const rnd = () => 'P' + crypto.randomBytes(9).toString('base64url') + '9x';
const ADMIN_PW = rnd(), USER_PW = rnd();
let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) { fails++; process.exitCode = 1; } };

function client(extraHeaders = {}) {
  const jar = new Map();
  const c = async (method, url, body, extra = {}) => {
    const headers = { 'X-WebPhoto': '1', ...extraHeaders, ...(extra.headers || {}) };
    const ck = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck && !extra.noCookies) headers.cookie = ck;
    let b = body;
    if (body !== undefined && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    const r = await fetch((extra.base || BASE) + url, { method, headers, body: b, redirect: 'manual' });
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(';'); const i = kv.indexOf('=');
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (/Expires=Thu, 01 Jan 1970/i.test(sc) || v === '') jar.delete(k); else jar.set(k, v);
    }
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text(), headers: r.headers };
  };
  c.jar = jar;
  return c;
}

// ---- TOTP (RFC 6238) for the test's "authenticator app" ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(s) { let bits = 0, val = 0; const out = []; for (const ch of s.replace(/=+$/, '')) { val = ((val << 5) | B32.indexOf(ch)) & 0xffff; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
function totp(secret, offset = 0) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const hm = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest(); const o = hm[19] & 15;
  return String((((hm[o] & 127) << 24) | (hm[o + 1] << 16) | (hm[o + 2] << 8) | hm[o + 3]) % 1e6).padStart(6, '0');
}

// ---- A software passkey (ES256, "none" attestation) ----
const b64u = (b) => Buffer.from(b).toString('base64url');
function cborEnc(v) {
  const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cborEnc(k), cborEnc(x)])]);
  throw new Error('cbor');
}
class Authenticator {
  constructor() { this.keys = new Map(); }
  create(opts, origin) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const credId = crypto.randomBytes(16);
    this.keys.set(b64u(credId), { privateKey, counter: 0, userHandle: opts.user.id, rpId: opts.rp.id });
    const cose = cborEnc(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    const rpHash = crypto.createHash('sha256').update(opts.rp.id).digest();
    const authData = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 16]), credId, cose]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: opts.challenge, origin, crossOrigin: false }));
    const att = cborEnc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ['internal'] } };
  }
  get(opts, origin, { credId, uv = true, rpId } = {}) {
    const id = credId || (opts.allowCredentials?.length ? opts.allowCredentials.map((c) => c.id).find((x) => this.keys.has(x)) : [...this.keys.keys()][0]);
    const k = this.keys.get(id);
    k.counter++;
    const rpHash = crypto.createHash('sha256').update(rpId || opts.rpId).digest();
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(k.counter);
    const authData = Buffer.concat([rpHash, Buffer.from([uv ? 0x05 : 0x01]), cnt]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: opts.challenge, origin, crossOrigin: false }));
    const sig = crypto.sign('sha256', Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]), k.privateKey);
    return { id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig), userHandle: k.userHandle } };
  }
}

// =====================================================================
const admin = client();
let r = await admin('POST', '/api/auth/setup', { username: 'admin', password: ADMIN_PW });
ok(r.status === 200 && r.data.user.mfaEnabled === false, 'setup admin');
ok(admin.jar.has('wp_session') && admin.jar.has('wp_dev'), 'session + device cookies set');
ok((await client()('POST', '/api/auth/setup', { username: 'x2', password: ADMIN_PW })).status === 409, 'second setup refused');
r = await admin('POST', '/api/admin/users', { username: 'alice', password: USER_PW });
ok(r.status === 201, 'create alice');

// ---- TOTP enrolment (pending secret; old setup can't silently disable) ----
const alice = client();
r = await alice('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
ok(r.status === 200 && r.data.user, 'alice password-only login');
r = await alice('POST', '/api/auth/me/totp/setup');
ok(r.status === 200 && r.data.secret, 'totp setup (fresh session, no password needed)');
const secret = r.data.secret;
ok((await alice('POST', '/api/auth/me/totp/enable', { code: '000000' })).status === 400, 'wrong code refused on enable');
r = await alice('POST', '/api/auth/me/totp/enable', { code: totp(secret) });
ok(r.status === 200 && r.data.recoveryCodes?.length === 10 && r.data.user.mfaEnabled, `totp enabled, ${r.data.recoveryCodes?.length} recovery codes`);
const codes = r.data.recoveryCodes;
ok(codes.every((c) => /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/.test(c)), 'recovery code format');
// setup again must not disable the active authenticator
await alice('POST', '/api/auth/me/totp/setup');
ok((await alice('GET', '/api/auth/me')).data.user.totpEnabled === true, 're-running setup keeps TOTP on (M1)');

// ---- Two-step sign-in ----
const a2 = client();
r = await a2('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
ok(r.status === 200 && r.data.mfaRequired && r.data.ticket && r.data.methods.totp && r.data.methods.recovery && !r.data.user, 'password step returns ticket, no session');
ok(!a2.jar.has('wp_session'), 'no session cookie before the second step');
let ticket = r.data.ticket;
ok((await a2('GET', '/api/photos')).status === 401, 'not signed in yet');
r = await a2('POST', '/api/auth/login/mfa', { ticket, code: '123456' });
ok(r.status === 401, 'wrong TOTP refused');
// Use a code from the previous step: valid, and not yet used (alice's enable used the current step).
r = await a2('POST', '/api/auth/login/mfa', { ticket, code: totp(secret, 1) });
ok(r.status === 200 && r.data.user?.username === 'alice', 'second step with next-window TOTP signs in');
const used = totp(secret, 1);
const a3 = client();
r = await a3('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
r = await a3('POST', '/api/auth/login/mfa', { ticket: r.data.ticket, code: used });
ok(r.status === 401, 'replayed TOTP code refused (L4)');
// Recovery code
const a4 = client();
r = await a4('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
r = await a4('POST', '/api/auth/login/mfa', { ticket: r.data.ticket, recoveryCode: codes[0].toUpperCase().replace(/-/g, ' ') });
ok(r.status === 200 && r.data.user.recoveryCodesLeft === 9, 'recovery code signs in (case/format-insensitive), 9 left');
const a5 = client();
r = await a5('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
r = await a5('POST', '/api/auth/login/mfa', { ticket: r.data.ticket, recoveryCode: codes[0] });
ok(r.status === 401, 'used recovery code refused');
ok((await a5('POST', '/api/auth/login/mfa', { ticket: 'bogus', code: '123456' })).status === 401, 'bogus ticket refused');
// one-shot (scripts)
r = await client()('POST', '/api/auth/login', { username: 'alice', password: USER_PW, recoveryCode: codes[1] });
ok(r.status === 200 && r.data.user, 'one-shot password + recovery code');

// ---- Recent-auth ("sudo") for sensitive changes ----
const db = new Database(path.join(env.DATA_DIR, 'webphoto.db'));
db.prepare('UPDATE sessions SET created_at = created_at - 3600000, reauth_at = NULL').run();
r = await alice('POST', '/api/auth/me/app-passwords', { name: 'phone' });
ok(r.status === 403 && r.data.needPassword, 'old session needs password to create app password');
r = await alice('POST', '/api/auth/me/app-passwords', { name: 'phone', password: 'wrong-password' });
ok(r.status === 403 && r.data.needPassword, 'wrong password refused');
r = await alice('POST', '/api/auth/me/app-passwords', { name: 'phone', password: USER_PW });
ok(r.status === 403 && r.data.needCode, 'with two-step on, the password alone is not enough');
r = await alice('POST', '/api/auth/me/app-passwords', { name: 'phone', password: USER_PW, code: '000000' });
ok(r.status === 403, 'password + wrong code refused');
r = await alice('POST', '/api/auth/me/app-passwords', { name: 'phone', password: USER_PW, code: codes[2] });
ok(r.status === 201 && r.data.password, 'app password created after password + recovery code');
const appPw = r.data.password;
r = await alice('POST', '/api/auth/me/recovery-codes');
ok(r.status === 200 && r.data.recoveryCodes.length === 10, 'regenerate recovery codes (confirmation still fresh)');
ok((await client()('POST', '/api/auth/login', { username: 'alice', password: USER_PW, recoveryCode: codes[5] })).status === 401, 'old recovery codes stop working after regenerating');
r = await alice('POST', '/api/keys', { name: 'k', scope: 'full' });
ok(r.status === 201, 'create full API key');
const key = r.data.key;

// ---- API key hardening (H1) ----
const kc = client({ Authorization: `Bearer ${key}` });
for (const u of ['/api/admin/users', '/API/admin/users', '/api/ADMIN/audit', '/Api/Keys', '/api//admin/users', '/api/AUTH/me/app-passwords', '/api/locked', '/API/LOCKED']) {
  const x = await kc('GET', u, undefined, { noCookies: true });
  ok(x.status === 403 || x.status === 404, `API key blocked from ${u} → ${x.status}`);
}
for (const [m, u, b] of [['POST', '/API/auth/me/app-passwords', { name: 'x' }], ['POST', '/Api/Keys', { name: 'x' }], ['POST', '/api/auth/me/totp/disable', { password: USER_PW }], ['POST', '/API/AUTH/me/passkeys/options', {}]]) {
  const x = await kc(m, u, b, { noCookies: true });
  ok(x.status === 403 || x.status === 404, `API key can't ${m} ${u} → ${x.status}`);
}
ok((await kc('GET', '/api/auth/me', undefined, { noCookies: true })).status === 200, 'API key can read /api/auth/me');
ok((await kc('GET', '/api/photos', undefined, { noCookies: true })).status === 200, 'API key can list photos');

// ---- "Website plugin" keys: list shared albums only ----
{
  const mk = async (title, sharing) => {
    const a = (await alice('POST', '/api/albums', { title })).data.album;
    if (sharing) await alice('PUT', `/api/albums/${a.id}/sharing`, sharing);
    return a.id;
  };
  const privId = await mk('Private stuff');
  const linkId = await mk('Shared by link', { visibility: 'link', shareMeta: { date: false } });
  const pubId = await mk('Public one', { visibility: 'public' });
  r = await alice('POST', '/api/keys', { name: 'wp', scope: 'sites' });
  ok(r.status === 201 && r.data.apiKey.scope === 'sites', 'create website-plugin key');
  const sk = client({ Authorization: `Bearer ${r.data.key}` });
  const me = await sk('GET', '/api/auth/me', undefined, { noCookies: true });
  ok(me.status === 200 && me.data.apiKey?.scope === 'sites', 'website key: /api/auth/me reports its scope');
  const list = await sk('GET', '/api/albums', undefined, { noCookies: true });
  const ids = (list.data?.albums || []).map((a) => a.id);
  ok(list.status === 200 && ids.includes(linkId) && ids.includes(pubId) && !ids.includes(privId), `website key lists only shared albums (${ids.length})`);
  const la = (list.data?.albums || []).find((a) => a.id === linkId);
  ok(la && la.shareToken && la.firstAt == null && la.memberCount === undefined && la.description === undefined, 'website key: only share-visible fields, hidden dates stay hidden');
  for (const u of ['/api/photos', `/api/albums/${privId}`, `/api/albums/${linkId}`, `/api/albums/${linkId}/photos`, '/api/people', '/api/tags', '/API/ALBUMS/x', '/api//albums/x', '/api/photos/zip']) {
    const x = await sk('GET', u, undefined, { noCookies: true });
    ok(x.status === 403 || x.status === 404, `website key blocked from GET ${u} → ${x.status}`);
  }
  ok((await sk('POST', '/api/albums', { title: 'x' }, { noCookies: true })).status === 403, 'website key cannot create albums');
}

// ---- Throttling ----
// Login: per source, from an untrusted IP (no device cookie)
const atk = client();
let codesSeen = [];
for (let i = 0; i < 6; i++) codesSeen.push((await atk('POST', '/api/auth/login', { username: 'bob-nobody', password: 'nope' + i })).status);
ok(codesSeen.slice(0, 4).every((s) => s === 401) && codesSeen[4] === 429 && codesSeen[5] === 429, `login backoff after 5 failures: ${codesSeen.join(',')}`);
r = await atk('POST', '/api/auth/login', { username: 'bob-nobody', password: 'x' });
ok(r.status === 429 && +r.headers.get('retry-after') > 0, `blocked with Retry-After ${r.headers.get('retry-after')}`);
// The real user on a trusted device (device cookie from an earlier sign-in) is not blocked by account-wide failures.
for (let i = 0; i < 5; i++) await atk('POST', '/api/auth/login', { username: 'admin', password: 'wrong' + i });
ok((await atk('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW })).status === 429, 'attacker source blocked for admin (even with right password)');
r = await admin('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW });
ok(r.status === 200, 'admin on its known device still signs in (no lockout DoS)');
// Account-wide counter for untrusted sources (simulate a distributed attack in the DB)
db.prepare("INSERT OR REPLACE INTO auth_throttle (scope, account, source, fails, first_at, last_at, locked_until) VALUES ('login', 'alice', '*', 40, ?, ?, ?)").run(Date.now(), Date.now(), Date.now() + 600000);
ok((await client()('POST', '/api/auth/login', { username: 'alice', password: USER_PW })).status === 429, 'account-wide block applies to a new, untrusted browser');
r = await a4('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
ok(r.status === 200 && r.data.mfaRequired, 'alice on a known device unaffected by account-wide block');
db.prepare("DELETE FROM auth_throttle WHERE account = 'alice'").run();
// MFA step throttling
const m1 = client();
r = await m1('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
ticket = r.data.ticket;
const mf = [];
for (let i = 0; i < 6; i++) mf.push((await m1('POST', '/api/auth/login/mfa', { ticket, code: String(100000 + i) })).status);
ok(mf[4] === 429 && mf[5] === 429, `two-step code backoff: ${mf.join(',')}`);
r = await m1('POST', '/api/auth/login/mfa', { ticket, code: totp(secret) });
ok(r.status === 429 || r.status === 401, 'blocked even with a correct code');
// Admin security view + unblock
r = await admin('GET', '/api/admin/security');
ok(r.status === 200 && r.data.throttle.some((t) => t.blockedUntil && t.account === 'bob-nobody'), `admin sees blocked entries (${r.data.throttle.length})`);
ok(r.data.recent.some((e) => e.action === 'auth_blocked') && r.data.recent.some((e) => e.action === 'login_failed'), 'audit has login_failed + auth_blocked');
ok(r.data.network.yourIp === '127.0.0.1' && r.data.network.proxy.source === 'off', 'network panel reports IP and proxy trust');
const bobKey = r.data.throttle.find((t) => t.account === 'bob-nobody').key;
ok((await admin('DELETE', `/api/admin/security/throttle/${bobKey}`)).data.cleared === 1, 'admin unblocks one entry');
ok((await atk('POST', '/api/auth/login', { username: 'bob-nobody', password: 'x' })).status === 401, 'unblocked source can try again');
await admin('DELETE', '/api/admin/security/throttle');

// WebDAV app password throttling
const dav = (u, p) => fetch(`${BASE}/dav/`, { method: 'PROPFIND', headers: { Depth: '0', Authorization: 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64') } });
const ds = [];
for (let i = 0; i < 11; i++) ds.push((await dav('alice', 'bad' + i)).status);
ok(ds.slice(0, 9).every((s) => s === 401) && ds[10] === 429, `WebDAV backoff: ${ds.join(',')}`);
await admin('DELETE', '/api/admin/security/throttle');
ok((await dav('alice', appPw)).status === 207, 'WebDAV works with the app password');

// API key throttling (per IP)
const ks = [];
for (let i = 0; i < 11; i++) ks.push((await fetch(`${BASE}/api/photos`, { headers: { Authorization: `Bearer wpk_bogus${i}` } })).status);
ok(ks[0] === 401 && ks[10] === 429, `invalid API key backoff: ${ks.join(',')}`);
await admin('DELETE', '/api/admin/security/throttle');

// Locked-folder PIN
await alice('POST', '/api/auth/me/recovery-codes'); // keep sudo fresh
ok((await alice('POST', '/api/locked/pin', { pin: '4821', password: USER_PW })).status === 200, 'set PIN');
await alice('POST', '/api/locked/lock');
const ps = [];
for (let i = 0; i < 6; i++) ps.push((await alice('POST', '/api/locked/unlock', { pin: String(1000 + i) })).status);
ok(ps[4] === 429 && ps[5] === 429, `PIN backoff: ${ps.join(',')}`);
ok((await alice('POST', '/api/locked/unlock', { pin: '4821' })).status === 429, 'correct PIN refused while blocked');
await admin('DELETE', '/api/admin/security/throttle');
ok((await alice('POST', '/api/locked/unlock', { pin: '4821' })).status === 200, 'correct PIN after unblock');

// Share password
const fd = new FormData();
fd.append('name', 'dog.jpg'); fd.append('file', new Blob([await testJpeg()]), 'dog.jpg');
const up = await alice('POST', '/api/photos/upload', fd);
ok(up.status === 201, 'upload photo');
const album = (await alice('POST', '/api/albums', { title: 'Trip', photoIds: [up.data.photo.id] })).data.album;
r = await alice('PUT', `/api/albums/${album.id}/sharing`, { visibility: 'link', password: 'letmein', shareMeta: { location: false } });
if (r.status === 404) r = await alice('PATCH', `/api/albums/${album.id}/sharing`, { visibility: 'link', password: 'letmein' });
const token = r.data.album?.share?.token || r.data.album?.shareToken || r.data.share?.token || r.data.album?.token;
ok(r.status === 200 && token, `album shared with password (${r.status})`);
const anon = client();
const ss = [];
for (let i = 0; i < 11; i++) ss.push((await anon('POST', `/api/public/albums/${token}/unlock`, { password: 'guess' + i })).status);
ok(ss[0] === 401 && ss[10] === 429, `share password backoff: ${ss.join(',')}`);
await admin('DELETE', '/api/admin/security/throttle');
r = await anon('POST', `/api/public/albums/${token}/unlock`, { password: 'letmein' });
ok(r.status === 200, 'share unlock with right password');
const shareCookie = [...anon.jar].find(([k]) => k.startsWith('wp_share_'));
ok(shareCookie && /^\d+\./.test(shareCookie[1]), 'share cookie carries its expiry (L7)');
ok((await anon('GET', `/api/public/albums/${token}`)).status === 200, 'shared album readable');
// tampered expiry
anon.jar.set(shareCookie[0], shareCookie[1].replace(/^\d+/, String(Date.now() + 1e12)));
ok((await anon('GET', `/api/public/albums/${token}`)).status === 401, 'tampered share cookie refused');
anon.jar.set(shareCookie[0], shareCookie[1]);

// ---- Parallel guesses can't outrun the backoff ----
{
  const par = client();
  const statuses = await Promise.all(Array.from({ length: 20 }, (_, i) => par('POST', '/api/auth/login', { username: 'carol-none', password: 'guess' + i })));
  const tried = statuses.filter((x) => x.status === 401).length;
  ok(tried <= 5, `20 parallel guesses: only ${tried} checked, the rest 429`);
  await admin('DELETE', '/api/admin/security/throttle');
}

// ---- Require-2FA policy ----
const bob = client();
await admin('POST', '/api/admin/users', { username: 'bob', password: USER_PW });
await bob('POST', '/api/auth/login', { username: 'bob', password: USER_PW });
const bobApp = (await bob('POST', '/api/auth/me/app-passwords', { name: 'phone' })).data.password;
const bobApiKey = (await bob('POST', '/api/keys', { name: 'script' })).data.key;
ok(bobApp && bobApiKey, 'bob has an app password and an API key before the policy');
r = await admin('PUT', '/api/admin/security', { require2fa: true });
ok(r.status === 400, 'admin without 2FA cannot require it');
// give admin TOTP
const as = (await admin('POST', '/api/auth/me/totp/setup')).data.secret;
r = await admin('POST', '/api/auth/me/totp/enable', { code: totp(as) });
ok(r.status === 200, 'admin TOTP on');
r = await admin('PUT', '/api/admin/security', { require2fa: true });
ok(r.status === 200 && r.data.require2fa, 'require 2FA turned on');
r = await bob('POST', '/api/auth/login', { username: 'bob', password: USER_PW });
ok(r.status === 200 && r.data.user?.mfaSetupRequired, `bob signs in, flagged mfaSetupRequired (${r.status} ${JSON.stringify(r.data).slice(0, 120)})`);
r = await bob('GET', '/api/photos');
ok(r.status === 403 && r.data.needMfaSetup, 'bob blocked from library until 2FA set up');
ok((await bob('GET', '/api/auth/me')).status === 200, 'bob can reach /api/auth/me');
ok((await bob('POST', '/api/auth/me/app-passwords', { name: 'x' })).status === 403, 'un-enrolled bob cannot create app passwords');
ok((await fetch(`${BASE}/api/photos`, { headers: { Authorization: `Bearer ${bobApiKey}` } })).status === 403, "bob's API key refused until 2FA is set up");
ok((await dav('bob', bobApp)).status === 401, "bob's WebDAV app password refused until 2FA is set up");
const bs = (await bob('POST', '/api/auth/me/totp/setup')).data.secret;
r = await bob('POST', '/api/auth/me/totp/enable', { code: totp(bs) });
ok(r.status === 200 && !r.data.user.mfaSetupRequired, 'bob sets up TOTP');
ok((await bob('GET', '/api/photos')).status === 200, 'bob reaches library after setup');
ok((await fetch(`${BASE}/api/photos`, { headers: { Authorization: `Bearer ${bobApiKey}` } })).status === 200, "bob's API key works again");
// Admin reset of bob's 2FA
const bobId = (await admin('GET', '/api/admin/users')).data.users.find((u) => u.username === 'bob').id;
r = await admin('PATCH', `/api/admin/users/${bobId}`, { resetMfa: true });
ok(r.status === 200 && r.data.user.mfaEnabled === false, 'admin reset removes bob\'s 2FA');
ok((await bob('GET', '/api/auth/me')).status === 401, 'reset signs bob out');
r = await bob('POST', '/api/auth/login', { username: 'bob', password: USER_PW });
ok(r.status === 200 && r.data.user?.mfaSetupRequired, 'after reset: password login, must set up again');
ok((await admin('PATCH', `/api/admin/users/${bobId}`, { resetTotp: true })).status === 200, 'legacy resetTotp still accepted');
await admin('PUT', '/api/admin/security', { require2fa: false });

// ---- Passkeys (software authenticator, http://localhost is a secure context) ----
const ORIGIN = BASE.replace('127.0.0.1', 'localhost');
const LH = { base: ORIGIN };
const authn = new Authenticator();
ok((await alice('POST', '/api/auth/me/passkeys/options', {})).data.passkeyUnavailable === true, 'passkeys refused on an IP host with a clear reason');
r = await alice('POST', '/api/auth/me/passkeys/options', {}, LH);
ok(r.status === 200 && r.data.options.rp.id === 'localhost' && r.data.options.authenticatorSelection.residentKey === 'required', 'registration options for rpID localhost');
let cred = authn.create(r.data.options, ORIGIN);
r = await alice('POST', '/api/auth/me/passkeys', { response: cred, name: 'Test key' }, LH);
ok(r.status === 201 && r.data.passkey.name === 'Test key' && r.data.user.passkeys === 1, 'passkey registered');
const pkId = r.data.passkey.id;
// replaying the same registration (challenge used) fails
ok((await alice('POST', '/api/auth/me/passkeys', { response: cred, name: 'again' }, LH)).status === 400, 'registration challenge is single-use');
// wrong origin
r = await alice('POST', '/api/auth/me/passkeys/options', {}, LH);
ok((await alice('POST', '/api/auth/me/passkeys', { response: authn.create(r.data.options, 'https://evil.example'), name: 'x' }, LH)).status === 400, 'registration from a foreign origin refused');
ok((await alice('GET', '/api/auth/me/passkeys')).data.passkeys.length === 1, 'list shows one passkey');
ok((await alice('PATCH', `/api/auth/me/passkeys/${pkId}`, { name: 'Laptop' })).status === 200, 'rename passkey');
// Passwordless sign-in
const p1 = client();
r = await p1('POST', '/api/auth/passkey/options', {}, LH);
ok(r.status === 200 && r.data.options.userVerification === 'required' && !r.data.options.allowCredentials?.length, 'passwordless options (discoverable, UV required)');
let assertion = authn.get(r.data.options, ORIGIN);
r = await p1('POST', '/api/auth/passkey/verify', { response: assertion }, LH);
ok(r.status === 200 && r.data.user?.username === 'alice', 'passwordless passkey sign-in');
ok((await p1('POST', '/api/auth/passkey/verify', { response: assertion }, LH)).status === 401, 'replayed assertion refused');
// without user verification → refused for passwordless
r = await client()('POST', '/api/auth/passkey/options', {}, LH);
ok((await client()('POST', '/api/auth/passkey/verify', { response: authn.get(r.data.options, ORIGIN, { uv: false }) }, LH)).status === 401, 'passwordless without user verification refused');
// Passkey as second step
const p2 = client();
r = await p2('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
ok(r.data.methods.passkey === true, 'second-step methods include passkey');
ticket = r.data.ticket;
r = await p2('POST', '/api/auth/passkey/options', { ticket }, LH);
ok(r.status === 200 && r.data.options.allowCredentials.length === 1, 'second-step options list alice\'s passkey');
r = await p2('POST', '/api/auth/passkey/verify', { response: authn.get(r.data.options, ORIGIN, { uv: false }), ticket }, LH);
ok(r.status === 200 && r.data.user?.username === 'alice', 'passkey as second step (UV not required)');
// Someone else's passkey can't complete alice's ticket: register one for bob and try
await bob('POST', '/api/auth/login', { username: 'bob', password: USER_PW });
const bobAuthn = new Authenticator();
r = await bob('POST', '/api/auth/me/passkeys/options', {}, LH);
r = await bob('POST', '/api/auth/me/passkeys', { response: bobAuthn.create(r.data.options, ORIGIN), name: 'bob key' }, LH);
ok(r.status === 201, 'bob registers a passkey');
const p3 = client();
r = await p3('POST', '/api/auth/login', { username: 'alice', password: USER_PW });
r = await p3('POST', '/api/auth/passkey/options', { ticket: r.data.ticket }, LH);
const bobAssert = bobAuthn.get({ ...r.data.options, allowCredentials: [] }, ORIGIN);
ok((await p3('POST', '/api/auth/passkey/verify', { response: bobAssert, ticket: r.data.ticket }, LH)).status === 401, 'another user\'s passkey cannot finish alice\'s sign-in');
// wrong RP ID in the assertion
r = await client()('POST', '/api/auth/passkey/options', {}, LH);
ok((await client()('POST', '/api/auth/passkey/verify', { response: authn.get(r.data.options, ORIGIN, { rpId: 'evil.example' }) }, LH)).status === 401, 'assertion for another RP ID refused');
// Remove passkey (needs sudo when session is old)
db.prepare('UPDATE sessions SET created_at = created_at - 3600000, reauth_at = NULL').run();
ok((await alice('DELETE', `/api/auth/me/passkeys/${pkId}`)).data.needPassword === true, 'removing a passkey needs the password on an old session');
ok((await alice('DELETE', `/api/auth/me/passkeys/${pkId}`, { password: USER_PW })).status === 403, 'password alone not enough with two-step on');
r = await alice('POST', '/api/auth/me/reauth/passkey/options', {}, LH);
ok(r.status === 200 && r.data.options.userVerification === 'required', 'passkey confirmation options (UV required)');
ok((await alice('POST', '/api/auth/me/reauth/passkey', { response: authn.get(r.data.options, ORIGIN, { uv: false }) }, LH)).status === 401, 'passkey confirmation without UV refused');
r = await alice('POST', '/api/auth/me/reauth/passkey/options', {}, LH);
ok((await alice('POST', '/api/auth/me/reauth/passkey', { response: authn.get(r.data.options, ORIGIN) }, LH)).status === 200, 'confirmed with a passkey');
r = await alice('DELETE', `/api/auth/me/passkeys/${pkId}`);
ok(r.status === 200 && r.data.user.passkeys === 0, 'passkey removed');
r = await client()('POST', '/api/auth/passkey/options', {}, LH);
ok((await client()('POST', '/api/auth/passkey/verify', { response: authn.get(r.data.options, ORIGIN) }, LH)).status === 401, 'removed passkey no longer signs in');

// ---- Turning TOTP off with only a passkey left keeps 2FA; turning all off drops recovery codes ----
r = await alice('POST', '/api/auth/me/totp/disable', { password: USER_PW });
ok(r.status === 200 && r.data.user.mfaEnabled === false && r.data.user.recoveryCodesLeft === 0, 'all factors off → recovery codes dropped');

// ---- Review fixes: originals for non-owners, zip entry names ----
{
  const withExif = await testJpeg({ IFD0: { Make: 'TestCam', Model: 'Secret' } });
  ok(withExif.includes(Buffer.from('TestCam')), 'test photo carries EXIF');
  const f2 = new FormData();
  f2.append('name', 'x\\..\\..\\Startup\\evil.jpg'); f2.append('file', new Blob([withExif]), 'evil.jpg');
  const u2 = await alice('POST', '/api/photos/upload', f2);
  ok(u2.status === 201, 'upload photo with EXIF and a hostile name');
  const pid = u2.data.photo.id;
  const al = (await alice('POST', '/api/albums', { title: 'Members', photoIds: [pid] })).data.album;
  const bobUid = (await admin('GET', '/api/admin/users')).data.users.find((u) => u.username === 'bob').id;
  await alice('PUT', `/api/albums/${al.id}/members`, { members: [{ userId: bobUid, role: 'viewer' }] });
  await alice('PUT', `/api/photos/${pid}/edits`, { edits: { rotate: 90 } });
  const bobS = bob; // still signed in from the passkey section
  ok((await bobS('GET', '/api/auth/me')).status === 200, 'bob session active');
  // One shared library: every signed-in user can edit library photos, so an album "viewer"
  // role doesn't limit them; they get what the uploader gets. Outsiders (public links) don't, below.
  ok((await bobS('GET', `/api/photos/${pid}/img/base`)).status === 200, 'library member can fetch the unedited base image');
  ok((await alice('GET', `/api/photos/${pid}/img/base`)).status === 200, 'uploader can too');
  let orig = await fetch(`${BASE}/api/photos/${pid}/original`, { headers: { cookie: [...bobS.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  let buf = Buffer.from(await orig.arrayBuffer());
  ok(orig.status === 200 && buf.includes(Buffer.from('TestCam')), 'library member gets the untouched original');
  orig = await fetch(`${BASE}/api/photos/${pid}/original`, { headers: { cookie: [...alice.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  buf = Buffer.from(await orig.arrayBuffer());
  ok(buf.includes(Buffer.from('TestCam')), 'owner gets the untouched original');
  // public share with location hidden
  r = await alice('PUT', `/api/albums/${al.id}/sharing`, { visibility: 'link', allowDownload: true, shareMeta: { location: false, filename: true } });
  const tk = r.data.album.shareToken;
  orig = await fetch(`${BASE}/api/public/albums/${tk}/photos/${pid}/original`);
  buf = Buffer.from(await orig.arrayBuffer());
  ok(orig.status === 200 && !buf.includes(Buffer.from('TestCam')) && orig.headers.get('content-type') === 'image/jpeg', 'public original with hidden location is stripped (M5)');
  const meta = await sharp(buf).metadata();
  ok(meta.width < meta.height, `public original has the edits (rotated ${meta.width}x${meta.height})`);
  // zip entry names
  const z = await fetch(`${BASE}/api/public/albums/${tk}/zip`);
  const zb = Buffer.from(await z.arrayBuffer());
  ok(z.status === 200 && !zb.includes(Buffer.from('../')) && !zb.includes(Buffer.from('..\\')), 'zip has no traversing entry names (L2)');
}

// ---- Admin password reset revokes app passwords and API keys (L4) ----
const aliceId = (await admin('GET', '/api/admin/users')).data.users.find((u) => u.username === 'alice').id;
await admin('PATCH', `/api/admin/users/${aliceId}`, { password: rnd() });
ok((await dav('alice', appPw)).status === 401, 'admin reset revoked the app password');
ok((await fetch(`${BASE}/api/photos`, { headers: { Authorization: `Bearer ${key}` } })).status === 401, 'admin reset revoked the API key');

// ---- Reverse proxy: trusted from Admin → Security, Secure cookies and HSTS follow HTTPS ----
{
  const PROXIED = { 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': 'https' };
  await admin('POST', '/api/admin/users', { username: 'carol', password: USER_PW });
  const login = (headers = {}) => fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'X-WebPhoto': '1', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ username: 'carol', password: USER_PW }) });
  const sessionCookie = (res) => res.headers.getSetCookie().find((c) => c.startsWith('wp_session='));
  let res = await login();
  ok(res.status === 200 && !/;\s*secure/i.test(sessionCookie(res)), 'plain HTTP sign-in: session cookie not Secure');
  ok(!(await fetch(`${BASE}/healthz`)).headers.get('strict-transport-security'), 'no HSTS over plain HTTP');
  res = await login(PROXIED);
  ok(!/;\s*secure/i.test(sessionCookie(res)), 'untrusted proxy can\'t claim HTTPS');
  ok(!(await fetch(`${BASE}/healthz`, { headers: PROXIED })).headers.get('strict-transport-security'), 'untrusted proxy gets no HSTS');

  r = await admin('GET', '/api/admin/security', undefined, { headers: PROXIED });
  const peer = r.data.network.proxy.detected?.ip;
  ok(peer && r.data.network.yourIp !== '203.0.113.9' && r.data.network.protocol === 'http' && r.data.network.proxy.source === 'off', 'untrusted proxy detected, its headers ignored');
  for (const bad of ['1', 'true', '0.0.0.0/0', 'not-an-ip']) ok((await admin('PUT', '/api/admin/security/proxy', { trusted: bad })).status === 400, `refuses to trust "${bad}"`);
  r = await admin('PUT', '/api/admin/security/proxy', { trusted: peer });
  ok(r.status === 200 && r.data.proxy.source === 'admin' && r.data.proxy.trusted[0] === peer, 'proxy trusted from the admin screen');
  r = await admin('GET', '/api/admin/security', undefined, { headers: PROXIED });
  ok(r.data.network.yourIp === '203.0.113.9' && r.data.network.protocol === 'https' && r.data.network.cookieSecure === true, 'trusted proxy: real client IP and HTTPS, no restart');
  res = await login(PROXIED);
  ok(/;\s*secure/i.test(sessionCookie(res)), 'HTTPS via trusted proxy: session cookie Secure');
  ok(/max-age=\d+/.test((await fetch(`${BASE}/healthz`, { headers: PROXIED })).headers.get('strict-transport-security') || ''), 'HTTPS via trusted proxy: HSTS sent');
  res = await login();
  ok(!/;\s*secure/i.test(sessionCookie(res)), 'plain HTTP still works alongside (cookie not Secure)');
  ok(db.prepare("SELECT value FROM settings WHERE key = 'trust_proxy'").get()?.value === peer, 'setting stored (survives restarts)');
  ok((await admin('GET', '/api/admin/audit')).data.entries.some((e) => e.action === 'trust_proxy'), 'trusting a proxy is audited');
  r = await admin('PUT', '/api/admin/security/proxy', { trusted: '' });
  ok(r.status === 200 && r.data.proxy.source === 'off', 'stop trusting');
  r = await admin('GET', '/api/admin/security', undefined, { headers: PROXIED });
  ok(r.data.network.yourIp !== '203.0.113.9' && r.data.network.protocol === 'http', 'headers ignored again after stop trusting');
  ok((await bob('PUT', '/api/admin/security/proxy', { trusted: peer })).status === 403, 'non-admin can\'t change trusted proxies');
}

// ---- Themes ----
{
  const dana = client();
  await admin('POST', '/api/admin/users', { username: 'dana', password: USER_PW });
  await dana('POST', '/api/auth/login', { username: 'dana', password: USER_PW });
  const danaKey = (await dana('POST', '/api/keys', { name: 'script', scope: 'full' })).data.key;
  const dk = client({ Authorization: `Bearer ${danaKey}` });
  const look = async () => (await (await fetch(`${BASE}/explore`)).text()).match(/<html[^>]*data-look="(\w+)"/)?.[1] || 'classic';
  ok(await look() === 'classic', 'themes: Classic is the out-of-the-box default (no theme stylesheet)');
  ok((await dana('PUT', '/api/admin/appearance', { defaultTheme: 'gallery' })).status === 403, 'themes: non-admin can\'t set the site default');
  ok((await admin('PUT', '/api/admin/appearance', { defaultTheme: 'nope' })).status === 400, 'themes: unknown default refused');
  r = await admin('PUT', '/api/admin/appearance', { defaultTheme: 'gallery' });
  ok(r.status === 200 && await look() === 'gallery', 'themes: visitors get the site default in the page HTML');
  ok((await fetch(`${BASE}/api/auth/status`).then((x) => x.json())).defaultTheme === 'gallery', 'themes: status reports the default');
  ok((await dana('PUT', '/api/auth/me/theme', { theme: '../x' })).status === 400, 'themes: unknown theme refused');
  r = await dana('PUT', '/api/auth/me/theme', { theme: 'lumen' });
  ok(r.status === 200 && r.data.user.theme === 'lumen' && (await dana('GET', '/api/auth/me')).data.user.theme === 'lumen', 'themes: own theme saved to the account');
  ok(danaKey && (await dk('PUT', '/api/auth/me/theme', { theme: 'darkroom' }, { noCookies: true })).status === 403, 'themes: API keys can\'t change the theme');
  r = await dana('PUT', '/api/auth/me/theme', { theme: null });
  ok(r.status === 200 && r.data.user.theme === null, 'themes: back to the site default');
  await admin('PUT', '/api/admin/appearance', { defaultTheme: 'classic' });
  ok((await fetch(`${BASE}/css/themes/darkroom.css`)).status === 200, 'themes: stylesheets served');
}

// ---- Album photo order: oldest first unless arranged by hand ----
{
  const olive = client();
  await admin('POST', '/api/admin/users', { username: 'olive', password: USER_PW });
  await olive('POST', '/api/auth/login', { username: 'olive', password: USER_PW });
  const ids = [];
  for (const [i, day] of ['2021:05:03', '2019:01:02', '2020:03:04'].entries()) {
    const buf = await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 10 + i * 70, g: 60, b: 200 - i * 50 } } })
      .withExif({ IFD2: { DateTimeOriginal: `${day} 12:00:00` } }).jpeg().toBuffer();
    const f = new FormData(); f.append('name', `order${i}.jpg`); f.append('file', new Blob([buf]), `order${i}.jpg`);
    ids.push((await olive('POST', '/api/photos/upload', f)).data.photo.id);
  }
  const [y2021, y2019, y2020] = ids;
  const al = (await olive('POST', '/api/albums', { title: 'Order', photoIds: ids })).data.album;
  const tk = (await olive('PUT', `/api/albums/${al.id}/sharing`, { visibility: 'link' })).data.album.shareToken;
  const order = async () => (await olive('GET', `/api/albums/${al.id}`)).data.photos.map((p) => p.id).join();
  const pubOrder = async () => (await (await fetch(`${BASE}/api/public/albums/${tk}`)).json()).photos.map((p) => p.id).join();
  ok(await order() === [y2019, y2020, y2021].join(), 'album order: oldest first by default');
  ok(await pubOrder() === [y2019, y2020, y2021].join(), 'album order: shared link oldest first by default');
  ok((await olive('GET', `/api/albums/${al.id}`)).data.album.cover?.id === y2019, 'album order: automatic cover is the first (oldest) photo');
  await olive('PUT', `/api/albums/${al.id}/order`, { ids: [y2020, y2021, y2019] });
  ok(await order() === [y2020, y2021, y2019].join() && await pubOrder() === [y2020, y2021, y2019].join(), 'album order: custom order kept');
  await olive('DELETE', `/api/albums/${al.id}/order`);
  ok(await order() === [y2019, y2020, y2021].join(), 'album order: back to oldest first');
}

// ---- Cover framing (pan and zoom) ----
{
  const cf = client();
  await cf('POST', '/api/auth/login', { username: 'olive', password: USER_PW });
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const f = new FormData(); f.append('name', `cf${i}.jpg`); f.append('file', new Blob([await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 30 + i * 150, g: 90, b: 20 } } }).jpeg().toBuffer()]), `cf${i}.jpg`);
    ids.push((await cf('POST', '/api/photos/upload', f)).data.photo.id);
  }
  const al = (await cf('POST', '/api/albums', { title: 'Framing', photoIds: ids })).data.album;
  const tk = (await cf('PUT', `/api/albums/${al.id}/sharing`, { visibility: 'public' })).data.album.shareToken;
  const get = async () => (await cf('GET', `/api/albums/${al.id}`)).data.album;
  ok(al.coverFrame === null, 'cover framing: none on a new album');
  for (const bad of [{ x: 1.2, y: 0.5, zoom: 1 }, { x: 0.5, y: -0.1, zoom: 1 }, { x: 0.5, y: 0.5, zoom: 0.5 }, { x: 0.5, y: 0.5, zoom: 9 }, { x: '0.5', y: 0.5, zoom: 1 }, 'big', { x: 0.5, y: 0.5 }]) {
    ok((await cf('PATCH', `/api/albums/${al.id}`, { coverFrame: bad })).status === 400, `cover framing: rejects ${JSON.stringify(bad)}`);
  }
  // Framing the automatic (first-photo) cover works too.
  const auto = (await get()).cover.id;
  let r = await cf('PATCH', `/api/albums/${al.id}`, { coverFrame: { x: 0.2, y: 0.7, zoom: 2, photoId: auto } });
  ok(r.status === 200 && r.data.album.coverFrame?.zoom === 2 && r.data.album.coverFrame.x === 0.2, 'cover framing: saved on the automatic cover');
  const other = ids.find((id) => id !== auto);
  ok((await cf('PATCH', `/api/albums/${al.id}`, { coverFrame: { x: 0.5, y: 0.5, zoom: 2, photoId: other } })).status === 409, 'cover framing: refused for a photo that is not the cover');
  const pub = (await (await fetch(`${BASE}/api/public/albums/${tk}`)).json()).album;
  const ex = (await (await fetch(`${BASE}/api/public/explore`)).json()).albums.find((a) => a.id === al.id);
  ok(pub.coverFrame?.y === 0.7 && ex?.coverFrame?.zoom === 2, 'cover framing: in shared and explore JSON');
  r = await cf('PATCH', `/api/albums/${al.id}`, { coverPhotoId: other });
  ok(r.data.album.cover.id === other && r.data.album.coverFrame === null, 'cover framing: a new cover starts unframed');
  r = await cf('PATCH', `/api/albums/${al.id}`, { coverPhotoId: auto });
  ok(r.data.album.coverFrame === null, 'cover framing: old framing does not come back with the old photo');
  r = await cf('PATCH', `/api/albums/${al.id}`, { coverFrame: { x: 0.9, y: 0.1, zoom: 1.5 } });
  ok(r.data.album.coverFrame?.x === 0.9, 'cover framing: saved on a chosen cover');
  r = await cf('PATCH', `/api/albums/${al.id}`, { title: 'Framing 2' });
  ok(r.data.album.coverFrame?.x === 0.9, 'cover framing: kept when editing other fields');
  r = await cf('PATCH', `/api/albums/${al.id}`, { coverFrame: null });
  ok(r.data.album.coverFrame === null, 'cover framing: reset');
}

// ---- Misc hardening ----
ok((await admin('GET', '/api/admin/audit?limit=-1')).data.entries.length <= 500, 'audit limit clamped');
r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
ok(r.status === 403, 'CSRF header still required');
ok((await fetch(`${BASE}/vendor/webauthn/index.js`)).status === 200, 'webauthn browser library served');

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
if (fails) console.log(serverLog.split('\n').filter((l) => /error|warn/i.test(l)).slice(0, 20).join('\n'));
process.exit(fails ? 1 : 0);
