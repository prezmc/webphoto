import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { db, now } from './db.js';

export const SESSION_COOKIE = 'wp_session';
const DAY = 86400000;
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-password', 12);

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const hashPassword = (p) => bcrypt.hash(p, 12);
export const verifyPassword = (p, hash) => bcrypt.compare(String(p ?? ''), hash || DUMMY_HASH);

export function validatePassword(p) {
  if (typeof p !== 'string' || p.length < 8) return 'Password must be at least 8 characters';
  if (p.length > 200) return 'Password is too long';
  return null;
}
export function validateUsername(u) {
  if (typeof u !== 'string' || !/^[a-zA-Z0-9._-]{2,32}$/.test(u)) return 'Username must be 2–32 characters: letters, numbers, . _ -';
  return null;
}

export const publicUser = (u) => ({
  id: u.id,
  username: u.username,
  displayName: u.display_name,
  role: u.role,
  totpEnabled: !!u.totp_enabled,
});

export function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  db.prepare(
    'INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(sha256(token), userId, t, t, t + config.sessionDays * DAY, req.ip, (req.get('user-agent') || '').slice(0, 300));
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(t, userId);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: config.sessionDays * DAY,
    path: '/',
  });
}

export function destroySession(req, res) {
  if (req.sessionId) db.prepare('DELETE FROM sessions WHERE id = ?').run(req.sessionId);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

// API keys: "Authorization: Bearer wpk_…" (or X-API-Key). Keys act as their user, but
// never reach admin, account/security settings or the locked folder; 'read' keys can't change anything.
export const API_KEY_PREFIX = 'wpk_';
const API_KEY_BLOCKED = [/^\/api\/admin\b/, /^\/api\/auth\/(?!status$|me$)/, /^\/api\/locked\b/, /^\/api\/keys\b/];
const READ_POSTS = [/^\/api\/photos\/(zip|summaries|exists)$/, /^\/api\/albums\/[^/]+\/zip$/];
function loadApiKey(req, res, next) {
  const auth = req.get('authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.get('x-api-key') || '').trim();
  if (!key.startsWith(API_KEY_PREFIX)) return next();
  const row = db.prepare(`SELECT k.id AS kid, k.scope, k.expires_at AS kexp, k.last_used_at AS kused, u.* FROM api_keys k
    JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`).get(sha256(key));
  if (!row || row.disabled || (row.kexp && row.kexp < now())) return res.status(401).json({ error: 'Invalid or expired API key' });
  const path = req.originalUrl.split('?')[0];
  if (API_KEY_BLOCKED.some((re) => re.test(path))) return res.status(403).json({ error: 'API keys cannot use this endpoint' });
  if (row.scope !== 'full' && !['GET', 'HEAD'].includes(req.method) && !READ_POSTS.some((re) => re.test(path))) {
    return res.status(403).json({ error: 'This API key is read-only' });
  }
  if (now() - (row.kused || 0) > 60000) db.prepare('UPDATE api_keys SET last_used_at = ?, last_ip = ? WHERE id = ?').run(now(), req.ip, row.kid);
  req.user = publicUser(row);
  Object.defineProperty(req.user, 'unlocked', { value: false, enumerable: false });
  req.apiKey = { id: row.kid, scope: row.scope };
  next();
}

export function loadUser(req, res, next) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return loadApiKey(req, res, next);
  const row = db
    .prepare('SELECT s.id AS sid, s.last_seen_at, s.expires_at, s.unlocked_until, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?')
    .get(sha256(token));
  if (!row || row.expires_at < now() || row.disabled) return next();
  // Sliding expiry, written at most every 5 minutes.
  if (now() - row.last_seen_at > 5 * 60000) {
    db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(now(), now() + config.sessionDays * DAY, row.sid);
  }
  req.user = publicUser(row);
  // Locked folder: unlocked per session, for a few minutes after entering the PIN.
  Object.defineProperty(req.user, 'unlocked', { value: !!row.unlocked_until && row.unlocked_until > now(), enumerable: false });
  req.sessionId = row.sid;
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in' });
  next();
}
export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' });
  next();
}

// CSRF: state-changing API calls must carry a custom header, which browsers
// will not send cross-site without a CORS preflight (which we never grant).
// Download endpoints that use plain form POSTs are read-only and exempt.
const CSRF_EXEMPT = [/^\/photos\/zip$/, /^\/albums\/[^/]+\/zip$/];
export function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // Bearer keys are never sent by browsers on their own, so they need no CSRF header.
  if (req.apiKey) return next();
  if (CSRF_EXEMPT.some((re) => re.test(req.path))) return next();
  if (req.get('x-webphoto') !== '1') return res.status(403).json({ error: 'Request blocked (missing CSRF header)' });
  next();
}

// ---- TOTP (RFC 6238) ------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = ((val << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  let bits = 0, val = 0;
  const out = [];
  for (const c of s.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    val = ((val << 5) | B32.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(key, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[19] & 15;
  const code = (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6;
  return String(code).padStart(6, '0');
}
export const newTotpSecret = () => b32encode(crypto.randomBytes(20));
export function verifyTotp(secret, code) {
  code = String(code ?? '').replace(/\s/g, '');
  if (!secret || !/^\d{6}$/.test(code)) return false;
  const key = b32decode(secret);
  const step = Math.floor(Date.now() / 30000);
  for (let i = -1; i <= 1; i++) {
    if (crypto.timingSafeEqual(Buffer.from(hotp(key, step + i)), Buffer.from(code))) return true;
  }
  return false;
}

export function hmac(value) {
  return crypto.createHmac('sha256', config.secret).update(value).digest('base64url');
}
export function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
