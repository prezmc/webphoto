import { Router } from 'express';
import { config } from '../config.js';
import { db, now, audit, httpError, setSetting } from '../db.js';
import { sidecarStats, sidecarModeChanged } from '../xmp.js';
import { requireAdmin, hashPassword, validatePassword, validateUsername, publicUser } from '../auth.js';
import { storageHealth, checkStorage, diskUsage } from '../storage.js';
import { cacheStats, clearCache } from '../cache.js';
import { prewarmStats, restartPrewarm } from '../prewarm.js';
import { startTakeout, takeoutStatus, cancelTakeout } from '../takeout.js';
import { startScan, scanStatus, runWatchFolder } from '../scanner.js';
import { facesStatus, rescanFaces, regroupFaces } from '../faces.js';
import { videoCacheStats } from '../video.js';
import { tools } from '../media.js';
import { resolveSafe } from '../storage.js';
import fsp from 'node:fs/promises';
import { smartStatus, rebuildIndex } from '../smart.js';

const r = Router();
r.use(requireAdmin);

const started = Date.now();

r.get('/status', async (_req, res) => {
  const lib = db.prepare(`SELECT COUNT(*) AS photos, COALESCE(SUM(size),0) AS bytes,
    SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed FROM photos`).get();
  res.json({
    version: config.version,
    commit: config.commit,
    builtAt: config.builtAt,
    uptime: Date.now() - started,
    storage: { ...storageHealth(), root: config.storageRoot, disk: await diskUsage() },
    cache: { ...cacheStats(), dir: config.cacheDir, prewarm: prewarmStats() },
    smart: await smartStatus(),
    faces: facesStatus(),
    media: { ...tools, videoCache: await videoCacheStats() },
    library: { ...lib, albums: db.prepare('SELECT COUNT(*) AS n FROM albums').get().n, users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n },
    xmp: sidecarStats(),
    settings: { maxUploadMB: config.maxUploadBytes / 1048576, trashDays: config.trashDays, sessionDays: config.sessionDays, cookieSecure: config.cookieSecure },
  });
});

// XMP sidecars next to originals: 'off' | 'managed' | 'all'.
r.put('/xmp', (req, res) => {
  const mode = String(req.body?.mode || '');
  if (!['off', 'managed', 'all'].includes(mode)) throw httpError(400, 'Unknown mode');
  setSetting('xmp_sidecars', mode);
  sidecarModeChanged();
  audit(req, 'xmp_sidecars', mode);
  res.json({ xmp: sidecarStats() });
});

r.post('/smart/rebuild', (req, res) => {
  rebuildIndex();
  audit(req, 'smart_index_rebuild');
  res.json({ ok: true });
});

r.post('/faces/rescan', (req, res) => { rescanFaces(); audit(req, 'faces_rescan'); res.json({ ok: true }); });
r.post('/faces/regroup', (req, res) => { regroupFaces(); audit(req, 'faces_regroup'); res.json({ ok: true }); });

// Watched (auto-import) folders
const watchJson = (w) => ({ id: w.id, path: w.path, ownerId: w.owner_id, ownerName: w.display_name, intervalMin: w.interval_min, lastRunAt: w.last_run_at, lastResult: w.last_result });
r.get('/watch', (_req, res) => {
  res.json({ folders: db.prepare('SELECT w.*, u.display_name FROM watch_folders w JOIN users u ON u.id = w.owner_id ORDER BY w.id').all().map(watchJson) });
});
r.post('/watch', async (req, res) => {
  const rel = String(req.body?.path || '').replace(/^\/+/, '').trim();
  const ownerId = +req.body?.ownerId || req.user.id;
  const interval = Math.min(1440, Math.max(5, Math.round(+req.body?.intervalMin || 15)));
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(ownerId)) throw httpError(400, 'Unknown owner');
  let st;
  try { st = await fsp.stat(resolveSafe(rel || '.')); } catch { throw httpError(400, 'That folder does not exist on the NAS'); }
  if (!st.isDirectory()) throw httpError(400, 'That path is not a folder');
  const info = db.prepare('INSERT INTO watch_folders (path, owner_id, interval_min, created_at) VALUES (?, ?, ?, ?)').run(rel, ownerId, interval, now());
  audit(req, 'watch_added', rel || '/');
  res.status(201).json({ folder: watchJson(db.prepare('SELECT w.*, u.display_name FROM watch_folders w JOIN users u ON u.id = w.owner_id WHERE w.id = ?').get(info.lastInsertRowid)) });
});
r.post('/watch/:id/run', (req, res) => { runWatchFolder(+req.params.id); res.json({ ok: true }); });
r.delete('/watch/:id', (req, res) => {
  db.prepare('DELETE FROM watch_folders WHERE id = ?').run(+req.params.id);
  audit(req, 'watch_removed', req.params.id);
  res.json({ ok: true });
});

