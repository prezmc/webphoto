import crypto from 'node:crypto';
import { Router } from 'express';
import QRCode from 'qrcode';
import { config } from '../config.js';
import { smartReady } from '../smart.js';
import { facesEnabled } from '../faces.js';
import { db, now, audit, auditFor, httpError } from '../db.js';
import {
  createSession, destroySession, hashPassword, verifyPassword, validatePassword, validateUsername,
  publicUser, requireAuth, noApiKeys, markReauth, newTotpSecret, verifyTotp, sha256, mfaEnabled, requireRecentAuth,
} from '../auth.js';
import { isTheme, defaultTheme } from '../themes.js';
import { throttleOrThrow, failAndThrow, recordSuccess, trustedDevice, ipLimiter, beginAttempt, bumpDeviceEpoch } from '../throttle.js';
import {
  newRecoveryCodes, useRecoveryCode, recoveryCodesLeft, ensureRecoveryCodes, dropRecoveryIfNoFactors,
  newTicket, getTicket, ticketFailed, consumeTicket,
  registrationOptions, verifyRegistration, authenticationOptions, verifyAuthentication, passkeyJson,
} from '../mfa.js';
import { LIB } from '../shared-library.js';

const r = Router();
// Per-IP backstop against guessing across many accounts. The main protection is the per-account
// backoff in throttle.js; a browser that has signed in to the account before skips this limit,
// so people sharing an IP (or a proxy without TRUST_PROXY) can't lock each other out.
const loginLimiter = ipLimiter({
  limit: 30,
  skipSuccessfulRequests: true,
  skip: (req) => {
    const account = req.body?.username || getTicket(req.body?.ticket)?.username || req.user?.username;
    return !!account && !!trustedDevice(req, account);
  },
  message: { error: 'Too many sign-in attempts from your network. Try again in a few minutes.' },
});

const userCount = () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role != 'library'").get().n;

r.get('/status', (req, res) => {
  res.json({ appName: config.appName, version: config.version, setupRequired: userCount() === 0, user: req.user || null, libraryId: req.user ? LIB : null, smartSearch: !!req.user && smartReady(), faces: !!req.user && facesEnabled, defaultTheme: defaultTheme() });
});

const loginUser = (req, res, u, method) => {
  createSession(req, res, u.id, method);
  req.user = publicUser(u);
  audit(req, 'login', `${u.username} (${method})`);
  res.json({ user: publicUser(u) });
};
const mfaMethods = (u) => ({
  totp: !!u.totp_enabled,
  passkey: !!db.prepare('SELECT 1 FROM passkeys WHERE user_id = ?').get(u.id),
  recovery: recoveryCodesLeft(u.id) > 0,
});

/** Checks a TOTP or recovery code for the user; returns the method name or null. */
function checkSecondFactor(u, { code, recoveryCode }) {
  if (recoveryCode) return useRecoveryCode(u.id, recoveryCode) ? 'recovery' : null;
  if (code && u.totp_enabled) {
    const step = verifyTotp(u.totp_secret, code, u.totp_last_step);
    if (step === false) return null;
    // Claim the step atomically, so two parallel requests can't both use one code.
    const claimed = db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)').run(step, u.id, step).changes;
    if (!claimed) return null;
    return 'totp';
  }
  return null;
}
function afterRecoveryUse(req, u) {
  const left = recoveryCodesLeft(u.id);
  auditFor(req, u.id, 'recovery_code_used', `${u.username}: ${left} left`);
}

r.post('/setup', loginLimiter, async (req, res) => {
  if (userCount() > 0) throw httpError(409, 'Setup has already been completed');
  const { username, password, displayName } = req.body || {};
  const err = validateUsername(username) || validatePassword(password);
  if (err) throw httpError(400, err);
  const hash = await hashPassword(password);
  // Check again after the (async) hashing, in one transaction, so two racing requests can't both create an admin.
  const info = db.transaction(() => {
    if (userCount() > 0) throw httpError(409, 'Setup has already been completed');
    return db.prepare('INSERT INTO users (username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(username, (displayName || username).slice(0, 80), hash, 'admin', now());
  })();
  createSession(req, res, info.lastInsertRowid);
  req.user = { id: Number(info.lastInsertRowid) };
  audit(req, 'setup', `Created admin ${username}`);
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid)) });
});

