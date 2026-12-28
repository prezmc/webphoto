import { Router } from 'express';
import { config } from '../config.js';
import { db, now, audit, httpError, setSetting, getSetting } from '../db.js';
import { throttleEntries, clearThrottle, resetIpLimits, bumpDeviceEpoch } from '../throttle.js';
import { clearSecondFactors } from '../mfa.js';
import { sidecarStats, sidecarModeChanged } from '../xmp.js';
import { noApiKeys, requireAdmin, hashPassword, validatePassword, validateUsername, publicUser, mfaEnabled } from '../auth.js';
import { storageHealth, checkStorage, diskUsage } from '../storage.js';
import { cacheStats, clearCache } from '../cache.js';
import { prewarmStats, restartPrewarm } from '../prewarm.js';
import { startTakeout, takeoutStatus, cancelTakeout, importItem, takeoutDone, libraryHas, isHash } from '../takeout.js';
import { createRun, updateRun, listRuns, getRun, cleanStats } from '../import-runs.js';
import { startRepairScan, repairStatus, newReport, finishReport, addTakeoutItems, addHistory, restoreCaptions } from '../caption-repair.js';
import { isTheme, defaultTheme } from '../themes.js';
import multer from 'multer';
import path from 'node:path';
import { requireWritable } from '../storage.js';
import { startScan, scanStatus, runWatchFolder } from '../scanner.js';
import { facesStatus, rescanFaces, regroupFaces } from '../faces.js';
import { videoCacheStats } from '../video.js';
import { tools } from '../media.js';
import { resolveSafe } from '../storage.js';
import fsp from 'node:fs/promises';
import { updateStatus, checkForUpdate } from '../updates.js';
import { smartStatus, rebuildIndex } from '../smart.js';
import { proxyStatus, setTrustedProxies, secureFor } from '../proxy.js';

const r = Router();
r.use(noApiKeys, requireAdmin);

const started = Date.now();

r.get('/status', async (req, res) => {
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
    library: { ...lib, albums: db.prepare('SELECT COUNT(*) AS n FROM albums').get().n, users: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role != 'library'").get().n },
    xmp: sidecarStats(),
    settings: { maxUploadMB: config.maxUploadBytes / 1048576, trashDays: config.trashDays, sessionDays: config.sessionDays, cookieSecure: secureFor(req), cookieSecureForced: config.cookieSecure, defaultTheme: defaultTheme() },
  });
});

r.get('/update', (_req, res) => res.json({ update: updateStatus() }));
r.post('/update/check', async (_req, res) => res.json({ update: await checkForUpdate() }));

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
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role != 'library'").get(ownerId)) throw httpError(400, 'Unknown owner');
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
  // Everything lives in the shared library, so count what each person added.
  photos: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE COALESCE(uploaded_by, owner_id) = ?').get(u.id).n,
  bytes: db.prepare('SELECT COALESCE(SUM(size),0) AS n FROM photos WHERE COALESCE(uploaded_by, owner_id) = ?').get(u.id).n,
});

r.get('/users', (_req, res) => {
  res.json({ users: db.prepare("SELECT * FROM users WHERE role != 'library' ORDER BY created_at").all().map(userRow) });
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
  const u = db.prepare("SELECT * FROM users WHERE id = ? AND role != 'library'").get(+req.params.id);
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
    // An admin reset is how a compromised account is recovered: revoke every way back in.
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM app_passwords WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(u.id);
    bumpDeviceEpoch(u.id);
  }
  // Reset two-step sign-in: removes the authenticator app, passkeys and recovery codes, and signs
  // the account out everywhere, for someone who lost their phone. (Under a require-2FA policy they
  // set it up again on their next sign-in.)
  if (b.resetTotp || b.resetMfa) {
    clearSecondFactors(u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    bumpDeviceEpoch(u.id);
  }
  audit(req, 'user_updated', `${u.username}: ${Object.keys(b).join(', ')}`);
  res.json({ user: userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) });
});

r.delete('/users/:id', (req, res) => {
  const u = db.prepare("SELECT * FROM users WHERE id = ? AND role != 'library'").get(+req.params.id);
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
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role != 'library'").get(ownerId)) throw httpError(400, 'Unknown owner');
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
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role != 'library'").get(ownerId)) throw httpError(400, 'Unknown owner');
  if (!storageHealth().online) throw httpError(503, 'Storage is offline');
  if (!storageHealth().writable) throw httpError(503, 'Storage is read-only; imported photos are copied onto the share');
  try {
    const job = startTakeout({
      relPath: String(b.path || '').replace(/^\/+/, ''), ownerId,
      includeEdited: !!b.includeEdited, includeLiveVideos: b.includeLiveVideos !== false,
      tzOffset: Number.isFinite(+b.tzOffset) ? Math.max(-1440, Math.min(1440, +b.tzOffset)) : 0, startedBy: req.user.id,
    });
    audit(req, 'takeout_started', job.path);
    res.json({ job });
  } catch (e) {
    throw httpError(e.status || 400, e.message);
  }
});
r.post('/takeout/cancel', (req, res) => { cancelTakeout(); audit(req, 'takeout_cancelled'); res.json({ ok: true }); });

