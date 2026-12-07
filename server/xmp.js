// XMP sidecars: a small "<file>.xmp" next to each original on the NAS holding what
// WebPhoto knows about it — caption, tags, favourite, albums, date, location — in the
// standard format darktable, digiKam, Immich and others read (named photo.jpg.xmp). The files
// on the share then carry that information even without WebPhoto's database.
//
// Safety: an existing .xmp that WebPhoto didn't write (e.g. from Lightroom) is never
// overwritten. Sidecars are written in the background after changes; every photo
// starts out "dirty", so an existing library is written once, gradually.
import fsp from 'node:fs/promises';
import { db, getSetting } from './db.js';
import { resolveSafe, storageHealth } from './storage.js';

const MARK = 'WebPhoto';
// Admin setting: 'off' (default), 'managed' (only files WebPhoto stored itself) or 'all'
// (also next to files indexed in place from your own folders).
export const sidecarMode = () => getSetting('xmp_sidecars') || 'off';
const enabled = () => sidecarMode() !== 'off';

db.exec('CREATE INDEX IF NOT EXISTS idx_photos_xmp_dirty ON photos(xmp_dirty) WHERE xmp_dirty = 1');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sidecarPath = (p) => `${resolveSafe(p.rel_path)}.xmp`;

/** EXIF-style XMP GPS coordinate: 41,54.1680N */
function gpsCoord(v, pos, neg) {
  const a = Math.abs(v);
  const deg = Math.floor(a);
  return `${deg},${((a - deg) * 60).toFixed(4)}${v >= 0 ? pos : neg}`;
}
/** taken_at is wall-clock time stored as if UTC → "2024-06-10T12:13:20" (no zone, as cameras write it). */
const isoLocal = (t) => new Date(t).toISOString().slice(0, 19);

export function buildXmp(p, tags, albums) {
  const bag = (items) => `<rdf:Bag>${items.map((x) => `<rdf:li>${esc(x)}</rdf:li>`).join('')}</rdf:Bag>`;
  const props = [];
  if (p.description) props.push(`<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${esc(p.description)}</rdf:li></rdf:Alt></dc:description>`);
  if (tags.length) props.push(`<dc:subject>${bag(tags)}</dc:subject>`);
  const hier = [...tags, ...albums.map((a) => `Albums|${a.replace(/\|/g, '/')}`)];
  if (hier.length) props.push(`<lr:hierarchicalSubject>${bag(hier)}</lr:hierarchicalSubject>`);
  const attrs = [
    `xmp:CreatorTool="${MARK}"`,
    `xmp:MetadataDate="${new Date().toISOString().slice(0, 19)}Z"`,
    p.favorite ? 'xmp:Rating="5"' : null,
    p.taken_at ? `exif:DateTimeOriginal="${isoLocal(p.taken_at)}" photoshop:DateCreated="${isoLocal(p.taken_at)}"` : null,
    p.gps_lat != null && p.gps_lng != null ? `exif:GPSLatitude="${gpsCoord(p.gps_lat, 'N', 'S')}" exif:GPSLongitude="${gpsCoord(p.gps_lng, 'E', 'W')}"` : null,
    p.place_city ? `photoshop:City="${esc(p.place_city)}"` : null,
    p.place_region ? `photoshop:State="${esc(p.place_region)}"` : null,
    p.place_country ? `photoshop:Country="${esc(p.place_country)}"` : null,
    p.archived ? 'webphoto:Archived="True"' : null,
  ].filter(Boolean).join('\n    ');
  return `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="${MARK}">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:webphoto="https://github.com/prezmc/webphoto/ns/1.0/"
    ${attrs}>
   ${props.join('\n   ')}
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
}

/** Read caption, tags and favourite from an existing sidecar (for photos indexed in place). */
export async function readSidecar(absFile) {
  let text;
  try { text = await fsp.readFile(`${absFile}.xmp`, 'utf8'); } catch { return null; }
  const un = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
  const desc = text.match(/<dc:description>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/);
  const subj = text.match(/<dc:subject>([\s\S]*?)<\/dc:subject>/);
  const rating = text.match(/xmp:Rating(?:="|>)(-?\d)/);
  return {
    description: desc ? un(desc[1]) || null : null,
    tags: subj ? [...subj[1].matchAll(/<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/g)].map((m) => un(m[1])).filter(Boolean) : [],
    favorite: rating ? +rating[1] >= 5 : false,
  };
}

async function writeOne(p) {
  const file = sidecarPath(p);
  try {
    const existing = await fsp.readFile(file, 'utf8');
    if (!existing.includes(`xmp:CreatorTool="${MARK}"`) && !existing.includes(`<xmp:CreatorTool>${MARK}<`)) return 'foreign';
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const tags = db.prepare('SELECT t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ? ORDER BY t.name').all(p.id).map((t) => t.name);
  const albums = db.prepare('SELECT a.title FROM album_photos ap JOIN albums a ON a.id = ap.album_id WHERE ap.photo_id = ? ORDER BY a.title').all(p.id).map((a) => a.title);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, buildXmp(p, tags, albums));
  await fsp.rename(tmp, file);
  return 'written';
}

const stats = { written: 0, skippedForeign: 0, failed: 0 };
let running = false, timer = null;

/** Changes mark sidecars dirty via SQL triggers (db.js); this just writes them sooner. */
export function queueSidecars(ids) {
  if (ids?.length) schedule(1500);
}
function schedule(ms) {
  if (!enabled()) return;
  clearTimeout(timer);
  timer = setTimeout(flush, ms);
  timer.unref?.();
}
export function startSidecarWriter() {
  schedule(45000);
  setInterval(() => schedule(1000), 2 * 60000).unref();
}
/** Called when the admin changes the mode: start writing right away. */
export const sidecarModeChanged = () => schedule(1000);

async function flush() {
  if (running || !enabled()) return;
  const h = storageHealth();
  if (!h.online || !h.writable) return schedule(5 * 60000);
  running = true;
  try {
    const scope = sidecarMode() === 'all' ? '' : 'AND managed = 1';
    const next = db.prepare(`SELECT * FROM photos WHERE xmp_dirty = 1 AND deleted_at IS NULL AND live_photo_id IS NULL ${scope} LIMIT 200`);
    const clean = db.prepare('UPDATE photos SET xmp_dirty = 0 WHERE id = ?');
    while (true) {
      const batch = next.all();
      if (!batch.length) break;
      for (const p of batch) {
        try {
          const r = await writeOne(p);
          if (r === 'foreign') stats.skippedForeign++; else stats.written++;
        } catch { stats.failed++; }
        clean.run(p.id);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    running = false;
  }
}

/** Remove a sidecar WebPhoto wrote (when its photo is deleted for good). */
export async function removeSidecar(p) {
  try {
    const file = sidecarPath(p);
    const text = await fsp.readFile(file, 'utf8');
    if (text.includes(`xmp:CreatorTool="${MARK}"`)) await fsp.unlink(file);
  } catch {}
}

export function sidecarStats() {
  const scope = sidecarMode() === 'all' ? '' : 'AND managed = 1';
  const pending = sidecarMode() === 'off' ? 0 : db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE xmp_dirty = 1 AND deleted_at IS NULL AND live_photo_id IS NULL ${scope}`).get().n;
  return { mode: sidecarMode(), pending, ...stats };
}
