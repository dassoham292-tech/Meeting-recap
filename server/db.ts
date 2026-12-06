import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import type { StoredSummaryContent } from './schemas.ts';

export type RecordingStatus = 'recording' | 'processing' | 'done' | 'failed';
export type ProcessingStep =
  | 'idle'
  | 'uploading'
  | 'joining'
  | 'transcribing'
  | 'summarising'
  | 'done'
  | 'failed';

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  created_at: string;
}

export interface SessionRecord {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  created_at: string;
}

export interface RecordingRecord {
  id: string;
  user_id: string;
  status: RecordingStatus;
  processing_step: ProcessingStep;
  total_bytes: number;
  duration_seconds: number;
  chunk_count: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResultRecord {
  id: string;
  user_id: string;
  recording_id: string | null;
  kind: 'recording' | 'link';
  title: string;
  source_url: string | null;
  content: StoredSummaryContent;
  created_at: string;
  updated_at: string;
}

export interface DatabaseStore {
  readonly driver: 'postgres' | 'sqlite';
  init(): Promise<void>;
  close(): Promise<void>;

  // Users
  createUser(user: { id: string; email: string; password_hash: string }): Promise<UserRecord>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUserById(id: string): Promise<UserRecord | null>;
  updateUserPassword(email: string, password_hash: string): Promise<boolean>;

  // Sessions
  createSession(session: {
    id: string;
    user_id: string;
    token_hash: string;
    expires_at: string;
  }): Promise<SessionRecord>;
  getSessionByTokenHash(tokenHash: string): Promise<(SessionRecord & { email: string }) | null>;
  deleteSessionByTokenHash(tokenHash: string): Promise<void>;
  deleteExpiredSessions(nowIso: string): Promise<void>;

  // Recordings (all user-scoped mutations & reads require userId)
  createRecording(rec: { id: string; user_id: string }): Promise<RecordingRecord>;
  getRecordingForUser(recordingId: string, userId: string): Promise<RecordingRecord | null>;
  getActiveRecordingForUser(userId: string): Promise<RecordingRecord | null>;
  listRecordingsForUser(userId: string): Promise<RecordingRecord[]>;
  updateRecording(
    recordingId: string,
    userId: string,
    patch: Partial<{
      status: RecordingStatus;
      processing_step: ProcessingStep;
      total_bytes: number;
      duration_seconds: number;
      chunk_count: number;
      error_message: string | null;
    }>
  ): Promise<RecordingRecord | null>;
  deleteRecordingForUser(recordingId: string, userId: string): Promise<boolean>;
  listStaleAudioRecordings(cutoffIso: string): Promise<RecordingRecord[]>;

  // Results (all reads/updates/deletes filter by userId)
  createResult(res: {
    id: string;
    user_id: string;
    recording_id: string | null;
    kind: 'recording' | 'link';
    title: string;
    source_url: string | null;
    content: StoredSummaryContent;
  }): Promise<ResultRecord>;
  getResultForUser(resultId: string, userId: string): Promise<ResultRecord | null>;
  listResultsForUser(userId: string): Promise<ResultRecord[]>;
  updateResultContentForUser(
    resultId: string,
    userId: string,
    content: StoredSummaryContent
  ): Promise<ResultRecord | null>;
  deleteResultForUser(resultId: string, userId: string): Promise<boolean>;
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val ?? new Date().toISOString());
}

/**
 * PostgreSQL store designed for Neon pooled connections (sslmode=require).
 * Includes connection liveness checks and automatic recovery from idle disconnects.
 */
class PostgresStore implements DatabaseStore {
  readonly driver = 'postgres' as const;
  private pool: Pool;

  constructor(databaseUrl: string) {
    const needsSsl =
      databaseUrl.includes('sslmode=require') ||
      databaseUrl.includes('neon.tech') ||
      process.env.PGSSLMODE === 'require';

    this.pool = new Pool({
      connectionString: databaseUrl,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
    });

    // Prevent unhandled pool error events when Neon suspends an idle compute node.
    this.pool.on('error', (err) => {
      console.warn('[db] Idle PostgreSQL client disconnected (will reconnect on next query):', err.message);
    });
  }

