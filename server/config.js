import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(+v) ? +v : d);

// Express "trust proxy": true/false, a hop count (1, 2…), or a comma-separated
// list of IPs/subnets/names (loopback, 10.0.0.0/8…). Env values are strings.
function parseTrustProxy(v) {
  const s = (v || '').trim().toLowerCase();
  if (!s || ['false', 'no', 'off', '0'].includes(s)) return false;
  if (['true', 'yes', 'on'].includes(s)) return true;
  if (/^\d+$/.test(s)) return +s;
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

export const config = {
  appName: env.APP_NAME || 'WebPhoto',
  version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  // Set at image build time, so you can tell which build a server is running.
  commit: (env.WEBPHOTO_COMMIT || 'dev').slice(0, 7),
  builtAt: env.WEBPHOTO_BUILD_DATE || null,
  // Tell admins when a newer image is published (see updates.js). Asks the registry twice a day.
  updateCheck: env.UPDATE_CHECK !== 'false',
  updateImage: env.UPDATE_IMAGE || 'prezmc/webphoto',
  updateRepo: env.UPDATE_IMAGE ? '' : 'prezmc/webphoto',
  updateRegistry: (env.UPDATE_REGISTRY || 'https://ghcr.io').replace(/\/+$/, ''),
  updateFirstDelayMs: 20000,
  port: num(env.PORT, 8080),
  host: env.HOST || '0.0.0.0',

  // Originals live on the NAS (SMB/CIFS mount). Never put the database here.
  storageRoot: path.resolve(env.STORAGE_ROOT || './data/photos'),
  // Fast local disk for rendered thumbnails/previews.
  cacheDir: path.resolve(env.CACHE_DIR || './data/cache'),
  // SQLite database + secrets. Must be local disk (SQLite locking is unreliable over SMB).
  dataDir: path.resolve(env.DATA_DIR || './data/db'),

  cacheMaxBytes: num(env.CACHE_MAX_MB, 5120) * 1024 * 1024,
  memCacheBytes: num(env.MEM_CACHE_MB, 128) * 1024 * 1024,
  maxUploadBytes: num(env.MAX_UPLOAD_MB, 2048) * 1024 * 1024,
  videoCacheBytes: num(env.VIDEO_CACHE_MB, 10240) * 1024 * 1024,
  renderConcurrency: num(env.RENDER_CONCURRENCY, Math.max(2, Math.min(8, os.cpus().length))),

  cookieSecure: env.COOKIE_SECURE === 'true',
  sessionDays: num(env.SESSION_DAYS, 30),
  trashDays: num(env.TRASH_DAYS, 30),
  trustProxy: parseTrustProxy(env.TRUST_PROXY),
  // Passkeys (WebAuthn). Empty = taken from each request's Host (fine for one hostname).
  // Set both when the app has several names, e.g. WEBAUTHN_RP_ID=photos.example.com and
  // WEBAUTHN_ORIGINS=https://photos.example.com,https://lan.photos.example.com (each origin's host must be
  // the RP ID or a subdomain of it). Passkeys are tied to the RP ID: changing it later orphans them.
  webauthnRpId: (env.WEBAUTHN_RP_ID || '').trim().toLowerCase(),
  webauthnOrigins: (env.WEBAUTHN_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
  storageHealthIntervalMs: num(env.STORAGE_CHECK_SECONDS, 30) * 1000,

  // Optional local ML service for smart (semantic) search. Empty = disabled.
  mlUrl: (env.ML_URL || '').replace(/\/+$/, ''),
  mlApiKey: env.ML_API_KEY || '',
  mlConcurrency: num(env.ML_INDEX_CONCURRENCY, 2),
  faceSearch: env.FACES !== 'false',
  // Render viewer-size previews in the background after upload so photos open instantly.
  prewarmPreviews: env.PREWARM_PREVIEWS !== 'false',
  prewarmMaxPercent: Math.min(95, Math.max(10, num(env.PREWARM_MAX_PERCENT, 80))),

  // Map tiles (the map view loads these in the browser). Any XYZ tile server works.
  mapTileUrl: env.MAP_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  mapAttribution: env.MAP_ATTRIBUTION || '© OpenStreetMap contributors',
};

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(path.join(config.cacheDir, 'tmp'), { recursive: true });

// Persistent server secret (signs share-unlock cookies).
const secretFile = path.join(config.dataDir, 'secret.key');
if (env.APP_SECRET) {
  config.secret = env.APP_SECRET;
} else {
  if (!fs.existsSync(secretFile)) {
    fs.writeFileSync(secretFile, crypto.randomBytes(48).toString('hex'), { mode: 0o600 });
  }
  config.secret = fs.readFileSync(secretFile, 'utf8').trim();
}
