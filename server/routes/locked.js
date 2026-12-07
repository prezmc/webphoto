// Locked folder: a PIN-protected space whose photos are hidden everywhere else.
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { db, now, audit, httpError } from '../db.js';
import { noApiKeys, requireAuth, verifyPassword } from '../auth.js';
import { throttleOrThrow, failAndThrow, recordSuccess, ipLimiter } from '../throttle.js';

const UNLOCK_MINUTES = 10;
const r = Router();
r.use(noApiKeys, requireAuth);
// Per-IP backstop; the PIN itself has a per-account backoff (throttle.js).
const pinLimiter = ipLimiter({ limit: 30, skipSuccessfulRequests: true, message: { error: 'Too many attempts. Try again later.' } });

const userRow = (req) => db.prepare('SELECT lock_pin_hash, password_hash FROM users WHERE id = ?').get(req.user.id);
const sessionUntil = (req) => db.prepare('SELECT unlocked_until FROM sessions WHERE id = ?').get(req.sessionId)?.unlocked_until || 0;

r.get('/', (req, res) => {
  const until = sessionUntil(req);
  res.json({
    hasPin: !!userRow(req).lock_pin_hash,
    unlocked: until > now(),
    unlockedUntil: until > now() ? until : null,
    count: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE owner_id = ? AND locked = 1 AND deleted_at IS NULL').get(req.user.id).n,
  });
});

/** Set or change the PIN. Requires the account password. */
r.post('/pin', pinLimiter, async (req, res) => {
  const pin = String(req.body?.pin || '');
  if (!/^\d{4,12}$/.test(pin)) throw httpError(400, 'PIN must be 4–12 digits');
  throttleOrThrow(req, res, 'login', req.user.username);
  if (!(await verifyPassword(req.body?.password, userRow(req).password_hash))) failAndThrow(req, res, 'login', req.user.username, 401, 'Incorrect account password');
  recordSuccess(req, 'login', req.user.username);
  db.prepare('UPDATE users SET lock_pin_hash = ? WHERE id = ?').run(await bcrypt.hash(pin, 12), req.user.id);
  db.prepare('UPDATE sessions SET unlocked_until = ? WHERE id = ?').run(now() + UNLOCK_MINUTES * 60000, req.sessionId);
  audit(req, 'locked_pin_set');
  res.json({ ok: true });
});

r.post('/unlock', pinLimiter, async (req, res) => {
  const hash = userRow(req).lock_pin_hash;
  if (!hash) throw httpError(400, 'Set up the locked folder first', { needPin: true });
  throttleOrThrow(req, res, 'pin', req.user.id);
  if (!(await bcrypt.compare(String(req.body?.pin || ''), hash))) {
    audit(req, 'locked_unlock_failed');
    failAndThrow(req, res, 'pin', req.user.id, 401, 'Incorrect PIN');
  }
  recordSuccess(req, 'pin', req.user.id);
  const until = now() + UNLOCK_MINUTES * 60000;
  db.prepare('UPDATE sessions SET unlocked_until = ? WHERE id = ?').run(until, req.sessionId);
  res.json({ ok: true, unlockedUntil: until });
});

r.post('/lock', (req, res) => {
  db.prepare('UPDATE sessions SET unlocked_until = NULL WHERE id = ?').run(req.sessionId);
  res.json({ ok: true });
});

export default r;
