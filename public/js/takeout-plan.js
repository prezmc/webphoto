// Google Takeout rules shared by the server (export on the NAS) and the browser
// (export picked from your computer): which files are media, how sidecars match
// their photos, and which folders are albums. No Node or DOM APIs here.

export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.tif', '.tiff', '.avif']);
export const HEIC_EXT = new Set(['.heic', '.heif', '.hif']);
export const RAW_EXT = new Set(['.dng', '.cr2', '.cr3', '.crw', '.nef', '.nrw', '.arw', '.srf', '.sr2', '.raf', '.orf', '.rw2', '.pef', '.srw', '.x3f', '.3fr', '.iiq', '.erf', '.mrw', '.kdc', '.dcr', '.rwl']);
export const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.3gp', '.3g2', '.mts', '.m2ts', '.mpg', '.mpeg', '.wmv', '.flv']);
export const ALL_EXT = new Set([...IMAGE_EXT, ...HEIC_EXT, ...RAW_EXT, ...VIDEO_EXT]);

/** "Photos from 2019" folders hold everything from that year; they are not albums. */
export const YEAR_FOLDER = /^(photos from|fotos von|fotos de|photos de|foto dal|foto's uit|zdjęcia z|фото за|fotky z) \d{4}$/i;
/** Folders that are never albums. */
const SPECIAL_FOLDER = /^(trash|bin|papierkorb|corbeille|papelera|cestino|prullenbak|archive|archiv|archivo|archivio|failed videos)$/i;
const TRASH_FOLDER = /^(trash|bin|papierkorb|corbeille|papelera|cestino|prullenbak)$/i;
/** "IMG_1234-edited.jpg": Google's edited copy of IMG_1234.jpg. */
export const EDITED = /-(edited|bearbeitet|modifié|editado|modificato|bewerkt|redigerad|edytowane|изменено)(?=(\(\d+\))?\.[^.]+$)/i;

export const lower = (s) => s.toLocaleLowerCase('en');
export const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
export const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.');
export function extname(n) {
  const b = basename(n);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i) : '';
}
export const stemOf = (n) => n.slice(0, n.length - extname(n).length);
const withNumber = (name, n) => `${stemOf(name)}(${n})${extname(name)}`;

/** Fields we use from a sidecar, or null if the JSON isn't a photo sidecar. */
export function parseSidecar(j) {
  if (!j || typeof j !== 'object' || typeof j.title !== 'string') return null;
  if (!j.photoTakenTime && !j.creationTime) return null;
  const ts = +(j.photoTakenTime?.timestamp || j.creationTime?.timestamp);
  const geo = [j.geoData, j.geoDataExif].find((g) => g && (g.latitude || g.longitude));
  return {
    title: j.title,
    takenAt: Number.isFinite(ts) && ts > 0 ? ts * 1000 : null,
    lat: geo ? +geo.latitude : null,
    lng: geo ? +geo.longitude : null,
    description: typeof j.description === 'string' && j.description.trim() ? j.description.trim().slice(0, 2000) : null,
    favorite: j.favorited === true,
    archived: j.archived === true,
    trashed: j.trashed === true,
  };
}

/**
 * Match media files in one folder to their sidecars. Handles Takeout's quirks:
 *  - sidecar names: "a.jpg.json", "a.jpg.supplemental-metadata.json", and the same cut
 *    short to fit a 51-character limit ("a.jpg.supplemental-meta.json", "a.jp.json")
 *  - duplicate names: "a(1).jpg" ↔ "a.jpg(1).json" / "a.jpg.supplemental-metadata(1).json"
 *  - long file names cut short, matched through the sidecar's "title" (original name)
 *  - "-edited" copies and Live Photo videos share the original photo's sidecar.
 * sidecars: [{ name, data }] → returns lookup(mediaName) → data | null
 */