// Step 1: password. Accounts with two-step sign-in get { mfaRequired, ticket, methods } instead
// of a session, then finish with /login/mfa (code or recovery code) or /passkey/* (passkey).
// (Sending totp/recoveryCode along with the password still works, for scripts.)
r.post('/login', loginLimiter, async (req, res) => {
  const { username, password, totp, recoveryCode } = req.body || {};
  const name = String(username || '').slice(0, 64);
  const attempt = beginAttempt(req, res, 'login', name);
  const pre = db.prepare('SELECT password_hash FROM users WHERE username = ?').get(name);
  const ok = await verifyPassword(password, pre?.password_hash);
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(name); // re-read after the await
  if (!u || !ok || u.disabled) {
    audit(req, 'login_failed', name);
    attempt.fail(401, 'Incorrect username or password');
  }
  attempt.ok();
  if (!mfaEnabled(u)) return loginUser(req, res, u, 'password');
  if (totp || recoveryCode) {
    throttleOrThrow(req, res, 'mfa', u.username);
    const m = checkSecondFactor(u, { code: totp, recoveryCode });
    if (!m) {
      audit(req, 'login_failed_2fa', u.username);
      failAndThrow(req, res, 'mfa', u.username, 401, recoveryCode ? 'That recovery code is not valid or was already used' : 'Invalid authentication code', { mfaRequired: true });
    }
    recordSuccess(req, 'mfa', u.username);
    if (m === 'recovery') afterRecoveryUse(req, u);
    return loginUser(req, res, u, `password+${m}`);
  }
  res.json({ mfaRequired: true, ticket: newTicket(u), methods: mfaMethods(u) });
});

// Step 2: a code from the authenticator app, or a recovery code.
r.post('/login/mfa', loginLimiter, async (req, res) => {
  const tk = getTicket(req.body?.ticket);
  if (!tk) throw httpError(401, 'Your sign-in expired. Enter your password again.', { restart: true });
  throttleOrThrow(req, res, 'mfa', tk.username);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(tk.userId);
  if (!u || u.disabled) { consumeTicket(tk); throw httpError(401, 'Your sign-in expired. Enter your password again.', { restart: true }); }
  const m = checkSecondFactor(u, { code: req.body?.code, recoveryCode: req.body?.recoveryCode });
  if (!m) {
    ticketFailed(tk);
    auditFor(req, u.id, 'login_failed_2fa', u.username);
    failAndThrow(req, res, 'mfa', u.username, 401, req.body?.recoveryCode ? 'That recovery code is not valid or was already used' : 'That code is not valid. Check your device clock and try again.');
  }
  recordSuccess(req, 'mfa', u.username);
  consumeTicket(tk);
  if (m === 'recovery') afterRecoveryUse(req, u);
  loginUser(req, res, u, `password+${m}`);
});

// Passkey sign-in: without a ticket it's passwordless (any passkey for this site; it must verify
// the person with a fingerprint, face or device PIN); with a ticket it's the second step.
// Options are cheap to ask for but each holds a challenge for 5 minutes: count every request.
const optionsLimiter = ipLimiter({ limit: 60, message: { error: 'Too many passkey requests. Try again in a few minutes.' } });
r.post('/passkey/options', optionsLimiter, async (req, res) => {
  const ticket = req.body?.ticket ? getTicket(req.body.ticket) : null;
  if (req.body?.ticket && !ticket) throw httpError(401, 'Your sign-in expired. Enter your password again.', { restart: true });
  throttleOrThrow(req, res, 'passkey', req.ip);
  res.json({ options: await authenticationOptions(req, ticket) });
});
r.post('/passkey/verify', loginLimiter, async (req, res) => {
  const attempt = beginAttempt(req, res, 'passkey', req.ip);
  let result;
  try {
    result = await verifyAuthentication(req, req.body?.response);
  } catch (e) {
    auditFor(req, e.userId, 'login_failed_passkey', e.detail || e.message);
    attempt.fail(e.status || 401, e.message);
  }
  attempt.ok();
  const { user: u, passkey, ticketKey } = result;
  if (ticketKey) consumeTicket({ key: ticketKey });
  auditFor(req, u.id, 'passkey_used', passkey.name);
  loginUser(req, res, u, ticketKey ? 'password+passkey' : 'passkey');
});