  /**
   * Executes a parameterized query with pool_pre_ping-style retry if an idle
   * Neon connection dropped between requests.
   */
  private async query<T extends Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> {
    try {
      const res = await this.pool.query<T>(sql, params);
      return res.rows;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('Connection terminated') ||
        msg.includes('ECONNRESET') ||
        msg.includes('Client has encountered a connection error');
      if (!isTransient) throw err;
      const retryRes = await this.pool.query<T>(sql, params);
      return retryRes.rows;
    }
  }

  async init(): Promise<void> {
    const migrationPath = path.resolve(process.cwd(), 'migrations', '001_init.sql');
    if (fs.existsSync(migrationPath)) {
      const ddl = fs.readFileSync(migrationPath, 'utf8');
      await this.pool.query(ddl);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async createUser(user: { id: string; email: string; password_hash: string }): Promise<UserRecord> {
    const rows = await this.query<Record<string, unknown>>(
      `INSERT INTO users (id, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, email, password_hash, created_at`,
      [user.id, user.email.toLowerCase(), user.password_hash]
    );
    const r = rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      password_hash: String(r.password_hash),
      created_at: toIso(r.created_at),
    };
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT id, email, password_hash, created_at FROM users WHERE email = $1`,
      [email.toLowerCase()]
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      password_hash: String(r.password_hash),
      created_at: toIso(r.created_at),
    };
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT id, email, password_hash, created_at FROM users WHERE id = $1`,
      [id]
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: String(r.id),
      email: String(r.email),
      password_hash: String(r.password_hash),
      created_at: toIso(r.created_at),
    };
  }

  async updateUserPassword(email: string, password_hash: string): Promise<boolean> {
    const rows = await this.query<Record<string, unknown>>(
      `UPDATE users SET password_hash = $1 WHERE email = $2 RETURNING id`,
      [password_hash, email.toLowerCase()]
    );
    return rows.length > 0;
  }

  async createSession(session: {
    id: string;
    user_id: string;
    token_hash: string;
    expires_at: string;
  }): Promise<SessionRecord> {
    const rows = await this.query<Record<string, unknown>>(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, token_hash, expires_at, created_at`,
      [session.id, session.user_id, session.token_hash, session.expires_at]
    );
    const r = rows[0];
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      token_hash: String(r.token_hash),
      expires_at: toIso(r.expires_at),
      created_at: toIso(r.created_at),
    };
  }

  async getSessionByTokenHash(
    tokenHash: string
  ): Promise<(SessionRecord & { email: string }) | null> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT s.id, s.user_id, s.token_hash, s.expires_at, s.created_at, u.email
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1`,
      [tokenHash]
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      token_hash: String(r.token_hash),
      expires_at: toIso(r.expires_at),
      created_at: toIso(r.created_at),
      email: String(r.email),
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    await this.query(`DELETE FROM sessions WHERE token_hash = $1`, [tokenHash]);
  }

  async deleteExpiredSessions(nowIso: string): Promise<void> {
    await this.query(`DELETE FROM sessions WHERE expires_at <= $1`, [nowIso]);
  }

  private mapRecording(r: Record<string, unknown>): RecordingRecord {
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      status: r.status as RecordingStatus,
      processing_step: (r.processing_step || 'idle') as ProcessingStep,
      total_bytes: Number(r.total_bytes || 0),
      duration_seconds: Number(r.duration_seconds || 0),
      chunk_count: Number(r.chunk_count || 0),
      error_message: r.error_message ? String(r.error_message) : null,
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async createRecording(rec: { id: string; user_id: string }): Promise<RecordingRecord> {
    const rows = await this.query<Record<string, unknown>>(
      `INSERT INTO recordings (id, user_id, status, processing_step)
       VALUES ($1, $2, 'recording', 'idle')
       RETURNING *`,
      [rec.id, rec.user_id]
    );
    return this.mapRecording(rows[0]);
  }

  async getRecordingForUser(recordingId: string, userId: string): Promise<RecordingRecord | null> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT * FROM recordings WHERE id = $1 AND user_id = $2`,
      [recordingId, userId]
    );
    return rows[0] ? this.mapRecording(rows[0]) : null;
  }

  async getActiveRecordingForUser(userId: string): Promise<RecordingRecord | null> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT * FROM recordings WHERE user_id = $1 AND status = 'recording' ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    return rows[0] ? this.mapRecording(rows[0]) : null;
  }

  async listRecordingsForUser(userId: string): Promise<RecordingRecord[]> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT * FROM recordings WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    return rows.map((r) => this.mapRecording(r));
  }

  async updateRecording(
    recordingId: string,
    userId: string,
    patch: Partial<{
      status: RecordingStatus;
      processing_step: ProcessingStep;
      total_bytes: number;
      duration_seconds: number;
      chunk_count: number;
      error_message: string | null;
    }>
  ): Promise<RecordingRecord | null> {
    const existing = await this.getRecordingForUser(recordingId, userId);
    if (!existing) return null;

    const status = patch.status ?? existing.status;
    const processing_step = patch.processing_step ?? existing.processing_step;
    const total_bytes = patch.total_bytes ?? existing.total_bytes;
    const duration_seconds = patch.duration_seconds ?? existing.duration_seconds;
    const chunk_count = patch.chunk_count ?? existing.chunk_count;
    const error_message =
      patch.error_message !== undefined ? patch.error_message : existing.error_message;

    const rows = await this.query<Record<string, unknown>>(
      `UPDATE recordings
       SET status = $1,
           processing_step = $2,
           total_bytes = $3,
           duration_seconds = $4,
           chunk_count = $5,
           error_message = $6,
           updated_at = NOW()
       WHERE id = $7 AND user_id = $8
       RETURNING *`,
      [
        status,
        processing_step,
        total_bytes,
        duration_seconds,
        chunk_count,
        error_message,
        recordingId,
        userId,
      ]
    );
    return rows[0] ? this.mapRecording(rows[0]) : null;
  }

  async deleteRecordingForUser(recordingId: string, userId: string): Promise<boolean> {
    const rows = await this.query<Record<string, unknown>>(
      `DELETE FROM recordings WHERE id = $1 AND user_id = $2 RETURNING id`,
      [recordingId, userId]
    );
    return rows.length > 0;
  }

  async listStaleAudioRecordings(cutoffIso: string): Promise<RecordingRecord[]> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT * FROM recordings WHERE status IN ('recording', 'failed') AND updated_at < $1`,
      [cutoffIso]
    );
    return rows.map((r) => this.mapRecording(r));
  }

