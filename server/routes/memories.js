// Memories: "On this day" from earlier years, plus one "Revisit" month.
import { Router } from 'express';
import { db } from '../db.js';
import { requireAuth } from '../auth.js';
import { photoSummary } from '../library.js';
import { LIB } from '../shared-library.js';

const r = Router();
r.use(requireAuth);

const BASE = `owner_id = ? AND deleted_at IS NULL AND locked = 0 AND archived = 0 AND live_photo_id IS NULL`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Pick up to n photos spread over the set, favourites first. */
function pick(rows, n) {
  if (rows.length <= n) return rows;
  const fav = rows.filter((p) => p.favorite).slice(0, Math.ceil(n / 3));
  const rest = rows.filter((p) => !fav.includes(p));
  const step = rest.length / (n - fav.length);
  const spread = Array.from({ length: n - fav.length }, (_, i) => rest[Math.floor(i * step)]);
  return [...fav, ...spread].sort((a, b) => a.taken_at - b.taken_at);
}
const cover = (rows) => rows.find((p) => p.favorite) || rows[Math.floor(rows.length / 2)];

r.get('/', (req, res) => {
  // The client sends its local date so "today" matches the viewer's time zone.
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(req.query.date || ''));
  const today = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : new Date();
  const year = today.getUTCFullYear();
  const days = [];
  for (let d = -3; d <= 3; d++) {
    const t = new Date(Date.UTC(2001, today.getUTCMonth(), today.getUTCDate() + d));
    days.push(`${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`);
  }
  const rows = db.prepare(`SELECT * FROM photos WHERE ${BASE}
    AND strftime('%m-%d', taken_at / 1000, 'unixepoch') IN (${days.map(() => '?').join(',')})
    AND CAST(strftime('%Y', taken_at / 1000, 'unixepoch') AS INTEGER) < ?
    ORDER BY taken_at`).all(LIB, ...days, year);

  const byYear = new Map();
  for (const p of rows) {
    const y = new Date(p.taken_at).getUTCFullYear();
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(p);
  }
  const memories = [];
  for (const [y, list] of [...byYear].sort((a, b) => b[0] - a[0])) {
    if (list.length < 2) continue;
    const ago = year - y;
    const photos = pick(list, 40);
    memories.push({
      id: `otd-${y}`, kind: 'on-this-day',
      title: ago === 1 ? '1 year ago' : `${ago} years ago`,
      subtitle: `${MONTHS[today.getUTCMonth()]} ${y}`,
      cover: photoSummary(cover(photos)),
      photos: photos.map(photoSummary),
    });
  }

  // "Revisit": a busy month at least 6 months old, chosen per day so it changes daily.
  const months = db.prepare(`SELECT strftime('%Y-%m', taken_at / 1000, 'unixepoch') AS ym, COUNT(*) AS n FROM photos
    WHERE ${BASE} AND taken_at < ? GROUP BY ym HAVING n >= 8 ORDER BY ym`).all(LIB, Date.UTC(year, today.getUTCMonth() - 6, 1));
  if (months.length) {
    const dayNo = Math.floor(today.getTime() / 86400000);
    const { ym } = months[(dayNo * 2654435761 >>> 0) % months.length];
    const [yy, mm] = ym.split('-').map(Number);
    const list = db.prepare(`SELECT * FROM photos WHERE ${BASE} AND taken_at >= ? AND taken_at < ? ORDER BY taken_at`)
      .all(LIB, Date.UTC(yy, mm - 1, 1), Date.UTC(yy, mm, 1));
    const photos = pick(list, 40);
    memories.push({ id: `month-${ym}`, kind: 'revisit', title: `Revisit ${MONTHS[mm - 1]}`, subtitle: String(yy), cover: photoSummary(cover(photos)), photos: photos.map(photoSummary) });
  }
  res.json({ memories });
});

export default r;
