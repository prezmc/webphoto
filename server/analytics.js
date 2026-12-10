// Usage analytics for what visitors see: public and link-shared albums, the public gallery
// list (/explore), photos opened, downloads, and albums shown on other websites (the
// WordPress plugin). Signed-in people are never recorded.
//
// Privacy:
// - No IP address is stored. Each visitor is a hash of IP + browser with a salt that changes
//   every day and is then forgotten, so a visitor can be counted once a day but never
//   followed from one day to the next or traced back to an address.
// - The country comes from a local database (DB-IP Lite) when one is installed; nothing is
//   looked up online.
// - Visitors whose browser asks not to be tracked (Do Not Track / Global Privacy Control) are
//   counted, but nothing else about them is kept: no visitor hash, referrer, device or country.
// - Raw events are kept for the retention period (Admin → Analytics), then folded into
//   per-day totals.
//
// Recording never blocks a request: events are queued in memory and written in batches.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Reader } from 'mmdb-lib';
import { config } from './config.js';
import { db, getSetting, setSetting } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS analytics_events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,         -- album | photo | download | zip | explore | embed
  album_id TEXT,
  photo_id TEXT,
  source TEXT NOT NULL,       -- direct | internal | website | search | social | embed | private
  ref_host TEXT,
  ref_path TEXT,
  visitor TEXT,
  device TEXT,                -- desktop | mobile | tablet
  country TEXT
);
CREATE INDEX IF NOT EXISTS analytics_events_day ON analytics_events(day);
CREATE INDEX IF NOT EXISTS analytics_events_album ON analytics_events(album_id, day);
CREATE INDEX IF NOT EXISTS analytics_events_photo ON analytics_events(photo_id, day);
CREATE TABLE IF NOT EXISTS analytics_daily (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  album_id TEXT,
  photo_id TEXT,
  source TEXT NOT NULL,
  ref_host TEXT,
  device TEXT,
  country TEXT,
  views INTEGER NOT NULL,
  visitors INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_daily_day ON analytics_daily(day);
CREATE INDEX IF NOT EXISTS analytics_daily_album ON analytics_daily(album_id, day);
CREATE INDEX IF NOT EXISTS analytics_daily_photo ON analytics_daily(photo_id, day);
CREATE TABLE IF NOT EXISTS analytics_days (
  day TEXT PRIMARY KEY,
  views INTEGER NOT NULL,
  visitors INTEGER NOT NULL
);
`);

export const KINDS = ['album', 'photo', 'download', 'zip', 'explore', 'embed'];
const DEDUPE_MS = 30 * 60000; // the same visitor seeing the same thing again within this counts once

// ---- settings ----

export function analyticsSettings() {
  const days = +getSetting('analytics_retention_days');
  return {
    enabled: getSetting('analytics_enabled') !== '0',
    retentionDays: Number.isInteger(days) && days >= 7 ? days : 90,
  };
}
export function setAnalyticsSettings({ enabled, retentionDays }) {
  if (enabled !== undefined) setSetting('analytics_enabled', enabled ? '1' : '0');
  if (retentionDays !== undefined) {
    const d = Number(retentionDays);
    if (!Number.isInteger(d) || d < 7 || d > 3650) throw Object.assign(new Error('Keep detailed events for 7 to 3650 days'), { status: 400 });
    setSetting('analytics_retention_days', String(d));
  }
  return analyticsSettings();
}

// ---- days, in the server's time zone (TZ) ----

const pad = (n) => String(n).padStart(2, '0');
export const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return dayOf(new Date(y, m - 1, d + n, 12).getTime()); };

// ---- visitors: daily salt, then forgotten ----

let salt = null;
function saltFor(day) {
  if (salt?.day === day) return salt.value;
  const [d, v] = String(getSetting('analytics_salt') || '').split(':');
  if (d === day && v) salt = { day, value: v };
  else { salt = { day, value: crypto.randomBytes(16).toString('hex') }; setSetting('analytics_salt', `${day}:${salt.value}`); }
  return salt.value;
}
const visitorHash = (day, ip, ua) => crypto.createHash('sha256').update(`${saltFor(day)}|${ip}|${ua}`).digest('base64url').slice(0, 16);

// ---- country (optional local database) ----

const GEO_PATHS = [process.env.GEOIP_DB, '/usr/share/webphoto/dbip-country-lite.mmdb', path.join(config.dataDir, 'dbip-country-lite.mmdb')].filter(Boolean);
let geo;
function geoReader() {
  if (geo !== undefined) return geo;
  geo = null;
  for (const f of GEO_PATHS) {
    try { geo = { reader: new Reader(fs.readFileSync(f)), file: f, builtAt: null }; break; } catch {}
  }
  if (geo) {
    const m = geo.reader.metadata;
    const e = m?.buildEpoch;
    const t = e instanceof Date ? e : e ? new Date(Number(e) * 1000) : null;
    geo.builtAt = t && !Number.isNaN(t.getTime()) ? t.toISOString().slice(0, 10) : null;
    console.log(`[analytics] country lookup from ${geo.file}`);
  }
  return geo;
}
function countryOf(ip) {
  const g = geoReader();
  if (!g || !ip) return null;
  try {
    const rec = g.reader.get(String(ip).replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, ''));
    const cc = rec?.country?.iso_code || rec?.country_code || null;
    return cc && /^[A-Z]{2}$/.test(cc) ? cc : null;
  } catch { return null; }
}
export const geoStatus = () => { const g = geoReader(); return g ? { available: true, builtAt: g.builtAt } : { available: false }; };

// ---- user agents ----

const BOT = /bot|crawl|spider|slurp|scrape|fetch|preview|facebookexternalhit|embedly|quora link|whatsapp|telegram|skype|discord|slack|vkshare|w3c_validator|lighthouse|pagespeed|headless|phantomjs|puppeteer|playwright|selenium|curl|wget|python|httpclient|http-client|okhttp|axios|node-fetch|undici|go-http|java\/|libwww|perl|ruby|php\/|wordpress|monitor|uptime|pingdom|statuscake|feed|rss|validator|archive/i;
export const isBot = (ua) => !ua || ua.length < 20 || BOT.test(ua);
export function deviceOf(ua) {
  if (/iPad|Tablet|PlayBook|Silk|Android(?!.*Mobile)/i.test(ua) || (/Macintosh/.test(ua) && /Mobile\//.test(ua))) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|Windows Phone|BlackBerry|Opera Mini/i.test(ua)) return 'mobile';
  return 'desktop';
}

// ---- where from ----

const SEARCH = /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com|yandex\.[a-z]+|baidu\.com|ecosia\.org|search\.brave\.com|startpage\.com|qwant\.com|kagi\.com)$/;
const SOCIAL = /(^|\.)(facebook\.com|fb\.com|instagram\.com|t\.co|twitter\.com|x\.com|reddit\.com|pinterest\.[a-z.]+|linkedin\.com|lnkd\.in|threads\.net|bsky\.app|mastodon\.[a-z.]+|tiktok\.com|youtube\.com|whatsapp\.com|messenger\.com)$/;

/** The host this server is reached at (as the browser sees it). */
const ownHost = (req) => String(req.hostname || '').toLowerCase();

function parseRef(ref) {
  try {
    const u = new URL(String(ref));
    if (!/^https?:$/.test(u.protocol)) return null;
    // A path only, never a query string (it may hold someone's search or a token).
    return { host: u.hostname.toLowerCase().replace(/^www\./, ''), path: u.pathname.slice(0, 200) || '/' };
  } catch { return null; }
}
/** Classify a referrer: { source, host, path }. */
function classify(req, ref) {
  const r = ref && parseRef(ref);
  if (!r) return { source: 'direct', host: null, path: null };
  if (r.host === ownHost(req).replace(/^www\./, '')) return { source: 'internal', host: null, path: null };
  if (SEARCH.test(r.host)) return { source: 'search', host: r.host, path: null };
  if (SOCIAL.test(r.host)) return { source: 'social', host: r.host, path: null };
  return { source: 'website', host: r.host, path: r.path };
}

/** True when a request's Referer is another site: an image shown on someone's web page. */
export function embedReferrer(req) {
  const r = parseRef(req.get('referer'));
  if (!r || r.host === ownHost(req).replace(/^www\./, '')) return null;
  // The site's own editor previews (WordPress admin) aren't visitors.
  if (/^\/(wp-admin|wp-json|wp-login\.php)(\/|$)/.test(r.path)) return null;
  return r;
}

// ---- recording ----

const queue = [];
let flushTimer = null;
const recent = new Map(); // dedupe key → time

const insert = db.prepare(`INSERT INTO analytics_events (at, day, kind, album_id, photo_id, source, ref_host, ref_path, visitor, device, country)
  VALUES (@at, @day, @kind, @album_id, @photo_id, @source, @ref_host, @ref_path, @visitor, @device, @country)`);
const insertMany = db.transaction((rows) => { for (const r of rows) insert.run(r); });

export function flushAnalytics() {
  clearTimeout(flushTimer); flushTimer = null;
  if (!queue.length) return;
  const rows = queue.splice(0);
  try { insertMany(rows); } catch (e) { console.error('[analytics] write failed', e.message); }
}
function enqueue(row) {
  queue.push(row);
  if (queue.length >= 200) flushAnalytics();
  else if (!flushTimer) { flushTimer = setTimeout(flushAnalytics, 2000); flushTimer.unref?.(); }
}

/**
 * Record what a visitor saw. Does nothing for signed-in people, bots, prefetches, or while
 * analytics is turned off.
 *   kind: album | photo | download | zip | explore | embed
 *   ref: the page the visitor came from (the browser's document.referrer), when known
 *   source: force a source ('internal' for clicks within WebPhoto, 'embed' for other sites)
 */
export function recordView(req, { kind, albumId = null, photoId = null, ref = null, source = null, refHost = null, refPath = null }) {
  try {
    if (req.user || req.apiKey) return;
    if (!KINDS.includes(kind)) return;
    const ua = String(req.get('user-agent') || '');
    if (isBot(ua)) return;
    if (/prefetch|prerender/i.test(`${req.get('purpose') || ''} ${req.get('sec-purpose') || ''}`)) return;
    if (!analyticsSettings().enabled) return;

    const at = Date.now();
    const day = dayOf(at);
    const visitor = visitorHash(day, req.ip, ua);
    // The same visitor seeing the same thing again soon (reloads, arrowing back and forth) counts once.
    const key = `${visitor}|${kind}|${albumId}|${photoId}|${refHost || ''}`;
    const seen = recent.get(key);
    if (seen && at - seen < DEDUPE_MS) return;
    recent.set(key, at);
    if (recent.size > 50000) for (const [k, t] of recent) { if (at - t > DEDUPE_MS || recent.size > 40000) recent.delete(k); else break; }

    const quiet = req.get('dnt') === '1' || req.get('sec-gpc') === '1';
    if (quiet) {
      enqueue({ at, day, kind, album_id: albumId, photo_id: photoId, source: 'private', ref_host: null, ref_path: null, visitor: null, device: null, country: null });
      return;
    }
    let from;
    if (source === 'embed') from = { source: 'embed', host: refHost, path: refPath };
    else if (source === 'internal') from = { source: 'internal', host: null, path: null };
    else from = classify(req, ref);
    enqueue({ at, day, kind, album_id: albumId, photo_id: photoId, source: from.source, ref_host: from.host, ref_path: from.path,
      visitor, device: deviceOf(ua), country: countryOf(req.ip) });
  } catch (e) {
    console.error('[analytics]', e.message);
  }
}

// ---- retention: fold old events into daily totals ----

export function rollupAnalytics() {
  flushAnalytics();
  const cutoff = addDays(dayOf(Date.now()), -analyticsSettings().retentionDays);
  db.transaction(() => {
    db.prepare(`INSERT INTO analytics_daily (day, kind, album_id, photo_id, source, ref_host, device, country, views, visitors)
      SELECT day, kind, album_id, photo_id, source, ref_host, device, country, COUNT(*), COUNT(DISTINCT visitor)
      FROM analytics_events WHERE day < ? GROUP BY day, kind, album_id, photo_id, source, ref_host, device, country`).run(cutoff);
    db.prepare(`INSERT OR REPLACE INTO analytics_days (day, views, visitors)
      SELECT day, COUNT(*), COUNT(DISTINCT visitor) FROM analytics_events WHERE day < ? GROUP BY day`).run(cutoff);
    const n = db.prepare('DELETE FROM analytics_events WHERE day < ?').run(cutoff).changes;
    if (n) console.log(`[analytics] folded ${n} events older than ${cutoff} into daily totals`);
  })();
}

export function clearAnalytics() {
  queue.length = 0;
  recent.clear();
  db.exec('DELETE FROM analytics_events; DELETE FROM analytics_daily; DELETE FROM analytics_days;');
}

// ---- reports ----

/** Everything in a date range, raw and rolled up, as rows with a views column. */
const ALL = `(SELECT day, kind, album_id, photo_id, source, ref_host, ref_path, device, country, 1 AS views FROM analytics_events WHERE day BETWEEN @from AND @to
  UNION ALL
  SELECT day, kind, album_id, photo_id, source, ref_host, NULL, device, country, views FROM analytics_daily WHERE day BETWEEN @from AND @to)`;

function visitorsByDay(range) {
  return db.prepare(`SELECT day, COUNT(DISTINCT visitor) AS visitors FROM analytics_events WHERE day BETWEEN @from AND @to AND visitor IS NOT NULL GROUP BY day
    UNION ALL SELECT day, visitors FROM analytics_days WHERE day BETWEEN @from AND @to`).all(range);
}

function totals(range) {
  const t = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const r of db.prepare(`SELECT kind, SUM(views) AS n FROM ${ALL} GROUP BY kind`).all(range)) t[r.kind] = r.n;
  t.visitors = visitorsByDay(range).reduce((s, r) => s + r.visitors, 0);
  t.downloads = t.download + t.zip;
  return t;
}

export function analyticsReport({ from, to }) {
  flushAnalytics();
  const range = { from, to };
  const span = Math.round((new Date(to) - new Date(from)) / 86400000) + 1;
  const prev = { from: addDays(from, -span), to: addDays(from, -1) };

  const byDay = new Map();
  for (let d = from; d <= to; d = addDays(d, 1)) byDay.set(d, { day: d, album: 0, photo: 0, embed: 0, explore: 0, downloads: 0, visitors: 0 });
  for (const r of db.prepare(`SELECT day, kind, SUM(views) AS n FROM ${ALL} GROUP BY day, kind`).all(range)) {
    const o = byDay.get(r.day); if (!o) continue;
    if (r.kind === 'download' || r.kind === 'zip') o.downloads += r.n; else o[r.kind] += r.n;
  }
  for (const r of visitorsByDay(range)) { const o = byDay.get(r.day); if (o) o.visitors += r.visitors; }

  const group = (col, where = '1', limit = 12) => db.prepare(`SELECT ${col} AS k, SUM(views) AS n FROM ${ALL} WHERE ${where} GROUP BY k ORDER BY n DESC LIMIT ${limit}`).all(range);

  const topPhotos = db.prepare(`SELECT x.photo_id AS id, x.album_id AS albumId, SUM(x.views) AS views, p.version, p.filename, p.width, p.height, p.deleted_at,
      a.title AS albumTitle
    FROM ${ALL} x LEFT JOIN photos p ON p.id = x.photo_id LEFT JOIN albums a ON a.id = x.album_id
    WHERE x.kind = 'photo' AND x.photo_id IS NOT NULL GROUP BY x.photo_id ORDER BY views DESC LIMIT 12`).all(range)
    .map((r) => ({ id: r.id, albumId: r.albumId, albumTitle: r.albumTitle, views: r.views, version: r.version, filename: r.filename,
      width: r.width, height: r.height, gone: r.version == null || r.deleted_at != null }));

  const topAlbums = db.prepare(`SELECT x.album_id AS id, a.title, a.visibility, a.slug, a.share_token AS token,
      SUM(CASE WHEN x.kind = 'album' THEN x.views ELSE 0 END) AS albumViews,
      SUM(CASE WHEN x.kind = 'photo' THEN x.views ELSE 0 END) AS photoViews,
      SUM(CASE WHEN x.kind = 'embed' THEN x.views ELSE 0 END) AS embedViews,
      SUM(CASE WHEN x.kind IN ('download', 'zip') THEN x.views ELSE 0 END) AS downloads,
      SUM(x.views) AS total
    FROM ${ALL} x LEFT JOIN albums a ON a.id = x.album_id
    WHERE x.album_id IS NOT NULL GROUP BY x.album_id ORDER BY total DESC LIMIT 15`).all(range)
    .map(({ token, ...r }) => ({ ...r, gone: r.title == null, shared: !!token }));

  return {
    from, to, previous: prev,
    totals: totals(range),
    previousTotals: totals(prev),
    days: [...byDay.values()],
    topPhotos,
    topAlbums,
    sources: group('source', "kind <> 'embed'", 10),
    referrers: db.prepare(`SELECT ref_host AS host, source, SUM(views) AS n FROM ${ALL} WHERE ref_host IS NOT NULL AND kind <> 'embed' GROUP BY ref_host ORDER BY n DESC LIMIT 12`).all(range),
    websites: db.prepare(`SELECT ref_host AS host, SUM(CASE WHEN kind = 'embed' THEN views ELSE 0 END) AS shown, SUM(CASE WHEN kind = 'photo' THEN views ELSE 0 END) AS opened
      FROM ${ALL} WHERE source = 'embed' AND ref_host IS NOT NULL GROUP BY ref_host ORDER BY shown + opened DESC LIMIT 12`).all(range),
    pages: db.prepare(`SELECT ref_host AS host, ref_path AS path, COUNT(*) AS n FROM analytics_events
      WHERE day BETWEEN @from AND @to AND source = 'embed' AND kind = 'embed' AND ref_path IS NOT NULL GROUP BY ref_host, ref_path ORDER BY n DESC LIMIT 12`).all(range),
    devices: group('device', 'device IS NOT NULL', 5),
    countries: group('country', 'country IS NOT NULL', 15),
    geo: geoStatus(),
    settings: analyticsSettings(),
    oldestEvent: db.prepare('SELECT MIN(day) AS d FROM analytics_events').get().d,
  };
}

/** View counts for one album or photo, all time and the last 30 days (shown to admins). */
export function viewCounts({ albumId, photoId }) {
  flushAnalytics();
  const today = dayOf(Date.now());
  const col = albumId ? 'album_id' : 'photo_id';
  const id = albumId || photoId;
  const q = db.prepare(`SELECT kind, SUM(views) AS n FROM (
      SELECT kind, 1 AS views FROM analytics_events WHERE ${col} = @id AND day >= @from
      UNION ALL SELECT kind, views FROM analytics_daily WHERE ${col} = @id AND day >= @from) GROUP BY kind`);
  const read = (from) => {
    const o = { album: 0, photo: 0, embed: 0, downloads: 0 };
    for (const r of q.all({ id, from })) { if (r.kind === 'download' || r.kind === 'zip') o.downloads += r.n; else if (r.kind in o) o[r.kind] += r.n; }
    return o;
  };
  return { last30: read(addDays(today, -29)), allTime: read('0000-00-00'), enabled: analyticsSettings().enabled };
}

/** Whether visitors ever saw this album (it may no longer be shared). */
export const hadVisitors = (albumId) => !!(db.prepare('SELECT 1 FROM analytics_events WHERE album_id = ? LIMIT 1').get(albumId)
  || db.prepare('SELECT 1 FROM analytics_daily WHERE album_id = ? LIMIT 1').get(albumId));