  private mapResult(r: Record<string, unknown>): ResultRecord {
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      recording_id: r.recording_id ? String(r.recording_id) : null,
      kind: r.kind as 'recording' | 'link',
      title: String(r.title),
      source_url: r.source_url ? String(r.source_url) : null,
      content: JSON.parse(String(r.content_json)) as StoredSummaryContent,
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async createResult(res: {
    id: string;
    user_id: string;
    recording_id: string | null;
    kind: 'recording' | 'link';
    title: string;
    source_url: string | null;
    content: StoredSummaryContent;
  }): Promise<ResultRecord> {
    const rows = await this.query<Record<string, unknown>>(
      `INSERT INTO results (id, user_id, recording_id, kind, title, source_url, content_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        res.id,
        res.user_id,
        res.recording_id,
        res.kind,
        res.title,
        res.source_url,
        JSON.stringify(res.content),
      ]
    );
    return this.mapResult(rows[0]);
  }

  async getResultForUser(resultId: string, userId: string): Promise<ResultRecord | null> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT * FROM results WHERE id = $1 AND user_id = $2`,
      [resultId, userId]
    );
    return rows[0] ? this.mapResult(rows[0]) : null;
  }

  async listResultsForUser(userId: string): Promise<ResultRecord[]> {
    const rows = await this.query<Record<string, unknown>>(
      `SELECT * FROM results WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    return rows.map((r) => this.mapResult(r));
  }

  async updateResultContentForUser(
    resultId: string,
    userId: string,
    content: StoredSummaryContent
  ): Promise<ResultRecord | null> {
    const rows = await this.query<Record<string, unknown>>(
      `UPDATE results
       SET content_json = $1, title = $2, updated_at = NOW()
       WHERE id = $3 AND user_id = $4
       RETURNING *`,
      [JSON.stringify(content), content.title, resultId, userId]
    );
    return rows[0] ? this.mapResult(rows[0]) : null;
  }

  async deleteResultForUser(resultId: string, userId: string): Promise<boolean> {
    const rows = await this.query<Record<string, unknown>>(
      `DELETE FROM results WHERE id = $1 AND user_id = $2 RETURNING id`,
      [resultId, userId]
    );
    return rows.length > 0;
  }
}

/**
 * Local SQLite store using Node 22's built-in node:sqlite module.
 * Used automatically when DATABASE_URL is not set, and for fast automated tests.
 */
class SqliteStore implements DatabaseStore {
  readonly driver = 'sqlite' as const;
  private db: DatabaseSync;

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);

      CREATE TABLE IF NOT EXISTS recordings (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('recording', 'processing', 'done', 'failed')),
        processing_step TEXT NOT NULL DEFAULT 'idle',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_recordings_user_id ON recordings(user_id);
      CREATE INDEX IF NOT EXISTS idx_recordings_status ON recordings(status);

      CREATE TABLE IF NOT EXISTS results (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recording_id TEXT REFERENCES recordings(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('recording', 'link')),
        title TEXT NOT NULL,
        source_url TEXT,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_results_user_id ON results(user_id);
      CREATE INDEX IF NOT EXISTS idx_results_created_at ON results(created_at);
    `);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async createUser(user: { id: string; email: string; password_hash: string }): Promise<UserRecord> {
    const now = new Date().toISOString();
    const normalizedEmail = user.email.toLowerCase();
    this.db
      .prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)`)
      .run(user.id, normalizedEmail, user.password_hash, now);
    return {
      id: user.id,
      email: normalizedEmail,
      password_hash: user.password_hash,
      created_at: now,
    };
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const row = this.db
      .prepare(`SELECT id, email, password_hash, created_at FROM users WHERE email = ?`)
      .get(email.toLowerCase()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      email: String(row.email),
      password_hash: String(row.password_hash),
      created_at: String(row.created_at),
    };
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const row = this.db
      .prepare(`SELECT id, email, password_hash, created_at FROM users WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      email: String(row.email),
      password_hash: String(row.password_hash),
      created_at: String(row.created_at),
    };
  }

