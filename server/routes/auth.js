import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import QRCode from 'qrcode';
import { config } from '../config.js';
import { smartReady } from '../smart.js';
import { facesEnabled } from '../faces.js';
import { db, now, audit, httpError } from '../db.js';
import {
  createSession, destroySession, hashPassword, verifyPassword, validatePassword, validateUsername,
  publicUser, requireAuth, newTotpSecret, verifyTotp, sha256,
} from '../auth.js';

const r = Router();
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many sign-in attempts. Try again in a few minutes.' },
});

const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

r.get('/status', (req, res) => {
  res.json({ appName: config.appName, version: config.version, setupRequired: userCount() === 0, user: req.user || null, smartSearch: !!req.user && smartReady(), faces: !!req.user && facesEnabled });
});

r.post('/setup', loginLimiter, async (req, res) => {
  if (userCount() > 0) throw httpError(409, 'Setup has already been completed');
  const { username, password, displayName } = req.body || {};
  const err = validateUsername(username) || validatePassword(password);
  if (err) throw httpError(400, err);
  const info = db.prepare('INSERT INTO users (username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(username, (displayName || username).slice(0, 80), await hashPassword(password), 'admin', now());
  createSession(req, res, info.lastInsertRowid);
  req.user = { id: Number(info.lastInsertRowid) };
  audit(req, 'setup', `Created admin ${username}`);
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid)) });
});

r.post('/login', loginLimiter, async (req, res) => {
  const { username, password, totp } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
  const ok = await verifyPassword(password, u?.password_hash);
  if (!u || !ok || u.disabled) {
    audit(req, 'login_failed', String(username || '').slice(0, 64));
    throw httpError(401, 'Incorrect username or password');
  }
  if (u.totp_enabled) {
    if (!totp) return res.status(401).json({ error: 'Enter your 6-digit authentication code', needTotp: true });
    if (!verifyTotp(u.totp_secret, totp)) {
      audit(req, 'login_failed_totp', u.username);
      return res.status(401).json({ error: 'Invalid authentication code', needTotp: true });
    }
  }
  createSession(req, res, u.id);
  req.user = publicUser(u);
  audit(req, 'login', u.username);
  res.json({ user: publicUser(u) });
});

r.post('/logout', (req, res) => {
  if (req.user) audit(req, 'logout');
  destroySession(req, res);
  res.json({ ok: true });
});

r.use(requireAuth);

r.get('/me', (req, res) => res.json({ user: req.user }));

r.patch('/me', (req, res) => {
  const name = String(req.body?.displayName || '').trim().slice(0, 80);
  if (!name) throw httpError(400, 'Display name is required');
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, req.user.id);
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
});

r.post('/me/password', loginLimiter, async (req, res) => {
  const { current, next } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!(await verifyPassword(current, u.password_hash))) throw httpError(400, 'Current password is incorrect');
  const err = validatePassword(next);
  if (err) throw httpError(400, err);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(u.id, req.sessionId);
  audit(req, 'password_changed');
  res.json({ ok: true });
});

// App passwords: per-device secrets for WebDAV phone backup (shown once, stored hashed).
r.get('/me/app-passwords', (req, res) => {
  const rows = db.prepare('SELECT id, name, created_at, last_used_at, last_ip FROM app_passwords WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ appPasswords: rows.map((x) => ({ id: x.id, name: x.name, createdAt: x.created_at, lastUsedAt: x.last_used_at, lastIp: x.last_ip })) });
});
r.post('/me/app-passwords', (req, res) => {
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

r.post('/me/totp/setup', async (req, res) => {
  const secret = newTotpSecret();
  db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?').run(secret, req.user.id);
  const label = encodeURIComponent(`${config.appName}:${req.user.username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(config.appName)}&algorithm=SHA1&digits=6&period=30`;
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
  res.json({ secret, uri, qr });
});

r.post('/me/totp/enable', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!u.totp_secret) throw httpError(400, 'Start setup first');
  if (!verifyTotp(u.totp_secret, req.body?.code)) throw httpError(400, 'That code is not valid — check your device clock and try again');
  db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').run(u.id);
  audit(req, 'totp_enabled');
  res.json({ ok: true });
});

r.post('/me/totp/disable', loginLimiter, async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!(await verifyPassword(req.body?.password, u.password_hash))) throw httpError(400, 'Password is incorrect');
  db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?').run(u.id);
  audit(req, 'totp_disabled');
  res.json({ ok: true });
});

// Directory used for sharing albums with other users.
r.get('/users', (req, res) => {
  const users = db.prepare('SELECT id, username, display_name FROM users WHERE disabled = 0 ORDER BY display_name').all();
  res.json({ users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name })) });
});

export default r;