r.post('/logout', (req, res) => {
  if (req.user) audit(req, 'logout');
  destroySession(req, res);
  res.json({ ok: true });
});

r.use(requireAuth);
r.get('/me', (req, res) => res.json({ user: req.user, ...(req.apiKey ? { apiKey: { scope: req.apiKey.scope } } : {}) }));
// Everything below changes the account or its sign-in methods: browser sessions only.
r.use(noApiKeys);


r.patch('/me', (req, res) => {
  const name = String(req.body?.displayName || '').trim().slice(0, 80);
  if (!name) throw httpError(400, 'Display name is required');
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, req.user.id);
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
});

// Interface theme for this account, on every device; null goes back to the site default.
r.put('/me/theme', (req, res) => {
  const t = req.body?.theme ?? null;
  if (t !== null && !isTheme(t)) throw httpError(400, 'Unknown theme');
  db.prepare('UPDATE users SET theme = ? WHERE id = ?').run(t, req.user.id);
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)), defaultTheme: defaultTheme() });
});

r.post('/me/password', loginLimiter, async (req, res) => {
  const { current, next } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const attempt = beginAttempt(req, res, 'login', u.username);
  if (!(await verifyPassword(current, u.password_hash))) attempt.fail(400, 'Current password is incorrect');
  attempt.ok();
  const err = validatePassword(next);
  if (err) throw httpError(400, err);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(u.id, req.sessionId);
  bumpDeviceEpoch(u.id);
  audit(req, 'password_changed');
  res.json({ ok: true });
});

// App passwords: per-device secrets for WebDAV phone backup (shown once, stored hashed).
r.get('/me/app-passwords', (req, res) => {
  const rows = db.prepare('SELECT id, name, created_at, last_used_at, last_ip FROM app_passwords WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ appPasswords: rows.map((x) => ({ id: x.id, name: x.name, createdAt: x.created_at, lastUsedAt: x.last_used_at, lastIp: x.last_ip })) });
});
r.post('/me/app-passwords', async (req, res) => {
  await requireRecentAuth(req, res);
  const name = String(req.body?.name || '').trim().slice(0, 60) || 'Phone';
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO app_passwords (user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(req.user.id, name, sha256(token), now());
  audit(req, 'app_password_created', name);
  res.status(201).json({ name, password: token, username: req.user.username });
});
r.delete('/me/app-passwords/:id', (req, res) => {
  db.prepare('DELETE FROM app_passwords WHERE id = ? AND user_id = ?').run(+req.params.id, req.user.id);
  audit(req, 'app_password_revoked', req.params.id);
  res.json({ ok: true });
});

r.get('/me/sessions', (req, res) => {
  const rows = db.prepare('SELECT id, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC')
    .all(req.user.id, now());
  res.json({
    sessions: rows.map((s) => ({
      id: s.id.slice(0, 16), createdAt: s.created_at, lastSeenAt: s.last_seen_at, ip: s.ip, userAgent: s.user_agent, current: s.id === req.sessionId,
    })),
  });
});

r.delete('/me/sessions/:sid', (req, res) => {
  const sid = String(req.params.sid);
  if (!/^[0-9a-f]{16}$/.test(sid)) throw httpError(400, 'Bad session id');
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND substr(id, 1, 16) = ? AND id != ?').run(req.user.id, sid, req.sessionId);
  audit(req, 'session_revoked');
  res.json({ ok: true });
});

// Authenticator app. Setting up keeps the new secret pending (any current one keeps working)
// until a code from it is confirmed.
r.post('/me/totp/setup', async (req, res) => {
  await requireRecentAuth(req, res);
  const secret = newTotpSecret();
  db.prepare('UPDATE users SET totp_pending = ? WHERE id = ?').run(secret, req.user.id);
  const label = encodeURIComponent(`${config.appName}:${req.user.username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(config.appName)}&algorithm=SHA1&digits=6&period=30`;
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
  res.json({ secret, uri, qr });
});

r.post('/me/totp/enable', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!u.totp_pending) throw httpError(400, 'Start setup first');
  throttleOrThrow(req, res, 'mfa', u.username);
  const step = verifyTotp(u.totp_pending, req.body?.code);
  if (step === false) failAndThrow(req, res, 'mfa', u.username, 400, 'That code is not valid — check your device clock and try again');
  recordSuccess(req, 'mfa', u.username);
  db.prepare('UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled = 1, totp_last_step = ? WHERE id = ?').run(step, u.id);
  const recoveryCodes = ensureRecoveryCodes(u.id);
  audit(req, 'totp_enabled');
  res.json({ ok: true, recoveryCodes, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) });
});

