// Per-account brute-force protection with exponential backoff.
//
// Each guessable secret (password, TOTP, recovery code, locked-folder PIN, share
// password, app password, API key) has a "scope". Failures are counted twice:
//   - per source + account: the source is a signed device cookie this browser got from
//     an earlier successful sign-in to that account, else the client IP. A few free
//     tries, then the wait doubles with every failure.
//   - per account, across all *untrusted* sources: catches attacks spread over many
//     IPs. Browsers holding a device cookie for the account skip this check, so an
//     attacker can't lock the real user out just by failing on purpose (OWASP
//     "device cookies"). Scopes whose secret is long and random skip it altogether.
// A success clears the source's counter. Counters live in SQLite so they survive a
// restart and admins can see (and lift) blocks under Admin → Security.
import crypto from 'node:crypto';
import { config } from './config.js';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { db, now, audit } from './db.js';
import { secureFor } from './proxy.js';

db.exec(`CREATE TABLE IF NOT EXISTS auth_throttle (
  scope TEXT NOT NULL,
  account TEXT NOT NULL,
  source TEXT NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, account, source)
);
CREATE INDEX IF NOT EXISTS idx_auth_throttle_last ON auth_throttle(last_at);`);

const MIN = 60000;
// free: failures allowed before backing off; base: first wait (ms); max: longest wait;
// accountFree: failures from untrusted sources across the account before it backs off (0 = off);
// trustDevice: a device cookie for the account counts as its own source and skips the account check.
const SCOPES = {
  login: { free: 5, base: 15000, max: 15 * MIN, accountFree: 30, accountMax: 60 * MIN, trustDevice: true, label: 'Password' },
  mfa: { free: 5, base: 30000, max: 30 * MIN, accountFree: 20, accountMax: 60 * MIN, trustDevice: true, label: 'Two-step code' },
  passkey: { free: 10, base: 15000, max: 15 * MIN, accountFree: 0, trustDevice: false, label: 'Passkey' },
  pin: { free: 5, base: 30000, max: 60 * MIN, accountFree: 10, accountMax: 4 * 60 * MIN, trustDevice: false, label: 'Locked-folder PIN' },
  share: { free: 10, base: 15000, max: 30 * MIN, accountFree: 50, accountMax: 60 * MIN, trustDevice: false, label: 'Share password' },
  dav: { free: 10, base: 15000, max: 15 * MIN, accountFree: 0, trustDevice: false, label: 'WebDAV app password' },
  apikey: { free: 10, base: 15000, max: 15 * MIN, accountFree: 0, trustDevice: false, label: 'API key' },
};
const ACCOUNT_SOURCE = '*'; // row that counts untrusted failures across all sources
const FORGET_AFTER = 24 * 60 * MIN;

// ---- Device cookies ---------------------------------------------------------
export const DEVICE_COOKIE = 'wp_dev';
// The signature covers the account's device epoch, which a password change or an admin reset bumps,
// so old device cookies stop counting as trusted.
const epochOf = (account) => db.prepare('SELECT device_epoch FROM users WHERE username = ?').get(String(account))?.device_epoch || 0;
const sign = (v, account) => crypto.createHmac('sha256', config.secret).update(`device:${v}:${epochOf(account)}`).digest('base64url');
export const bumpDeviceEpoch = (userId) => db.prepare('UPDATE users SET device_epoch = device_epoch + 1 WHERE id = ?').run(userId);

