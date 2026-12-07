import path from 'node:path';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import { config } from './config.js';
import { db, now, HttpError } from './db.js';
import { loadUser, csrfGuard, mfaPolicyGuard } from './auth.js';
import { pruneThrottle } from './throttle.js';
import { checkStorage, startHealthLoop, storageHealth } from './storage.js';
import { initCache } from './cache.js';
import { startPrewarm } from './prewarm.js';
import { purgePhotos } from './library.js';
import { startSmartIndexer } from './smart.js';
import authRoutes from './routes/auth.js';
import photoRoutes from './routes/photos.js';
import albumRoutes from './routes/albums.js';
import publicRoutes from './routes/public.js';
import adminRoutes from './routes/admin.js';
import lockedRoutes from './routes/locked.js';
import memoryRoutes from './routes/memories.js';
import peopleRoutes from './routes/people.js';
import duplicateRoutes from './routes/duplicates.js';
import tagRoutes from './routes/tags.js';
import keyRoutes from './routes/keys.js';
import { startSidecarWriter } from './xmp.js';
import { startHasher } from './duplicates.js';
import { pairExisting } from './live.js';
import { nudgeGeocoder } from './geocode.js';
import { davRouter } from './webdav.js';
import { startFaceIndexer } from './faces.js';
import { startWatchers } from './scanner.js';

// Allow the configured map tile host in img-src (e.g. https://tile.openstreetmap.org, or https://*.example.com for {s} subdomains).
function tileOrigins() {
  try {
    const u = new URL(config.mapTileUrl.replace('{s}', 'a').replace(/\{[xyzr]\}/g, '0'));
    return [config.mapTileUrl.includes('{s}') ? `${u.protocol}//*.${u.host.split('.').slice(1).join('.')}` : u.origin];
  } catch { return []; }
}

// Leaflet (map view) is served from node_modules instead of a CDN.
const nodeModules = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules');

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const app = express();
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', ...tileOrigins()],
      mediaSrc: ["'self'", 'blob:'],
      workerSrc: ["'self'"],
      manifestSrc: ["'self'"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  strictTransportSecurity: config.cookieSecure ? { maxAge: 15552000 } : false,
  referrerPolicy: { policy: 'same-origin' },
}));
// WebDAV for phone backup apps (HTTP Basic auth with app passwords; no cookies).
app.use('/dav', davRouter);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '5mb' }));
app.use(cookieParser());
app.use(loadUser);

// Behind a reverse proxy without TRUST_PROXY every visitor looks like the proxy, so rate limits
// and sign-in throttling would lump everyone together. Say so once.
let proxyWarned = false;
app.use((req, _res, next) => {
  if (!proxyWarned && !config.trustProxy && req.get('x-forwarded-for')) {
    proxyWarned = true;
    console.warn(`[security] Requests arrive through a proxy (X-Forwarded-For) but TRUST_PROXY is off, so every client appears as ${req.ip}. Set TRUST_PROXY (e.g. 1 for a single proxy hop) so rate limits see real client IPs.`);
  }
  next();
});

app.get('/healthz', (_req, res) => res.json({ ok: true, storage: storageHealth() }));
app.use('/api', csrfGuard, mfaPolicyGuard);
app.get('/api/storage', (req, res) => {
  const h = storageHealth();
  res.json({ online: h.online, writable: h.writable, reason: req.user ? h.reason : undefined });
});
app.use('/api/auth', authRoutes);
app.use('/api/photos', photoRoutes);
app.use('/api/albums', albumRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/locked', lockedRoutes);
app.use('/api/memories', memoryRoutes);
app.use('/api/people', peopleRoutes);
app.use('/api/duplicates', duplicateRoutes);
app.use('/api/tags', tagRoutes);
app.use('/api/keys', keyRoutes);
app.get('/api/config', (req, res) => res.json({ mapTileUrl: config.mapTileUrl, mapAttribution: config.mapAttribution }));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Share target fallback when the service worker isn't active yet.
app.post('/share-target', (_req, res) => res.redirect(303, '/backup'));
app.use('/vendor/leaflet', express.static(path.join(nodeModules, 'leaflet', 'dist'), { maxAge: '7d' }));
app.use('/vendor/webauthn', express.static(path.join(nodeModules, '@simplewebauthn', 'browser', 'esm'), { maxAge: '7d' }));
app.use('/vendor/markercluster', express.static(path.join(nodeModules, 'leaflet.markercluster', 'dist'), { maxAge: '7d' }));
app.use(express.static(publicDir, {
  index: false,
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-cache'); // revalidate via ETag so updates apply immediately
  },
}));
app.get('/{*splat}', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  let status = err.status || err.statusCode || 500;
  let message = err.message || 'Server error';
  if (err instanceof multer.MulterError) {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    if (err.code === 'LIMIT_FILE_SIZE') message = `File is larger than ${config.maxUploadBytes / 1048576} MB`;
  }
  if (status >= 500 && !(err instanceof HttpError)) {
    console.error(`[error] ${req.method} ${req.originalUrl}`, err);
    message = 'Something went wrong on the server';
  }
  if (res.headersSent) return res.destroy();
  res.status(status).json({ error: message, ...(err.extra || {}) });
});

// Housekeeping: empty old trash, drop expired sessions, trim the audit log, clean temp uploads.
async function maintenance() {
  try {
    const cutoff = now() - config.trashDays * 86400000;
    if (storageHealth().writable) {
      const rows = db.prepare('SELECT * FROM photos WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(cutoff);
      if (rows.length) { await purgePhotos(rows); console.log(`[maintenance] purged ${rows.length} trashed photos`); }
    }
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
    pruneThrottle();
    db.prepare('DELETE FROM audit_log WHERE at < ?').run(now() - 180 * 86400000);
    const tmp = path.join(config.cacheDir, 'tmp');
    for (const f of await fsp.readdir(tmp)) {
      const st = await fsp.stat(path.join(tmp, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 6 * 3600000) await fsp.unlink(path.join(tmp, f)).catch(() => {});
    }
  } catch (e) {
    console.error('[maintenance]', e);
  }
}

await initCache();
const st = await checkStorage();
console.log(`[storage] ${st.online ? (st.writable ? 'online' : 'READ-ONLY') : 'OFFLINE'} — ${st.reason}`);
startHealthLoop();
startSmartIndexer();
startFaceIndexer();
startWatchers();
startPrewarm();
startHasher();
startSidecarWriter();
nudgeGeocoder(5000);
try { pairExisting(); } catch (e) { console.warn('[live]', e.message); }
setInterval(maintenance, 3600000).unref();
setTimeout(maintenance, 15000).unref();

const server = app.listen(config.port, config.host, () => {
  console.log(`${config.appName} ${config.version} (build ${config.commit}${config.builtAt ? `, ${config.builtAt}` : ''}) listening on http://${config.host}:${config.port}`);
  console.log(`  storage: ${config.storageRoot}  cache: ${config.cacheDir}  data: ${config.dataDir}`);
});
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); });
}