r.post('/me/totp/disable', loginLimiter, async (req, res) => {
  await requireRecentAuth(req, res); // with two-step on: password + code, or a passkey
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const attempt = beginAttempt(req, res, 'login', u.username);
  if (!(await verifyPassword(req.body?.password, u.password_hash))) attempt.fail(400, 'Password is incorrect');
  attempt.ok();
  db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL WHERE id = ?').run(u.id);
  dropRecoveryIfNoFactors(u.id);
  audit(req, 'totp_disabled');
  res.json({ ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) });
});

// Recovery codes: ten one-time codes for when the authenticator app and passkeys are out of reach.
r.post('/me/recovery-codes', async (req, res) => {
  await requireRecentAuth(req, res);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!mfaEnabled(u)) throw httpError(400, 'Turn on two-step verification first');
  const recoveryCodes = newRecoveryCodes(u.id);
  audit(req, 'recovery_codes_generated');
  res.json({ recoveryCodes, user: publicUser(u) });
});

// Passkeys
r.get('/me/passkeys', (req, res) => {
  res.json({ passkeys: db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at').all(req.user.id).map(passkeyJson) });
});
r.post('/me/passkeys/options', async (req, res) => {
  await requireRecentAuth(req, res);
  if (db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').get(req.user.id).n >= 20) throw httpError(400, 'You have the maximum of 20 passkeys — remove one first');
  res.json({ options: await registrationOptions(req, req.user) });
});
r.post('/me/passkeys', async (req, res) => {
  const pk = await verifyRegistration(req, req.user, req.body?.response, req.body?.name);
  const recoveryCodes = ensureRecoveryCodes(req.user.id);
  audit(req, 'passkey_added', pk.name);
  res.status(201).json({ passkey: passkeyJson(pk), recoveryCodes, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
});
// Confirm it's you with a passkey (instead of password + code) before a sensitive change.
r.post('/me/reauth/passkey/options', optionsLimiter, async (req, res) => {
  if (!db.prepare('SELECT 1 FROM passkeys WHERE user_id = ?').get(req.user.id)) throw httpError(400, 'You have no passkeys');
  res.json({ options: await authenticationOptions(req, { userId: req.user.id, key: null }, 'reauth') });
});
r.post('/me/reauth/passkey', async (req, res) => {
  const attempt = beginAttempt(req, res, 'passkey', req.ip);
  let result;
  try { result = await verifyAuthentication(req, req.body?.response, 'reauth'); } catch (e) {
    audit(req, 'reauth_failed', 'passkey');
    attempt.fail(e.status || 401, e.message);
  }
  attempt.ok();
  if (result.user.id !== req.user.id) throw httpError(401, 'That passkey belongs to another account');
  markReauth(req);
  res.json({ ok: true });
});

r.patch('/me/passkeys/:id', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Name is required');
  const n = db.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').run(name, +req.params.id, req.user.id).changes;
  if (!n) throw httpError(404, 'Passkey not found');
  res.json({ ok: true });
});
r.delete('/me/passkeys/:id', async (req, res) => {
  await requireRecentAuth(req, res);
  const pk = db.prepare('SELECT * FROM passkeys WHERE id = ? AND user_id = ?').get(+req.params.id, req.user.id);
  if (!pk) throw httpError(404, 'Passkey not found');
  db.prepare('DELETE FROM passkeys WHERE id = ?').run(pk.id);
  dropRecoveryIfNoFactors(req.user.id);
  audit(req, 'passkey_removed', pk.name);
  res.json({ ok: true, credentialId: pk.cred_id, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
});

// Directory used for sharing albums with other users.
r.get('/users', (req, res) => {
  const users = db.prepare('SELECT id, username, display_name FROM users WHERE disabled = 0 ORDER BY display_name').all();
  res.json({ users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name })) });
});

export default r;