/** The browser's device id if it carries a valid device cookie for this account, else null. */
export function trustedDevice(req, account) {
  const raw = req.cookies?.[DEVICE_COOKIE];
  if (!raw || account == null) return null;
  for (const entry of String(raw).split('~').slice(0, 10)) {
    const [acct, id, sig] = entry.split('.');
    if (acct === hashAccount(account) && id && sig && safeEq(sig, sign(`${acct}.${id}`, account))) return id;
  }
  return null;
}
/** After a successful sign-in: remember this browser for the account (up to 10 accounts per browser). */
export function rememberDevice(req, res, account) {
  if (trustedDevice(req, account)) return;
  const acct = hashAccount(account);
  const id = crypto.randomBytes(12).toString('base64url');
  const others = String(req.cookies?.[DEVICE_COOKIE] || '').split('~').filter((e) => e && !e.startsWith(`${acct}.`)).slice(-9);
  res.cookie(DEVICE_COOKIE, [...others, `${acct}.${id}.${sign(`${acct}.${id}`, account)}`].join('~'), {
    httpOnly: true, sameSite: 'lax', secure: secureFor(req), maxAge: 400 * 86400000, path: '/api',
  });
}
const hashAccount = (a) => crypto.createHmac('sha256', config.secret).update(`acct:${String(a).toLowerCase()}`).digest('base64url').slice(0, 16);
function safeEq(a, b) {
  const A = Buffer.from(a), B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// ---- Counters ---------------------------------------------------------------
const norm = (account) => String(account ?? '').toLowerCase().slice(0, 128);
function sourceOf(req, scope, account) {
  const s = SCOPES[scope];
  const dev = s.trustDevice ? trustedDevice(req, account) : null;
  return dev ? `device:${dev}` : `ip:${req.ip || 'unknown'}`;
}
const getRow = db.prepare('SELECT * FROM auth_throttle WHERE scope = ? AND account = ? AND source = ?');
const wait = (fails, free, base, max) => (fails < free ? 0 : Math.min(max, base * 2 ** (fails - free)));

/**
 * Check before verifying a secret. Returns null when the attempt may go ahead,
 * or { retryAfter (seconds), message } when this source (or the account) is in backoff.
 */
export function checkThrottle(req, scope, account) {
  const acct = norm(account);
  const src = sourceOf(req, scope, account);
  const t = now();
  const own = getRow.get(scope, acct, src);
  let until = own && t - own.last_at < FORGET_AFTER ? own.locked_until : 0;
  if (SCOPES[scope].accountFree && !src.startsWith('device:')) {
    const all = getRow.get(scope, acct, ACCOUNT_SOURCE);
    if (all && t - all.last_at < FORGET_AFTER) until = Math.max(until, all.locked_until);
  }
  if (until > t) {
    const retryAfter = Math.ceil((until - t) / 1000);
    return { retryAfter, message: `Too many failed attempts. Try again in ${fmtWait(retryAfter)}.` };
  }
  return null;
}

/** Record a failed attempt; returns the new block (as checkThrottle) if this failure started one. */
export function recordFailure(req, scope, account, { silent = false } = {}) {
  const s = SCOPES[scope];
  const acct = norm(account);
  const src = sourceOf(req, scope, account);
  const bump = (source, free, max) => {
    const t = now();
    const row = getRow.get(scope, acct, source);
    const fails = row && t - row.last_at < FORGET_AFTER ? row.fails + 1 : 1;
    const until = fails >= free ? t + wait(fails, free, s.base, max) : 0;
    db.prepare(`INSERT INTO auth_throttle (scope, account, source, fails, first_at, last_at, locked_until) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, account, source) DO UPDATE SET fails = excluded.fails, last_at = excluded.last_at, locked_until = excluded.locked_until,
      first_at = CASE WHEN excluded.fails = 1 THEN excluded.first_at ELSE first_at END`).run(scope, acct, source, fails, t, t, until);
    return { fails, until };
  };
  const own = bump(src, s.free, s.max);
  let blocked = own.until > now() ? own : null;
  if (s.accountFree && !src.startsWith('device:')) {
    const all = bump(ACCOUNT_SOURCE, s.accountFree, s.accountMax || s.max);
    if (all.until > now() && (!blocked || all.until > blocked.until)) blocked = { ...all, account: true };
  }
  if (blocked && !silent) {
    const secs = Math.ceil((blocked.until - now()) / 1000);
    audit(req, 'auth_blocked', `${s.label} · ${acct || '—'} · ${blocked.account ? 'whole account (untrusted devices)' : src} · ${blocked.fails} failures · ${fmtWait(secs)}`);
    return { retryAfter: secs, message: `Too many failed attempts. Try again in ${fmtWait(secs)}.` };
  }
  return null;
}

/** A correct secret: forget this source's failures (the account-wide counter decays on its own). */
export function recordSuccess(req, scope, account) {
  db.prepare('DELETE FROM auth_throttle WHERE scope = ? AND account = ? AND source = ?').run(scope, norm(account), sourceOf(req, scope, account));
}

/**
 * For secrets checked with an async compare (bcrypt): counts the attempt as failed *before*
 * the compare, so parallel requests can't all slip through the check while the first is
 * still running. Call .ok() on a match (undoes it) or .fail(...) to throw.
 */
export function beginAttempt(req, res, scope, account) {
  throttleOrThrow(req, res, scope, account);
  const s = SCOPES[scope];
  const acct = norm(account);
  const src = sourceOf(req, scope, account);
  recordFailure(req, scope, account, { silent: true });
  return {
    ok() {
      db.prepare('DELETE FROM auth_throttle WHERE scope = ? AND account = ? AND source = ?').run(scope, acct, src);
      if (s.accountFree && !src.startsWith('device:')) {
        db.prepare(`UPDATE auth_throttle SET fails = MAX(0, fails - 1), locked_until = CASE WHEN fails - 1 < ? THEN 0 ELSE locked_until END
          WHERE scope = ? AND account = ? AND source = ?`).run(s.accountFree, scope, acct, ACCOUNT_SOURCE);
      }
    },
    fail(status, message, extra) {
      const b = checkThrottle(req, scope, account);
      if (b) {
        audit(req, 'auth_blocked', `${s.label} · ${acct || '—'} · ${src} · ${fmtWait(b.retryAfter)}`);
        res.set('Retry-After', String(b.retryAfter));
        throw Object.assign(new Error(b.message), { status: 429, extra: { ...extra, retryAfter: b.retryAfter } });
      }
      throw Object.assign(new Error(message), { status, extra });
    },
  };
}

/** Express helper: throw 429 with Retry-After when blocked. */
export function throttleOrThrow(req, res, scope, account) {
  const b = checkThrottle(req, scope, account);
  if (b) {
    res.set('Retry-After', String(b.retryAfter));
    throw Object.assign(new Error(b.message), { status: 429, extra: { retryAfter: b.retryAfter } });
  }
}
/** Record a failure and throw: 429 if that started a block, else the given status/message. */
export function failAndThrow(req, res, scope, account, status, message, extra) {
  const b = recordFailure(req, scope, account);
  if (b) {
    res.set('Retry-After', String(b.retryAfter));
    throw Object.assign(new Error(b.message), { status: 429, extra: { ...extra, retryAfter: b.retryAfter } });
  }
  throw Object.assign(new Error(message), { status, extra });
}

// ---- Per-IP backstops (express-rate-limit), resettable from Admin → Security ----
const ipStores = [];
export function ipLimiter(opts) {
  const store = new MemoryStore();
  ipStores.push(store);
  return rateLimit({ windowMs: 15 * MIN, standardHeaders: 'draft-7', legacyHeaders: false, store, ...opts });
}
export const resetIpLimits = () => { for (const s of ipStores) s.resetAll(); };

// ---- Admin view -------------------------------------------------------------
export function throttleEntries() {
  const t = now();
  return db.prepare('SELECT * FROM auth_throttle WHERE last_at > ? ORDER BY locked_until DESC, last_at DESC LIMIT 500').all(t - FORGET_AFTER)
    .map((r) => ({
      scope: r.scope, label: SCOPES[r.scope]?.label || r.scope, account: r.account,
      source: r.source === ACCOUNT_SOURCE ? 'all untrusted sources' : r.source,
      fails: r.fails, firstAt: r.first_at, lastAt: r.last_at,
      blockedUntil: r.locked_until > t ? r.locked_until : null,
      key: Buffer.from(JSON.stringify([r.scope, r.account, r.source])).toString('base64url'),
    }));
}
export function clearThrottle(key) {
  let parts;
  try { parts = JSON.parse(Buffer.from(String(key), 'base64url').toString()); } catch { return 0; }
  if (!Array.isArray(parts) || parts.length !== 3) return 0;
  return db.prepare('DELETE FROM auth_throttle WHERE scope = ? AND account = ? AND source = ?').run(...parts.map(String)).changes;
}
export function pruneThrottle() {
  db.prepare('DELETE FROM auth_throttle WHERE last_at < ? AND locked_until < ?').run(now() - FORGET_AFTER, now());
}

function fmtWait(s) {
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.ceil(s / 60);
  return m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.ceil(m / 60)} hour${m > 60 ? 's' : ''}`;
}
