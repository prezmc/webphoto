// Tags: your own labels on photos, for filtering and search.
import { Router } from 'express';
import { db, now, httpError } from '../db.js';
import { requireAuth } from '../auth.js';
import { queueSidecars } from '../xmp.js';

const r = Router();
r.use(requireAuth);

const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);

export function tagsOf(photoId) {
  return db.prepare('SELECT t.id, t.name FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.photo_id = ? ORDER BY t.name').all(photoId);
}

function ensureTag(ownerId, name) {
  const n = cleanName(name);
  if (!n) return null;
  db.prepare('INSERT OR IGNORE INTO tags (owner_id, name, created_at) VALUES (?, ?, ?)').run(ownerId, n, now());
  return db.prepare('SELECT id, name FROM tags WHERE owner_id = ? AND name = ?').get(ownerId, n);
}

r.get('/', (req, res) => {
  const tags = db.prepare(`SELECT t.id, t.name, COUNT(p.id) AS count FROM tags t
    LEFT JOIN photo_tags pt ON pt.tag_id = t.id
    LEFT JOIN photos p ON p.id = pt.photo_id AND p.deleted_at IS NULL AND p.locked = 0
    WHERE t.owner_id = ? GROUP BY t.id ORDER BY t.name`).all(req.user.id);
  res.json({ tags });
});

/** Add and/or remove tags on photos: { ids, add: [names], remove: [names or ids] } */
r.post('/apply', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 5000) : [];
  const add = Array.isArray(req.body?.add) ? req.body.add : [];
  const remove = Array.isArray(req.body?.remove) ? req.body.remove : [];
  if (!ids.length) throw httpError(400, 'No photos selected');
  // Locked-folder photos only while the folder is unlocked in this session.
  const own = db.prepare('SELECT 1 FROM photos WHERE id = ? AND owner_id = ? AND (locked = 0 OR ?)');
  const mine = ids.filter((id) => own.get(id, req.user.id, req.user.unlocked ? 1 : 0));
  db.transaction(() => {
    for (const name of add.slice(0, 50)) {
      const t = ensureTag(req.user.id, name);
      if (t) for (const id of mine) db.prepare('INSERT OR IGNORE INTO photo_tags (photo_id, tag_id) VALUES (?, ?)').run(id, t.id);
    }
    for (const x of remove.slice(0, 50)) {
      const t = typeof x === 'number' ? db.prepare('SELECT id FROM tags WHERE id = ? AND owner_id = ?').get(x, req.user.id)
        : db.prepare('SELECT id FROM tags WHERE owner_id = ? AND name = ?').get(req.user.id, cleanName(x));
      if (t) for (const id of mine) db.prepare('DELETE FROM photo_tags WHERE photo_id = ? AND tag_id = ?').run(id, t.id);
    }
  })();
  queueSidecars(mine);
  res.json({ ok: true, count: mine.length, tags: mine.length === 1 ? tagsOf(mine[0]) : undefined });
});

r.patch('/:id', (req, res) => {
  const t = db.prepare('SELECT * FROM tags WHERE id = ? AND owner_id = ?').get(+req.params.id, req.user.id);
  if (!t) throw httpError(404, 'Tag not found');
  const n = cleanName(req.body?.name);
  if (!n) throw httpError(400, 'Tag name is required');
  const other = db.prepare('SELECT id FROM tags WHERE owner_id = ? AND name = ? AND id != ?').get(req.user.id, n, t.id);
  const photos = db.prepare('SELECT photo_id FROM photo_tags WHERE tag_id = ?').all(t.id).map((x) => x.photo_id);
  if (other) {
    // Renaming to an existing tag merges the two.
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO photo_tags (photo_id, tag_id) SELECT photo_id, ? FROM photo_tags WHERE tag_id = ?').run(other.id, t.id);
      db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
    })();
  } else db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(n, t.id);
  queueSidecars(photos);
  res.json({ ok: true, merged: !!other });
});

r.delete('/:id', (req, res) => {
  const t = db.prepare('SELECT * FROM tags WHERE id = ? AND owner_id = ?').get(+req.params.id, req.user.id);
  if (!t) throw httpError(404, 'Tag not found');
  const photos = db.prepare('SELECT photo_id FROM photo_tags WHERE tag_id = ?').all(t.id).map((x) => x.photo_id);
  db.prepare('DELETE FROM photo_tags WHERE tag_id = ?').run(t.id);
  db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
  queueSidecars(photos);
  res.json({ ok: true });
});

export default r;
