// Minimal WebDAV (class 1) endpoint for automatic phone backup.
// Apps such as PhotoSync (iOS/Android), FolderSync, or Nextcloud-style sync tools
// upload to https://<server>/dav/ with the username + an app password.
// Every uploaded photo/video is added to the user's library (de-duplicated by
// content). The DAV folder tree is only a listing of what was uploaded, so apps
// can see what's already backed up; deleting there never deletes library photos.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { Router } from 'express';
import { config } from './config.js';
import { db, now, audit } from './db.js';
import { sha256, meetsMfaPolicy } from './auth.js';
import { checkThrottle, recordFailure, recordSuccess, ipLimiter } from './throttle.js';
import { storageHealth, resolveSafe } from './storage.js';
import { ingestFile } from './ingest.js';
import { mediaKind } from './media.js';
import { LIB } from './shared-library.js';

export const davRouter = Router();

const authLimiter = ipLimiter({
  limit: 30,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  skipSuccessfulRequests: true,
  handler: (_req, res) => res.status(429).type('text').send('Too many failed sign-ins'),
});

function authenticate(req) {
  const m = /^Basic\s+(.+)$/i.exec(req.get('authorization') || '');
  if (!m) return null;
  const [username, ...rest] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
  const token = rest.join(':');
  if (!username || !token) return null;
  const blocked = checkThrottle(req, 'dav', username);
  if (blocked) return { blocked };
  const row = db.prepare(`SELECT ap.id AS ap_id, u.id, u.username, u.disabled, u.totp_enabled FROM app_passwords ap JOIN users u ON u.id = ap.user_id
    WHERE ap.token_hash = ? AND u.username = ? COLLATE NOCASE`).get(sha256(token), username);
  if (!row || row.disabled) {
    audit(req, 'dav_auth_failed', username.slice(0, 64));
    const b = recordFailure(req, 'dav', username);
    return b ? { blocked: b } : null;
  }
  recordSuccess(req, 'dav', username);
  if (!meetsMfaPolicy(row)) return null; // must set up two-step sign-in first (Admin → Security policy)
  db.prepare('UPDATE app_passwords SET last_used_at = ?, last_ip = ? WHERE id = ?').run(now(), req.ip, row.ap_id);
  return { id: row.id, username: row.username };
}

/** Normalise a request path to "/a/b" form; null if it tries to escape. */
function davPath(raw) {
  let p;
  try { p = decodeURIComponent(raw); } catch { return null; }
  const parts = p.split('/').filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..' || s.length > 255)) return null;
  return `/${parts.join('/')}`;
}
const parentOf = (p) => (p === '/' ? null : path.posix.dirname(p));
const hrefOf = (p, dir) => `/dav${p.split('/').map(encodeURIComponent).join('/')}${dir && p !== '/' ? '/' : ''}`.replace('/dav//', '/dav/');
const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function ensureDirs(userId, p) {
  const ins = db.prepare('INSERT OR IGNORE INTO dav_dirs (user_id, path, created_at) VALUES (?, ?, ?)');
  for (let d = p; d && d !== '/'; d = parentOf(d)) ins.run(userId, d, now());
}
const getFile = (userId, p) => db.prepare('SELECT * FROM dav_files WHERE user_id = ? AND path = ?').get(userId, p);
function isDir(userId, p) {
  if (p === '/') return true;
  if (db.prepare('SELECT 1 FROM dav_dirs WHERE user_id = ? AND path = ?').get(userId, p)) return true;
  return !!db.prepare("SELECT 1 FROM dav_files WHERE user_id = ? AND path LIKE ? ESCAPE '\\' LIMIT 1").get(userId, `${likeEscape(p)}/%`);
}
const likeEscape = (s) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

function children(userId, dir) {
  const prefix = dir === '/' ? '/' : `${dir}/`;
  const like = `${likeEscape(prefix)}%`;
  const dirs = new Set(), files = [];
  for (const d of db.prepare("SELECT path FROM dav_dirs WHERE user_id = ? AND path LIKE ? ESCAPE '\\'").all(userId, like)) {
    const rest = d.path.slice(prefix.length);
    if (rest) dirs.add(prefix + rest.split('/')[0]);
  }
  for (const f of db.prepare("SELECT * FROM dav_files WHERE user_id = ? AND path LIKE ? ESCAPE '\\'").all(userId, like)) {
    const rest = f.path.slice(prefix.length);
    if (!rest.includes('/')) files.push(f);
    else dirs.add(prefix + rest.split('/')[0]);
  }
  return { dirs: [...dirs], files };
}

