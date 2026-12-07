import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { db, now, getSetting, audit } from './db.js';
import { rememberDevice, throttleOrThrow, failAndThrow, recordSuccess, checkThrottle, recordFailure, beginAttempt } from './throttle.js';
import { useRecoveryCode } from './mfa.js';
import { secureFor } from './proxy.js';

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

export const passkeyCount = (userId) => db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').get(userId).n;
/** Two-step sign-in is on when the account has an authenticator app or at least one passkey. */
export const mfaEnabled = (u) => !!u.totp_enabled || passkeyCount(u.id) > 0;
export const require2faPolicy = () => getSetting('require_2fa') === '1';

export const publicUser = (u) => {
  const passkeys = passkeyCount(u.id);
  const mfa = !!u.totp_enabled || passkeys > 0;
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    role: u.role,
    theme: u.theme || null,
    totpEnabled: !!u.totp_enabled,
    passkeys,
    mfaEnabled: mfa,
    recoveryCodesLeft: mfa ? db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(u.id).n : 0,
    // Administrators can require two-step sign-in; until it's set up the account can only reach its security settings.
    mfaSetupRequired: !mfa && require2faPolicy(),
  };
};

/** method: how the user proved who they are, e.g. 'password', 'password+totp', 'passkey'. */
export function createSession(req, res, userId, method = 'password') {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  // Never reuse a session id the browser already had (fixation); drop it.
  const old = req.cookies?.[SESSION_COOKIE];
  if (old) db.prepare('DELETE FROM sessions WHERE id = ?').run(sha256(old));
  db.prepare(
    'INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at, ip, user_agent, auth_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(sha256(token), userId, t, t, t + config.sessionDays * DAY, req.ip, (req.get('user-agent') || '').slice(0, 300), method);
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(t, userId);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureFor(req),
    maxAge: config.sessionDays * DAY,
    path: '/',
  });
  // Then remember this browser for the account (see throttle.js).
  const u = db.prepare('SELECT username FROM users WHERE id = ?').get(userId);
  if (u) rememberDevice(req, res, u.username);
}