// ---- Google Photos import from an export picked in the browser ----
// The browser reads the export (folder or zips), works out the plan with the same rules
// (public/js/takeout-plan.js) and sends one file at a time. Sources are remembered, so
// picking the same export again resumes where it stopped.
const takeoutUpload = multer({ dest: path.join(config.cacheDir, 'tmp'), limits: { fileSize: config.maxUploadBytes, files: 1, fields: 5, fieldSize: 64 * 1024 } });
const uploadSource = (s) => `upload:${String(s || '').slice(0, 1000)}`;
function takeoutOwner(id, req) {
  const owner = db.prepare("SELECT id, username FROM users WHERE id = ? AND role != 'library'").get(+id || req.user.id);
  if (!owner) throw httpError(400, 'Unknown owner');
  return owner;
}
r.post('/takeout/check', (req, res) => {
  const owner = takeoutOwner(req.body?.ownerId, req);
  // Each item is { source, hash }: "done" needs the same place in the export AND the same
  // contents; "have" lists contents already in the library under any name.
  const items = (Array.isArray(req.body?.items) ? req.body.items.slice(0, 5000) : [])
    .filter((i) => i && typeof i.source === 'string' && isHash(i.hash));
  res.json({
    done: items.filter((i) => takeoutDone(owner.id, uploadSource(i.source), i.hash)).map((i) => i.source),
    have: [...new Set(items.map((i) => i.hash))].filter((h) => libraryHas(h)),
  });
});
const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
r.post('/takeout/item', requireWritable, takeoutUpload.single('file'), async (req, res) => {
  try {
    let m;
    try { m = JSON.parse(req.body?.meta || ''); } catch { throw httpError(400, 'Missing details for this file'); }
    const owner = takeoutOwner(m.ownerId, req);
    const name = path.basename(String(m.name || req.file?.originalname || 'photo')).slice(0, 200);
    const sc = m.sidecar && typeof m.sidecar === 'object' ? m.sidecar : null;
    // Dates from 1826 (the first photograph) to 2200, as ms; anything else is ignored.
    const when = (v) => { const t = num(v); return t != null && t >= -4575744000000 && t <= 7258118400000 ? t : null; };
    const sidecar = sc && {
      title: str(sc.title, 300) || name, takenAt: when(sc.takenAt), lat: num(sc.lat), lng: num(sc.lng),
      description: str(sc.description, 2000), favorite: sc.favorite === true, archived: sc.archived === true, trashed: false,
    };
    const album = m.album && str(m.album.title, 120) ? { title: str(m.album.title, 120), description: str(m.album.description, 2000) } : null;
    if (!m.source) throw httpError(400, 'Missing source');
    const r2 = await importItem({
      owner, source: uploadSource(m.source), hash: m.hash,
      name, size: req.file?.size, sidecar, album, tzOffset: Math.max(-1440, Math.min(1440, num(m.tzOffset) || 0)),
      getFile: async () => req.file?.path || null,
    });
    res.json(r2);
  } finally {
    if (req.file) fsp.unlink(req.file.path).catch(() => {});
  }
});

// ---- Restore lost captions: check first (changes nothing), then restore what the admin picks ----
r.get('/captions/scan', (_req, res) => res.json({ job: repairStatus() }));
r.post('/captions/scan', (req, res) => {
  const b = req.body || {};
  try {
    const job = startRepairScan({ path: String(b.path || '').trim(), takeout: !!b.takeout, history: b.history !== false, xmp: !!b.xmp });
    audit(req, 'captions_checked', b.takeout ? String(b.path || '/') : null);
    res.json({ job });
  } catch (e) { throw httpError(e.status || 400, e.message); }
});
// An export picked in the browser: it sends each file's Google caption, keyed like its import.
r.post('/captions/check', (req, res) => {
  const items = (Array.isArray(req.body?.items) ? req.body.items.slice(0, 20000) : [])
    .filter((i) => i && typeof i.source === 'string' && typeof i.description === 'string')
    .map((i) => ({ source: uploadSource(i.source), description: i.description }));
  const rep = newReport();
  if (req.body?.history) addHistory(rep);
  addTakeoutItems(rep, items);
  res.json({ report: finishReport(rep) });
});
r.post('/captions/restore', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 100000) : [];
  const out = restoreCaptions(items, req.user.id);
  audit(req, 'captions_restored', `${out.restored} restored, ${out.skipped} skipped`);
  res.json(out);
});

