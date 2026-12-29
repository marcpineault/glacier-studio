import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
-- Per-video locks and staging files belong to exactly one server process.
PRAGMA locking_mode = EXCLUSIVE;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS retired_objects (key TEXT PRIMARY KEY);
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS studio_videos (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  poster_key TEXT,
  pending_storage_key TEXT,
  pending_poster_key TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  size_bytes INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'live')),
  cta TEXT CHECK (cta IS NULL OR cta IN ('book')),
  created_at TEXT NOT NULL,
  uploaded_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS studio_videos_created_idx ON studio_videos (created_at DESC);
CREATE INDEX IF NOT EXISTS studio_videos_storage_key_idx ON studio_videos (storage_key);
CREATE INDEX IF NOT EXISTS studio_videos_poster_key_idx ON studio_videos (poster_key);

CREATE TABLE IF NOT EXISTS studio_video_views (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES studio_videos(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  max_percent INTEGER NOT NULL DEFAULT 0 CHECK (max_percent >= 0 AND max_percent <= 100),
  UNIQUE (video_id, session_id)
);

CREATE INDEX IF NOT EXISTS studio_video_views_video_idx ON studio_video_views (video_id, last_at DESC);
`;

export class StudioDb {
  constructor(dbPath, storageIdentity) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(SCHEMA_SQL);
      this.db.exec("CREATE TABLE IF NOT EXISTS backend (id INTEGER PRIMARY KEY, location TEXT NOT NULL)");
      this.db.prepare("INSERT OR IGNORE INTO backend VALUES (1, ?)").run(storageIdentity);
      if (this.db.prepare("SELECT location FROM backend WHERE id = 1").get().location !== storageIdentity) {
        throw new Error("Storage location changed. Restore the original settings or use a separate DATA_DIR.");
      }
      this._prepare();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  _prepare() {
    this._stmtInsertVideo = this.db.prepare(`
      INSERT INTO studio_videos
        (id, token, title, storage_key, poster_key, duration_ms, size_bytes, status, cta, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?)
    `);

    this._stmtListVideos = this.db.prepare(`
      SELECT
        v.id,
        v.token,
        v.title,
        v.storage_key,
        v.poster_key,
        v.duration_ms,
        v.size_bytes,
        v.status,
        v.cta,
        v.created_at,
        v.uploaded_at,
        v.expires_at,
        v.revoked_at,
        COUNT(w.id) AS views,
        MAX(w.last_at) AS last_viewed_at,
        COALESCE(MAX(w.max_percent), 0) AS max_percent
      FROM studio_videos v
      LEFT JOIN studio_video_views w ON w.video_id = v.id
      GROUP BY v.id
      ORDER BY v.created_at DESC
    `);

    this._stmtGetById = this.db.prepare(`
      SELECT * FROM studio_videos WHERE id = ? LIMIT 1
    `);

    this._stmtGetByToken = this.db.prepare(`
      SELECT * FROM studio_videos WHERE token = ? LIMIT 1
    `);

    this._stmtGetByLiveObjectKey = this.db.prepare(`
      SELECT status, expires_at, revoked_at
      FROM studio_videos
      WHERE storage_key = ? OR poster_key = ?
      LIMIT 1
    `);

    this._stmtSetPendingKeys = this.db.prepare(`
      UPDATE studio_videos
      SET pending_storage_key = ?, pending_poster_key = ?
      WHERE id = ?
    `);

    this._stmtCompleteVideo = this.db.prepare(`
      UPDATE studio_videos
      SET storage_key = ?,
          poster_key = ?,
          pending_storage_key = NULL,
          pending_poster_key = NULL,
          duration_ms = COALESCE(?, duration_ms),
          size_bytes = ?,
          status = 'live',
          uploaded_at = ?
      WHERE id = ?
    `);

    this._stmtDeleteVideo = this.db.prepare(`
      DELETE FROM studio_videos WHERE id = ?
    `);

    this._stmtGetViewStats = this.db.prepare(`
      SELECT
        COUNT(id) AS views,
        MAX(last_at) AS last_viewed_at,
        COALESCE(MAX(max_percent), 0) AS max_percent
      FROM studio_video_views
      WHERE video_id = ?
    `);

    this._stmtUpsertView = this.db.prepare(`
      INSERT INTO studio_video_views (id, video_id, session_id, first_at, last_at, max_percent)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (video_id, session_id)
      DO UPDATE SET
        last_at = excluded.last_at,
        max_percent = MAX(studio_video_views.max_percent, excluded.max_percent)
    `);
  }

  createVideo({ id, token, title, storageKey, posterKey, durationMs, sizeBytes, cta, createdAt, expiresAt }) {
    this._stmtInsertVideo.run(
      id,
      token,
      title,
      storageKey,
      posterKey,
      durationMs,
      sizeBytes,
      cta,
      createdAt,
      expiresAt,
    );
  }

  listVideos() {
    return this._stmtListVideos.all();
  }

  getById(id) {
    return this._stmtGetById.get(id) ?? null;
  }

  getByToken(token) {
    return this._stmtGetByToken.get(token) ?? null;
  }

  getByLiveObjectKey(key) {
    return this._stmtGetByLiveObjectKey.get(key, key) ?? null;
  }

  // Persist cleanup intent atomically with removal of the last reference.
  retire(keys, mutate) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = mutate();
      const add = this.db.prepare("INSERT OR IGNORE INTO retired_objects VALUES (?)");
      for (const key of keys) if (key) add.run(key);
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  retired() {
    return this.db.prepare("SELECT key FROM retired_objects").all().map(row => row.key);
  }

  forget(key) {
    this.db.prepare("DELETE FROM retired_objects WHERE key = ?").run(key);
  }

  setPendingKeys(id, storageKey, posterKey) {
    this._stmtSetPendingKeys.run(storageKey, posterKey, id);
  }

  completeVideo({ id, storageKey, posterKey, durationMs, sizeBytes, uploadedAt }) {
    this._stmtCompleteVideo.run(storageKey, posterKey, durationMs, sizeBytes, uploadedAt, id);
    return this.getById(id);
  }

  patchVideo(id, patch, nowIso) {
    const sets = [];
    const values = [];

    if (patch.title !== undefined) {
      sets.push("title = ?");
      values.push(patch.title);
    }
    if (patch.revoked !== undefined) {
      if (patch.revoked) {
        sets.push("revoked_at = COALESCE(revoked_at, ?)");
        values.push(nowIso);
      } else {
        sets.push("revoked_at = NULL");
      }
    }
    if (patch.hasExpires) {
      sets.push("expires_at = ?");
      values.push(patch.expiresAt ? patch.expiresAt.toISOString() : null);
    }
    if (patch.hasCta) {
      sets.push("cta = ?");
      values.push(patch.cta ?? null);
    }

    if (sets.length === 0) return null;
    values.push(id);

    const stmt = this.db.prepare(`UPDATE studio_videos SET ${sets.join(", ")} WHERE id = ?`);
    const info = stmt.run(...values);
    if (info.changes === 0) return null;

    const row = this.getById(id);
    if (!row) return null;
    const stats = this._stmtGetViewStats.get(id) ?? { views: 0, last_viewed_at: null, max_percent: 0 };
    return { ...row, ...stats };
  }

  deleteVideo(id) {
    this._stmtDeleteVideo.run(id);
  }

  recordView(videoId, sessionId, percent, nowIso) {
    this._stmtUpsertView.run(randomUUID(), videoId, sessionId, nowIso, nowIso, percent);
  }

  close() {
    this.db.close();
  }
}
