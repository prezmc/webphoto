// A record of each Google Photos import (from the NAS or from a browser), so Admin can
// show how a run went after the page that started it is gone. Browser runs report in
// every few seconds; one that stops reporting was interrupted (tab closed, laptop asleep).
import { db, now } from './db.js';

db.exec(`CREATE TABLE IF NOT EXISTS import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  label TEXT,
  state TEXT NOT NULL DEFAULT 'running',
  stats TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);`);

const STALE_MS = 90_000;
const STATES = new Set(['running', 'finished', 'stopped', 'failed']);
const STAT_KEYS = ['total', 'done', 'imported', 'duplicates', 'already', 'linked', 'failed', 'albumsCreated', 'albumPhotos', 'bytesDone', 'bytesTotal', 'skipped'];

/** Only known counters, as numbers: the browser sends these. */
export function cleanStats(s) {
  const out = {};
  if (s && typeof s === 'object') for (const k of STAT_KEYS) if (Number.isFinite(+s[k]) && s[k] !== null) out[k] = Math.max(0, Math.round(+s[k]));
  return out;
}

export function createRun({ kind, ownerId, startedBy, label, stats }) {
  const t = now();
  return Number(db.prepare(`INSERT INTO import_runs (kind, owner_id, started_by, label, stats, started_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(kind, ownerId ?? null, startedBy ?? null, label ? String(label).slice(0, 300) : null,
    JSON.stringify(stats || {}), t, t).lastInsertRowid);
}

export function updateRun(id, { stats, state, error } = {}) {
  const row = db.prepare('SELECT state FROM import_runs WHERE id = ?').get(id);
  if (!row || row.state !== 'running') return false; // a finished run stays as it ended
  const t = now();
  const next = STATES.has(state) ? state : 'running';
  db.prepare(`UPDATE import_runs SET stats = COALESCE(?, stats), state = ?, error = COALESCE(?, error), updated_at = ?,
    finished_at = CASE WHEN ? = 'running' THEN NULL ELSE ? END WHERE id = ?`)
    .run(stats ? JSON.stringify(stats) : null, next, error ? String(error).slice(0, 500) : null, t, next, t, id);
  return true;
}

export const getRun = (id) => db.prepare('SELECT * FROM import_runs WHERE id = ?').get(id);

/** Newest first. activeNasRun: the run the server's NAS job is on now (others "running" were cut off by a restart). */
export function listRuns({ limit = 15, activeNasRun = null } = {}) {
  const t = now();
  return db.prepare(`SELECT r.*, o.display_name AS owner_name, s.display_name AS started_by_name FROM import_runs r
    LEFT JOIN users o ON o.id = r.owner_id LEFT JOIN users s ON s.id = r.started_by
    ORDER BY r.id DESC LIMIT ?`).all(limit).map((r) => {
    let state = r.state;
    if (state === 'running' && (r.kind === 'nas' ? r.id !== activeNasRun : t - r.updated_at > STALE_MS)) state = 'interrupted';
    let stats = {};
    try { stats = JSON.parse(r.stats || '{}'); } catch {}
    return {
      id: r.id, kind: r.kind, label: r.label, state, stats, error: r.error,
      ownerId: r.owner_id, ownerName: r.owner_name, startedByName: r.started_by_name,
      startedAt: r.started_at, updatedAt: r.updated_at, finishedAt: r.finished_at,
    };
  });
}
