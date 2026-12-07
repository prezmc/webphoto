// API keys: create, list and revoke your own keys (session sign-in only; keys can't manage keys).
import crypto from 'node:crypto';
import { Router } from 'express';
import { db, now, audit, httpError } from '../db.js';
import { noApiKeys, requireAuth, sha256, API_KEY_PREFIX, requireRecentAuth } from '../auth.js';

const r = Router();
r.use(noApiKeys, requireAuth);

const json = (k) => ({
  id: k.id, name: k.name, prefix: k.prefix, scope: k.scope,
  createdAt: k.created_at, expiresAt: k.expires_at, lastUsedAt: k.last_used_at, lastIp: k.last_ip,
});

r.get('/', (req, res) => {
  res.json({ keys: db.prepare('SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id).map(json) });
});

r.post('/', async (req, res) => {
  await requireRecentAuth(req, res);
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw httpError(400, 'Give the key a name, e.g. the script or app that will use it');
  // full: read & write · read: browse and download everything · sites: only list albums already shared (website plugins)
  const scope = ['full', 'sites'].includes(req.body?.scope) ? req.body.scope : 'read';
  const days = +req.body?.expiresDays;
  const expires = Number.isFinite(days) && days > 0 ? now() + Math.min(days, 3650) * 86400000 : null;
  if (db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?').get(req.user.id).n >= 50) throw httpError(400, 'Too many API keys — revoke some first');
  const key = API_KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  const info = db.prepare('INSERT INTO api_keys (user_id, name, key_hash, prefix, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.user.id, name, sha256(key), key.slice(0, 10), scope, now(), expires);
  audit(req, 'api_key_created', `${name} (${scope})`);
  res.status(201).json({ key, apiKey: json(db.prepare('SELECT * FROM api_keys WHERE id = ?').get(info.lastInsertRowid)) });
});

r.delete('/:id', (req, res) => {
  const k = db.prepare('SELECT * FROM api_keys WHERE id = ? AND user_id = ?').get(+req.params.id, req.user.id);
  if (!k) throw httpError(404, 'API key not found');
  db.prepare('DELETE FROM api_keys WHERE id = ?').run(k.id);
  audit(req, 'api_key_revoked', k.name);
  res.json({ ok: true });
});

export default r;
