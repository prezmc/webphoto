// Photo storage on the NAS (an SMB/CIFS share mounted at STORAGE_ROOT).
// A marker file ties the share to this database, so if the share is not
// mounted we go "offline" instead of silently writing into the container.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { getSetting, setSetting, newId, httpError } from './db.js';

const MARKER = '.webphoto-storage';
const root = config.storageRoot;
let health = { online: false, writable: false, reason: 'Not checked yet', checkedAt: 0 };

export const storageHealth = () => health;

export function resolveSafe(rel) {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw httpError(400, 'Path escapes storage root');
  return abs;
}

export async function checkStorage() {
  const next = { online: false, writable: false, reason: '', checkedAt: Date.now() };
  try {
    // Only on the very first run may we create the root; afterwards a missing
    // root means the share is not mounted.
    if (!getSetting('storage_id')) await fsp.mkdir(root, { recursive: true });
    await fsp.access(root, fs.constants.R_OK);
    const markerPath = path.join(root, MARKER);
    let marker = null;
    try { marker = (await fsp.readFile(markerPath, 'utf8')).trim(); } catch {}
    const expected = getSetting('storage_id');

    if (!expected) {
      if (!marker) {
        marker = newId();
        await fsp.writeFile(markerPath, marker);
      }
      setSetting('storage_id', marker);
    } else if (marker !== expected) {
      next.reason = marker
        ? 'A different share is mounted (storage ID mismatch)'
        : 'Storage marker not found — is the NAS share mounted?';
      health = next;
      return health;
    }
    next.online = true;
    try {
      const probe = path.join(root, `.probe-${process.pid}`);
      await fsp.writeFile(probe, 'ok');
      await fsp.unlink(probe);
      next.writable = true;
      next.reason = 'OK';
    } catch (e) {
      next.reason = e.code === 'EACCES' || e.code === 'EPERM'
        ? `Read-only: permission denied for uid ${process.getuid?.()} — set PUID/PGID to the share's owner, or grant write access on the NAS`
        : `Read-only: ${e.code || e.message}`;
    }
  } catch (e) {
    next.reason = e.code === 'ENOENT' ? `Storage path ${root} not found`
      : e.code === 'EACCES' || e.code === 'EPERM' ? `Permission denied for uid ${process.getuid?.()} — set PUID/PGID to the share's owner, or grant write access on the NAS`
      : `Storage unavailable: ${e.code || e.message}`;
  }
  if (health.checkedAt && (health.online !== next.online || health.writable !== next.writable)) {
    console.log(`[storage] ${next.online ? (next.writable ? 'online' : 'read-only') : 'OFFLINE'} — ${next.reason}`);
  }
  health = next;
  return health;
}

export function startHealthLoop() {
  setInterval(() => checkStorage().catch(() => {}), config.storageHealthIntervalMs).unref();
}

export function requireWritable(_req, _res, next) {
  if (!health.writable) return next(httpError(503, `Photo storage is unavailable: ${health.reason}`));
  next();
}

const sanitize = (s) =>
  String(s).normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '_').trim().slice(0, 120) || 'photo';

/** Copy an uploaded temp file onto the NAS as originals/<user>/<yyyy>/<mm>/<name>. */
export async function storeOriginal(tmpPath, username, takenAt, originalName) {
  const d = new Date(takenAt);
  const dirRel = path.posix.join('originals', sanitize(username), String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'));
  const dirAbs = resolveSafe(dirRel);
  await fsp.mkdir(dirAbs, { recursive: true });

  const ext = path.extname(originalName).toLowerCase().slice(0, 10);
  const base = sanitize(path.basename(originalName, path.extname(originalName)));
  for (let i = 0; i < 1000; i++) {
    const name = i ? `${base} (${i})${ext}` : `${base}${ext}`;
    const abs = path.join(dirAbs, name);
    let handle;
    try {
      handle = await fsp.open(abs, 'wx'); // reserve the name atomically
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw e;
    }
    await handle.close();
    try {
      const part = `${abs}.part`;
      await fsp.copyFile(tmpPath, part);
      await fsp.rename(part, abs);
    } catch (e) {
      await fsp.unlink(abs).catch(() => {});
      throw e;
    }
    return path.posix.join(dirRel, name);
  }
  throw httpError(500, 'Could not allocate a file name');
}

export async function removeOriginal(rel) {
  try { await fsp.unlink(resolveSafe(rel)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export async function diskUsage() {
  try {
    const s = await fsp.statfs(root);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return null;
  }
}