r.post('/storage/check', async (_req, res) => res.json({ storage: await checkStorage() }));

r.post('/cache/clear', (req, res) => {
  clearCache();
  restartPrewarm();
  audit(req, 'cache_cleared');
  res.json({ ok: true });
});

const userRow = (u) => ({
  ...publicUser(u),
  disabled: !!u.disabled,
  createdAt: u.created_at,
  lastLoginAt: u.last_login_at,
  photos: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE owner_id = ?').get(u.id).n,
  bytes: db.prepare('SELECT COALESCE(SUM(size),0) AS n FROM photos WHERE owner_id = ?').get(u.id).n,
});

r.get('/users', (_req, res) => {
  res.json({ users: db.prepare('SELECT * FROM users ORDER BY created_at').all().map(userRow) });
});

r.post('/users', async (req, res) => {
  const { username, password, displayName, role } = req.body || {};
  const err = validateUsername(username) || validatePassword(password);
  if (err) throw httpError(400, err);
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw httpError(409, 'That username is taken');
  const info = db.prepare('INSERT INTO users (username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(username, String(displayName || username).slice(0, 80), await hashPassword(password), role === 'admin' ? 'admin' : 'user', now());
  audit(req, 'user_created', username);
  res.status(201).json({ user: userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid)) });
});

const adminCount = () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get().n;

r.patch('/users/:id', async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(+req.params.id);
  if (!u) throw httpError(404, 'User not found');
  const b = req.body || {};
  const losingAdmin = (b.role && b.role !== 'admin' && u.role === 'admin') || (b.disabled && u.role === 'admin');
  if (losingAdmin && adminCount() <= 1) throw httpError(400, 'At least one active administrator is required');
  if (u.id === req.user.id && b.disabled) throw httpError(400, 'You cannot disable your own account');

  if ('displayName' in b) db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(String(b.displayName).slice(0, 80) || u.username, u.id);
  if ('role' in b) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role === 'admin' ? 'admin' : 'user', u.id);
  if ('disabled' in b) {
    db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(b.disabled ? 1 : 0, u.id);
    if (b.disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  }
  if (b.password) {
    const err = validatePassword(b.password);
    if (err) throw httpError(400, err);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(b.password), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  }
  if (b.resetTotp) db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?').run(u.id);
  audit(req, 'user_updated', `${u.username}: ${Object.keys(b).join(', ')}`);
  res.json({ user: userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) });
});

r.delete('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(+req.params.id);
  if (!u) throw httpError(404, 'User not found');
  if (u.id === req.user.id) throw httpError(400, 'You cannot delete your own account');
  if (u.role === 'admin' && adminCount() <= 1) throw httpError(400, 'At least one active administrator is required');
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id); // original files on the NAS are kept
  audit(req, 'user_deleted', u.username);
  res.json({ ok: true });
});

r.get('/scan', (_req, res) => res.json({ job: scanStatus() }));
r.post('/scan', (req, res) => {
  const ownerId = +req.body?.ownerId || req.user.id;
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(ownerId)) throw httpError(400, 'Unknown owner');
  if (!storageHealth().online) throw httpError(503, 'Storage is offline');
  try {
    const job = startScan({ relPath: String(req.body?.path || '').replace(/^\/+/, ''), ownerId });
    audit(req, 'scan_started', job.path);
    res.json({ job });
  } catch (e) {
    throw httpError(e.status || 400, e.message);
  }
});

// ---- Google Photos (Takeout) import ----
r.get('/takeout', (_req, res) => res.json({ job: takeoutStatus() }));
r.post('/takeout', (req, res) => {
  const b = req.body || {};
  const ownerId = +b.ownerId || req.user.id;
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(ownerId)) throw httpError(400, 'Unknown owner');
  if (!storageHealth().online) throw httpError(503, 'Storage is offline');
  if (!storageHealth().writable) throw httpError(503, 'Storage is read-only; imported photos are copied onto the share');
  try {
    const job = startTakeout({
      relPath: String(b.path || '').replace(/^\/+/, ''), ownerId,
      includeEdited: !!b.includeEdited, includeLiveVideos: b.includeLiveVideos !== false,
      tzOffset: Number.isFinite(+b.tzOffset) ? +b.tzOffset : 0,
    });
    audit(req, 'takeout_started', job.path);
    res.json({ job });
  } catch (e) {
    throw httpError(e.status || 400, e.message);
  }
});
r.post('/takeout/cancel', (req, res) => { cancelTakeout(); audit(req, 'takeout_cancelled'); res.json({ ok: true }); });

r.get('/audit', (req, res) => {
  const rows = db.prepare(`SELECT l.*, u.username FROM audit_log l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.id DESC LIMIT ?`)
    .all(Math.min(500, +req.query.limit || 200));
  res.json({ entries: rows.map((e) => ({ id: e.id, at: e.at, user: e.username, action: e.action, detail: e.detail, ip: e.ip })) });
});

export default r;