function propEntry(p, { dir, size = 0, mtime = now(), etag }) {
  const props = [
    `<d:displayname>${xml(p === '/' ? 'WebPhoto' : path.posix.basename(p))}</d:displayname>`,
    `<d:getlastmodified>${new Date(mtime).toUTCString()}</d:getlastmodified>`,
    dir ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/>',
  ];
  if (!dir) {
    props.push(`<d:getcontentlength>${size}</d:getcontentlength>`, `<d:getcontenttype>application/octet-stream</d:getcontenttype>`,
      `<d:getetag>"${etag || `${size}-${mtime}`}"</d:getetag>`);
  }
  return `<d:response><d:href>${xml(hrefOf(p, dir))}</d:href><d:propstat><d:prop>${props.join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}
const multistatus = (res, entries) => res.status(207).type('application/xml; charset=utf-8')
  .send(`<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`);

async function readBodyToTemp(req) {
  const tmp = path.join(config.cacheDir, 'tmp', `dav-${crypto.randomBytes(8).toString('hex')}`);
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > config.maxUploadBytes) return cb(Object.assign(new Error('File too large'), { status: 413 }));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(tmp));
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
  return { tmp, size };
}

davRouter.use(async (req, res, next) => {
  res.set('DAV', '1');
  res.set('MS-Author-Via', 'DAV');
  if (req.method === 'OPTIONS') {
    return res.set('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY').status(200).end();
  }
  authLimiter(req, res, next);
});

davRouter.use(async (req, res) => {
  const user = authenticate(req);
  if (user?.blocked) return res.set('Retry-After', String(user.blocked.retryAfter)).status(429).type('text').send(user.blocked.message);
  if (!user) return res.set('WWW-Authenticate', 'Basic realm="WebPhoto", charset="UTF-8"').status(401).type('text').send('App password required');
  const p = davPath(req.path);
  if (!p) return res.status(400).end();

  switch (req.method) {
    case 'PROPFIND': {
      req.resume();
      const depth = req.get('depth') === '0' ? 0 : 1;
      const f = getFile(user.id, p);
      if (f) return multistatus(res, [propEntry(p, { size: f.size, mtime: f.mtime })]);
      if (!isDir(user.id, p)) return res.status(404).end();
      const entries = [propEntry(p, { dir: true })];
      if (depth) {
        const { dirs, files } = children(user.id, p);
        for (const d of dirs) entries.push(propEntry(d, { dir: true }));
        for (const x of files) entries.push(propEntry(x.path, { size: x.size, mtime: x.mtime }));
      }
      return multistatus(res, entries);
    }
    case 'PROPPATCH': {
      req.resume();
      return multistatus(res, [`<d:response><d:href>${xml(hrefOf(p))}</d:href><d:propstat><d:prop/><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`]);
    }
    case 'MKCOL': {
      req.resume();
      if (getFile(user.id, p) || (p !== '/' && db.prepare('SELECT 1 FROM dav_dirs WHERE user_id = ? AND path = ?').get(user.id, p))) return res.status(405).end();
      ensureDirs(user.id, p);
      return res.status(201).end();
    }
    case 'PUT': {
      if (p === '/' || p.endsWith('/')) return res.status(405).end();
      if (!storageHealth().writable) { req.resume(); return res.status(503).type('text').send('Photo storage is unavailable'); }
      const { tmp, size } = await readBodyToTemp(req);
      const existed = !!getFile(user.id, p);
      try {
        let photoId = null;
        if (size > 0 && mediaKind(p)) {
          const mt = +req.get('x-oc-mtime');
          try {
            const { row, duplicate } = await ingestFile({
              file: tmp, owner: user, name: path.posix.basename(p), size,
              fallbackTime: Number.isFinite(mt) && mt > 0 ? mt * 1000 : now(),
            });
            photoId = row.id;
            if (!duplicate) audit({ user, ip: req.ip }, 'upload_webdav', row.rel_path);
          } catch (e) {
            if (e.status !== 415) throw e; // unreadable media: keep the entry so the app doesn't retry forever
          }
        }
        ensureDirs(user.id, parentOf(p));
        db.prepare(`INSERT INTO dav_files (user_id, path, photo_id, size, mtime) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, path) DO UPDATE SET photo_id = excluded.photo_id, size = excluded.size, mtime = excluded.mtime`)
          .run(user.id, p, photoId, size, now());
        if (req.get('x-oc-mtime')) res.set('X-OC-MTime', 'accepted');
        return res.status(existed ? 204 : 201).end();
      } finally {
        fsp.unlink(tmp).catch(() => {});
      }
    }
    case 'GET':
    case 'HEAD': {
      const f = getFile(user.id, p);
      if (!f) {
        if (isDir(user.id, p)) return res.type('text').send('WebPhoto backup folder. Use a WebDAV client to browse.');
        return res.status(404).end();
      }
      const photo = f.photo_id && db.prepare('SELECT rel_path FROM photos WHERE id = ? AND owner_id = ? AND locked = 0 AND deleted_at IS NULL').get(f.photo_id, LIB);
      if (!photo) return res.status(404).end();
      return res.sendFile(resolveSafe(photo.rel_path), { dotfiles: 'allow', headers: { 'Content-Type': 'application/octet-stream' } });
    }
    case 'DELETE': {
      req.resume();
      if (p === '/') return res.status(403).end();
      const like = `${likeEscape(p)}/%`;
      const n = db.prepare('DELETE FROM dav_files WHERE user_id = ? AND path = ?').run(user.id, p).changes
        + db.prepare("DELETE FROM dav_files WHERE user_id = ? AND path LIKE ? ESCAPE '\\'").run(user.id, like).changes
        + db.prepare("DELETE FROM dav_dirs WHERE user_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')").run(user.id, p, like).changes;
      return res.status(n ? 204 : 404).end();
    }
    case 'MOVE':
    case 'COPY': {
      req.resume();
      let dest;
      try { dest = davPath(new URL(req.get('destination') || '', 'http://x').pathname.replace(/^\/dav(?=\/|$)/, '')); } catch { dest = null; }
      if (!dest || dest === '/' || dest === p) return res.status(400).end();
      const overwrite = (req.get('overwrite') || 'T').toUpperCase() !== 'F';
      const f = getFile(user.id, p);
      const destExists = !!getFile(user.id, dest) || isDir(user.id, dest);
      if (destExists && !overwrite) return res.status(412).end();
      db.transaction(() => {
        if (destExists) {
          db.prepare('DELETE FROM dav_files WHERE user_id = ? AND path = ?').run(user.id, dest);
        }
        ensureDirs(user.id, parentOf(dest));
        if (f) {
          db.prepare('INSERT OR REPLACE INTO dav_files (user_id, path, photo_id, size, mtime) VALUES (?, ?, ?, ?, ?)').run(user.id, dest, f.photo_id, f.size, f.mtime);
          if (req.method === 'MOVE') db.prepare('DELETE FROM dav_files WHERE user_id = ? AND path = ?').run(user.id, p);
        } else if (isDir(user.id, p)) {
          const like = `${likeEscape(p)}/%`;
          for (const x of db.prepare("SELECT * FROM dav_files WHERE user_id = ? AND path LIKE ? ESCAPE '\\'").all(user.id, like)) {
            db.prepare('INSERT OR REPLACE INTO dav_files (user_id, path, photo_id, size, mtime) VALUES (?, ?, ?, ?, ?)').run(user.id, dest + x.path.slice(p.length), x.photo_id, x.size, x.mtime);
          }
          for (const d of db.prepare("SELECT path FROM dav_dirs WHERE user_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')").all(user.id, p, like)) {
            ensureDirs(user.id, dest + d.path.slice(p.length));
          }
          if (req.method === 'MOVE') {
            db.prepare("DELETE FROM dav_files WHERE user_id = ? AND path LIKE ? ESCAPE '\\'").run(user.id, like);
            db.prepare("DELETE FROM dav_dirs WHERE user_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')").run(user.id, p, like);
          }
        } else {
          throw Object.assign(new Error('Not found'), { status: 404 });
        }
      })();
      return res.status(destExists ? 204 : 201).end();
    }
    default:
      req.resume();
      return res.status(405).set('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY').end();
  }
});

// Errors inside DAV return plain status codes (DAV clients don't read JSON).
// eslint-disable-next-line no-unused-vars
davRouter.use((err, _req, res, _next) => {
  if (err.status !== 413 && err.status !== 404) console.warn('[dav]', err.message);
  if (!res.headersSent) res.status(err.status || 500).type('text').send(err.status ? err.message : 'Server error');
});