  async updateUserPassword(email: string, password_hash: string): Promise<boolean> {
    const info = this.db
      .prepare(`UPDATE users SET password_hash = ? WHERE email = ?`)
      .run(password_hash, email.toLowerCase());
    return Number(info.changes) > 0;
  }

  async createSession(session: {
    id: string;
    user_id: string;
    token_hash: string;
    expires_at: string;
  }): Promise<SessionRecord> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(session.id, session.user_id, session.token_hash, session.expires_at, now);
    return { ...session, created_at: now };
  }

  async getSessionByTokenHash(
    tokenHash: string
  ): Promise<(SessionRecord & { email: string }) | null> {
    const row = this.db
      .prepare(
        `SELECT s.id, s.user_id, s.token_hash, s.expires_at, s.created_at, u.email
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`
      )
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      token_hash: String(row.token_hash),
      expires_at: String(row.expires_at),
      created_at: String(row.created_at),
      email: String(row.email),
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    this.db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
  }

  async deleteExpiredSessions(nowIso: string): Promise<void> {
    this.db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(nowIso);
  }

  private mapRecording(row: Record<string, unknown>): RecordingRecord {
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      status: row.status as RecordingStatus,
      processing_step: (row.processing_step || 'idle') as ProcessingStep,
      total_bytes: Number(row.total_bytes || 0),
      duration_seconds: Number(row.duration_seconds || 0),
      chunk_count: Number(row.chunk_count || 0),
      error_message: row.error_message ? String(row.error_message) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async createRecording(rec: { id: string; user_id: string }): Promise<RecordingRecord> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO recordings (id, user_id, status, processing_step, total_bytes, duration_seconds, chunk_count, error_message, created_at, updated_at)
         VALUES (?, ?, 'recording', 'idle', 0, 0, 0, NULL, ?, ?)`
      )
      .run(rec.id, rec.user_id, now, now);
    return (await this.getRecordingForUser(rec.id, rec.user_id))!;
  }

  async getRecordingForUser(recordingId: string, userId: string): Promise<RecordingRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM recordings WHERE id = ? AND user_id = ?`)
      .get(recordingId, userId) as Record<string, unknown> | undefined;
    return row ? this.mapRecording(row) : null;
  }

  async getActiveRecordingForUser(userId: string): Promise<RecordingRecord | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM recordings WHERE user_id = ? AND status = 'recording' ORDER BY created_at DESC LIMIT 1`
      )
      .get(userId) as Record<string, unknown> | undefined;
    return row ? this.mapRecording(row) : null;
  }

  async listRecordingsForUser(userId: string): Promise<RecordingRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM recordings WHERE user_id = ? ORDER BY created_at DESC`)
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRecording(r));
  }

  async updateRecording(
    recordingId: string,
    userId: string,
    patch: Partial<{
      status: RecordingStatus;
      processing_step: ProcessingStep;
      total_bytes: number;
      duration_seconds: number;
      chunk_count: number;
      error_message: string | null;
    }>
  ): Promise<RecordingRecord | null> {
    const existing = await this.getRecordingForUser(recordingId, userId);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE recordings
         SET status = ?, processing_step = ?, total_bytes = ?, duration_seconds = ?, chunk_count = ?, error_message = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.processing_step ?? existing.processing_step,
        patch.total_bytes ?? existing.total_bytes,
        patch.duration_seconds ?? existing.duration_seconds,
        patch.chunk_count ?? existing.chunk_count,
        patch.error_message !== undefined ? patch.error_message : existing.error_message,
        now,
        recordingId,
        userId
      );
    return this.getRecordingForUser(recordingId, userId);
  }

  async deleteRecordingForUser(recordingId: string, userId: string): Promise<boolean> {
    const info = this.db
      .prepare(`DELETE FROM recordings WHERE id = ? AND user_id = ?`)
      .run(recordingId, userId);
    return Number(info.changes) > 0;
  }

  async listStaleAudioRecordings(cutoffIso: string): Promise<RecordingRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM recordings WHERE status IN ('recording', 'failed') AND updated_at < ?`
      )
      .all(cutoffIso) as Record<string, unknown>[];
    return rows.map((r) => this.mapRecording(r));
  }

  private mapResult(row: Record<string, unknown>): ResultRecord {
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      recording_id: row.recording_id ? String(row.recording_id) : null,
      kind: row.kind as 'recording' | 'link',
      title: String(row.title),
      source_url: row.source_url ? String(row.source_url) : null,
      content: JSON.parse(String(row.content_json)) as StoredSummaryContent,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async createResult(res: {
    id: string;
    user_id: string;
    recording_id: string | null;
    kind: 'recording' | 'link';
    title: string;
    source_url: string | null;
    content: StoredSummaryContent;
  }): Promise<ResultRecord> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO results (id, user_id, recording_id, kind, title, source_url, content_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        res.id,
        res.user_id,
        res.recording_id,
        res.kind,
        res.title,
        res.source_url,
        JSON.stringify(res.content),
        now,
        now
      );
    return (await this.getResultForUser(res.id, res.user_id))!;
  }

  async getResultForUser(resultId: string, userId: string): Promise<ResultRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM results WHERE id = ? AND user_id = ?`)
      .get(resultId, userId) as Record<string, unknown> | undefined;
    return row ? this.mapResult(row) : null;
  }

  async listResultsForUser(userId: string): Promise<ResultRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM results WHERE user_id = ? ORDER BY created_at DESC`)
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => this.mapResult(r));
  }

  async updateResultContentForUser(
    resultId: string,
    userId: string,
    content: StoredSummaryContent
  ): Promise<ResultRecord | null> {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `UPDATE results SET content_json = ?, title = ?, updated_at = ? WHERE id = ? AND user_id = ?`
      )
      .run(JSON.stringify(content), content.title, now, resultId, userId);
    if (Number(info.changes) === 0) return null;
    return this.getResultForUser(resultId, userId);
  }

  async deleteResultForUser(resultId: string, userId: string): Promise<boolean> {
    const info = this.db
      .prepare(`DELETE FROM results WHERE id = ? AND user_id = ?`)
      .run(resultId, userId);
    return Number(info.changes) > 0;
  }
}

export function createDatabaseStore(opts: {
  databaseUrl?: string;
  sqlitePath?: string;
}): DatabaseStore {
  if (opts.databaseUrl && opts.databaseUrl.trim() !== '') {
    return new PostgresStore(opts.databaseUrl.trim());
  }
  return new SqliteStore(opts.sqlitePath || ':memory:');
}