export function destroySession(req, res) {
  if (req.sessionId) db.prepare('DELETE FROM sessions WHERE id = ?').run(req.sessionId);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

// API keys: "Authorization: Bearer wpk_…" (or X-API-Key). Keys act as their user, but
// never reach admin, account/security settings or the locked folder; 'read' keys can't change anything.
export const API_KEY_PREFIX = 'wpk_';
// (Express matches routes case-insensitively, so these must too; the routers also refuse keys themselves.)
const API_KEY_BLOCKED = [/^\/api\/+admin\b/i, /^\/api\/+auth\/+(?!status\/?$|me\/?$)/i, /^\/api\/+locked\b/i, /^\/api\/+keys\b/i];
// "Website plugin" keys may only list albums that are already shared by link or public (nothing else, no photos).
const SITES_ALLOWED = /^\/api\/+(albums|auth\/+me)\/?$/i;
const READ_POSTS = [/^\/api\/photos\/(zip|summaries|exists)$/i, /^\/api\/albums\/[^/]+\/zip$/i];
function loadApiKey(req, res, next) {
  const auth = req.get('authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.get('x-api-key') || '').trim();
  if (!key.startsWith(API_KEY_PREFIX)) return next();
  const blocked = checkThrottle(req, 'apikey', req.ip);
  if (blocked) return res.status(429).set('Retry-After', String(blocked.retryAfter)).json({ error: blocked.message });
  const row = db.prepare(`SELECT k.id AS kid, k.scope, k.expires_at AS kexp, k.last_used_at AS kused, u.* FROM api_keys k
    JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`).get(sha256(key));
  if (!row || row.disabled || (row.kexp && row.kexp < now())) {
    const b = recordFailure(req, 'apikey', req.ip);
    if (b) return res.status(429).set('Retry-After', String(b.retryAfter)).json({ error: b.message });
    return res.status(401).json({ error: 'Invalid or expired API key' });
  }
  if (!meetsMfaPolicy(row)) return res.status(403).json({ error: 'Your administrator requires two-step verification: sign in and set it up before using API keys', needMfaSetup: true });
  const path = req.originalUrl.split('?')[0];
  if (API_KEY_BLOCKED.some((re) => re.test(path))) return res.status(403).json({ error: 'API keys cannot use this endpoint' });
  if (row.scope === 'sites' && !(['GET', 'HEAD'].includes(req.method) && SITES_ALLOWED.test(path))) {
    return res.status(403).json({ error: 'This key can only list shared albums' });
  }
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
    .prepare('SELECT s.id AS sid, s.last_seen_at, s.expires_at, s.unlocked_until, s.created_at AS s_created, s.reauth_at AS s_reauth, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?')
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
  req.sessionCreatedAt = row.s_created;
  req.sessionReauthAt = row.s_reauth;
  next();
}

// Two-step policy: while an account that must use two-step sign-in hasn't set it up, its
// browser session only reaches sign-out and the endpoints that set up two-step sign-in.
const MFA_SETUP_PATHS = /^\/auth\/(status|me|logout|setup|login|login\/mfa|passkey\/(options|verify)|me\/totp\/(setup|enable)|me\/passkeys(\/options)?|me\/recovery-codes)\/?$/i;
export function mfaPolicyGuard(req, res, next) {
  if (!req.user?.mfaSetupRequired) return next();
  if (!req.apiKey && MFA_SETUP_PATHS.test(req.path)) return next();
  res.status(403).json({ error: 'Your administrator requires two-step verification. Set it up in Settings to continue.', needMfaSetup: true });
}
/** For API keys and WebDAV app passwords: false while the policy requires two-step sign-in the user hasn't set up. */
export const meetsMfaPolicy = (u) => !require2faPolicy() || mfaEnabled(u);

// Sensitive account changes (adding sign-in methods, app passwords, keys) need a sign-in or a
// confirmation within the last 15 minutes, so a stolen session cookie can't quietly add its own
// way back in. With two-step sign-in on, the confirmation needs the second step too:
// password + code (authenticator or recovery code), or a passkey (/me/reauth/passkey).
const RECENT_AUTH_MS = 15 * 60000;
export const markReauth = (req) => {
  if (req.sessionId) db.prepare('UPDATE sessions SET reauth_at = ? WHERE id = ?').run(now(), req.sessionId);
};
export async function requireRecentAuth(req, res) {
  if (req.apiKey) throw Object.assign(new Error('Not available to API keys'), { status: 403 });
  const last = Math.max(req.sessionCreatedAt || 0, req.sessionReauthAt || 0);
  if (now() - last < RECENT_AUTH_MS) return;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const mfa = mfaEnabled(u);
  const need = { needPassword: true, needCode: mfa && (!!u.totp_enabled || recoveryLeft(u.id) > 0), passkey: passkeyCount(u.id) > 0 && mfa };
  const { password, code } = req.body || {};
  if (mfa && !need.needCode) throw Object.assign(new Error('Confirm it’s you with your passkey'), { status: 403, extra: need });
  if (!password || (mfa && !code)) {
    throw Object.assign(new Error(mfa ? 'Confirm it’s you with your password and a code, or with a passkey' : 'Enter your password to continue'), { status: 403, extra: need });
  }
  const attempt = beginAttempt(req, res, 'login', u.username);
  if (!(await verifyPassword(password, u.password_hash))) {
    audit(req, 'reauth_failed');
    attempt.fail(403, 'Password is incorrect', need);
  }
  attempt.ok();
  if (mfa) {
    throttleOrThrow(req, res, 'mfa', u.username);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
    if (!checkCode(fresh, code)) {
      audit(req, 'reauth_failed', 'code');
      failAndThrow(req, res, 'mfa', u.username, 403, 'That code is not valid', need);
    }
    recordSuccess(req, 'mfa', u.username);
  }
  markReauth(req);
  req.sessionReauthAt = now();
}

/** An authenticator code (claimed atomically, never reused) or an unused recovery code. Returns 'totp' | 'recovery' | null. */
export function checkCode(u, code) {
  const c = String(code ?? '').trim();
  if (/^\d{6}$/.test(c.replace(/\s/g, ''))) {
    if (!u.totp_enabled) return null;
    const step = verifyTotp(u.totp_secret, c, u.totp_last_step);
    if (step === false) return null;
    const claimed = db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)').run(step, u.id, step).changes;
    return claimed ? 'totp' : null;
  }
  return useRecoveryCode(u.id, c) ? 'recovery' : null;
}
const recoveryLeft = (userId) => db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId).n;

/** Router guard: browser sessions only (admin, account security, locked folder, key management). */
export function noApiKeys(req, res, next) {
  if (req.apiKey) return res.status(403).json({ error: 'API keys cannot use this endpoint' });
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
/** Returns the matching time step (for replay protection), or false. Steps at or before lastStep are refused. */
export function verifyTotp(secret, code, lastStep = null) {
  code = String(code ?? '').replace(/\s/g, '');
  if (!secret || !/^\d{6}$/.test(code)) return false;
  const key = b32decode(secret);
  const step = Math.floor(Date.now() / 30000);
  let match = false;
  for (let i = -1; i <= 1; i++) {
    if (crypto.timingSafeEqual(Buffer.from(hotp(key, step + i)), Buffer.from(code)) && (lastStep == null || step + i > lastStep)) match = step + i;
  }
  return match;
}

export function hmac(value) {
  return crypto.createHmac('sha256', config.secret).update(value).digest('base64url');
}
export function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
