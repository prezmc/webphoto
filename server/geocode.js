// Offline reverse geocoding: GPS coordinates → "City, Region, Country", from a bundled
// copy of GeoNames' places with 1,000+ people (server/data/places.tsv.gz, CC BY 4.0).
// Nothing is sent anywhere.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { db } from './db.js';

const FILE = new URL('./data/places.tsv.gz', import.meta.url);
const MAX_KM = 40; // farther than this from any town (sea, wilderness) → country unknown

let grid = null;        // "latCell,lngCell" → [index…]
let lat, lng, names, cc, adm;
const countries = new Map(), regions = new Map();

function load() {
  if (grid) return;
  const text = zlib.gunzipSync(fs.readFileSync(FILE)).toString('utf8');
  const rows = text.split('\n');
  const n = rows.length;
  lat = new Float32Array(n); lng = new Float32Array(n); names = []; cc = []; adm = [];
  grid = new Map();
  let i = 0;
  for (const row of rows) {
    if (!row || row[0] === '#') continue;
    const f = row.split('\t');
    if (f[0] === 'C') { countries.set(f[1], f[2]); continue; }
    if (f[0] === 'A') { regions.set(f[1], f[2]); continue; }
    lat[i] = +f[0]; lng[i] = +f[1]; names[i] = f[2]; cc[i] = f[3]; adm[i] = f[4];
    const k = `${Math.floor(lat[i])},${Math.floor(lng[i])}`;
    (grid.get(k) || grid.set(k, []).get(k)).push(i);
    i++;
  }
}

function km(a1, o1, a2, o2) {
  const r = Math.PI / 180;
  const x = (o2 - o1) * r * Math.cos(((a1 + a2) / 2) * r), y = (a2 - a1) * r;
  return Math.sqrt(x * x + y * y) * 6371;
}

/** Nearest place to a coordinate: { city, region, country } or null. */
export function reverseGeocode(la, lo) {
  if (la == null || lo == null || !Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0)) return null;
  load();
  let best = -1, bestD = Infinity;
  const ci = Math.floor(la), cj = Math.floor(lo);
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
    let j = cj + dj;
    if (j < -180) j += 360; else if (j >= 180) j -= 360;
    for (const i of grid.get(`${ci + di},${j}`) || []) {
      const d = km(la, lo, lat[i], lng[i]);
      if (d < bestD) { bestD = d; best = i; }
    }
  }
  if (best < 0 || bestD > MAX_KM) return null;
  return { city: names[best], region: regions.get(`${cc[best]}.${adm[best]}`) || null, country: countries.get(cc[best]) || cc[best] };
}

/** Fill in place names for photos that have a location but no place yet. Returns how many were done. */
export function geocodeMissing(limit = 5000) {
  const rows = db.prepare(`SELECT id, gps_lat, gps_lng FROM photos WHERE place_country IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL LIMIT ?`).all(limit);
  if (!rows.length) return 0;
  const set = db.prepare('UPDATE photos SET place_city = ?, place_region = ?, place_country = ? WHERE id = ?');
  db.transaction(() => {
    for (const r of rows) {
      const p = reverseGeocode(r.gps_lat, r.gps_lng);
      set.run(p?.city ?? null, p?.region ?? null, p?.country ?? '', r.id); // '' = looked up, nothing near
    }
  })();
  return rows.length;
}

let timer = null;
/** Geocode in the background, soon after something changes (imports, edits) and once at startup. */
export function nudgeGeocoder(delay = 3000) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try { while (geocodeMissing() === 5000); } catch (e) { console.warn('[places]', e.message); }
  }, delay);
  timer.unref?.();
}