export function sidecarMatcher(sidecars) {
  const byKey = new Map();
  const byStem = new Map();
  const list = [];
  for (const { name, data } of sidecars) {
    const m = name.match(/\((\d+)\)\.json$/i);
    const key = m ? withNumber(data.title, m[1]) : data.title;
    if (!byKey.has(lower(key))) byKey.set(lower(key), data);
    if (!m && !byStem.has(lower(stemOf(data.title)))) byStem.set(lower(stemOf(data.title)), data);
    // What the sidecar's own file name says it belongs to, minus "(n)" and ".json".
    list.push({ base: lower(name.replace(/(\(\d+\))?\.json$/i, '')), num: m?.[1] || null, data });
  }
  return function lookup(mediaName) {
    const n = lower(mediaName);
    if (byKey.has(n)) return byKey.get(n);
    // Edited copy → the original's sidecar.
    const unedited = n.replace(EDITED, '');
    if (unedited !== n && byKey.has(unedited)) return byKey.get(unedited);
    // Live Photo video (IMG_1.MP4) → the photo's sidecar (IMG_1.HEIC).
    if (VIDEO_EXT.has(extname(n)) && byStem.has(stemOf(n))) return byStem.get(stemOf(n));
    // Sidecar file names cut short: "<media name>.supplemental-metadata" truncated.
    const num = n.match(/\((\d+)\)\.[^.]+$/)?.[1] || null;
    const plain = num ? n.replace(`(${num})`, '') : n;
    const full = `${plain}.supplemental-metadata`;
    let best = null;
    for (const s of list) {
      if (s.num !== num) continue;
      if (full.startsWith(s.base) && s.base.length >= Math.min(plain.length, 40) && (!best || s.base.length > best.base.length)) best = s;
    }
    if (best) return best.data;
    // Media file name cut short: the sidecar's title (original name) starts with it.
    const st = stemOf(plain);
    if (st.length >= 30) {
      for (const s of list) {
        if (s.num === num && lower(extname(s.data.title)) === extname(plain) && lower(s.data.title).startsWith(st)) return s.data;
      }
    }
    return null;
  };
}

/** Classify a folder: { album: title|null, description, skip: bool } */
export function folderKind(dirName, meta) {
  if (SPECIAL_FOLDER.test(dirName)) return { album: null, skip: TRASH_FOLDER.test(dirName) };
  if (YEAR_FOLDER.test(dirName)) return { album: null, skip: false };
  if (!meta) return { album: null, skip: false };
  const title = (typeof meta.title === 'string' && meta.title.trim()) || dirName;
  if (YEAR_FOLDER.test(title)) return { album: null, skip: false };
  return { album: title.slice(0, 120), description: typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim().slice(0, 2000) : null, skip: false };
}

/** Is this JSON an album's metadata.json (rather than a photo sidecar)? */
export const isAlbumMeta = (name, data) => name === 'metadata.json' && data?.title !== undefined && !data.photoTakenTime;

/**
 * Turn the folders of an export into an import plan.
 * folders: Map(dir → { sidecars: [{name, data}], meta, media: [item] }) where item has at least { name }.
 * Returns items in import order (year/unsorted folders first, so a photo's main copy is
 * the one imported and album folders mostly add album membership), each with:
 *   { ...item, dir, sidecar, album: {title, description}|null, skip: null|'trash'|'edited'|'live' }
 */
export function planImport(folders, { includeEdited = false, includeLiveVideos = true } = {}) {
  const out = [];
  const order = [...folders.entries()].map(([dir, f]) => [dir, f, folderKind(basename(dir), f.meta)])
    .sort(([, , a], [, , b]) => (a.album ? 1 : 0) - (b.album ? 1 : 0));
  for (const [dir, f, kind] of order) {
    const lookup = sidecarMatcher(f.sidecars);
    const stems = new Set(f.media.filter((m) => !VIDEO_EXT.has(lower(extname(m.name)))).map((m) => lower(stemOf(m.name))));
    for (const m of f.media) {
      const sidecar = lookup(m.name);
      const isEdited = EDITED.test(m.name);
      const isLiveVideo = VIDEO_EXT.has(lower(extname(m.name))) && stems.has(lower(stemOf(m.name)));
      let skip = null;
      if (kind.skip || sidecar?.trashed) skip = 'trash';
      else if (isEdited && !includeEdited) skip = 'edited';
      else if (isLiveVideo && !includeLiveVideos) skip = 'live';
      out.push({ ...m, dir, sidecar, album: kind.album ? { title: kind.album, description: kind.description || null } : null, skip });
    }
  }
  return out;
}