// ---- Import history: NAS jobs record themselves; browser imports report in as they go ----
r.get('/imports', (_req, res) => {
  const j = takeoutStatus();
  res.json({ runs: listRuns({ activeNasRun: j?.running ? j.runId : null }) });
});
r.post('/imports', (req, res) => {
  const b = req.body || {};
  const owner = takeoutOwner(b.ownerId, req);
  const id = createRun({ kind: 'computer', ownerId: owner.id, startedBy: req.user.id, label: str(b.label, 300), stats: cleanStats(b.stats) });
  res.json({ id });
});
r.patch('/imports/:id', (req, res) => {
  const run = getRun(+req.params.id);
  if (!run || run.kind !== 'computer') throw httpError(404, 'No such import');
  const b = req.body || {};
  updateRun(run.id, { stats: cleanStats(b.stats), state: b.state, error: str(b.error, 500) });
  res.json({ ok: true });
});

// ---- Appearance: the theme for visitors, new users and anyone who hasn't picked one ----
r.put('/appearance', (req, res) => {
  const t = req.body?.defaultTheme;
  if (!isTheme(t)) throw httpError(400, 'Unknown theme');
  setSetting('default_theme', t);
  audit(req, 'default_theme', t);
  res.json({ ok: true, defaultTheme: defaultTheme() });
});

// ---- Security: two-step policy and blocked sign-in attempts ----
const AUTH_ACTIONS = ['login_failed', 'login_failed_2fa', 'login_failed_passkey', 'auth_blocked', 'reauth_failed', 'dav_auth_failed',
  'share_unlock_failed', 'locked_unlock_failed', 'recovery_code_used'];
r.get('/security', (req, res) => {
  const users = db.prepare('SELECT * FROM users WHERE disabled = 0').all();
  res.json({
    require2fa: getSetting('require_2fa') === '1',
    usersWithout2fa: users.filter((u) => !mfaEnabled(u)).map((u) => u.username),
    throttle: throttleEntries(),
    recent: db.prepare(`SELECT l.*, u.username FROM audit_log l LEFT JOIN users u ON u.id = l.user_id
      WHERE l.action IN (${AUTH_ACTIONS.map(() => '?').join(',')}) ORDER BY l.id DESC LIMIT 200`).all(...AUTH_ACTIONS)
      .map((e) => ({ id: e.id, at: e.at, user: e.username, action: e.action, detail: e.detail, ip: e.ip })),
    network: {
      proxy: proxyStatus(), cookieSecure: secureFor(req), cookieSecureForced: config.cookieSecure,
      yourIp: req.ip, peer: req.socket.remoteAddress?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '') || null, protocol: req.protocol, host: req.hostname,
      forwardedFor: req.get('x-forwarded-for') || null,
      webauthnRpId: config.webauthnRpId || null, webauthnOrigins: config.webauthnOrigins,
    },
  });
});
r.put('/security', (req, res) => {
  if (typeof req.body?.require2fa === 'boolean') {
    const me = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (req.body.require2fa && !mfaEnabled(me)) throw httpError(400, 'Turn on two-step verification for your own account first');
    setSetting('require_2fa', req.body.require2fa ? '1' : '0');
    audit(req, 'policy_require_2fa', req.body.require2fa ? 'on' : 'off');
  }
  res.json({ ok: true, require2fa: getSetting('require_2fa') === '1' });
});
// Which reverse proxies may report the client's IP and protocol (unless TRUST_PROXY is set).
r.put('/security/proxy', (req, res) => {
  let list;
  try { list = setTrustedProxies(req.body?.trusted); } catch (e) { throw httpError(400, e.message); }
  audit(req, 'trust_proxy', list.length ? list.join(', ') : 'off');
  res.json({ ok: true, proxy: proxyStatus() });
});
r.delete('/security/throttle/:key', (req, res) => {
  const n = clearThrottle(req.params.key);
  audit(req, 'auth_unblocked', n ? 'cleared' : 'not found');
  res.json({ ok: true, cleared: n });
});
r.delete('/security/throttle', (req, res) => {
  const n = db.prepare('DELETE FROM auth_throttle').run().changes;
  resetIpLimits();
  audit(req, 'auth_unblocked', `all (${n})`);
  res.json({ ok: true, cleared: n });
});

r.get('/audit', (req, res) => {
  const rows = db.prepare(`SELECT l.*, u.username FROM audit_log l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.id DESC LIMIT ?`)
    .all(Math.min(500, Math.max(1, Math.floor(+req.query.limit) || 200)));
  res.json({ entries: rows.map((e) => ({ id: e.id, at: e.at, user: e.username, action: e.action, detail: e.detail, ip: e.ip })) });
});

export default r;
