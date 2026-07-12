import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT_DIR } from "./config.js";

export interface DeployRecord {
  app: string;
  target: "cloudflare" | "vercel";
  kind: "initial" | "update";
  ok: boolean;
  buildMs: number | null;
  uploadMs: number | null;
  totalMs: number;
  url?: string;
  /** HTTP status from the post-deploy probe of the live URL (0 = no response). */
  httpStatus?: number;
}

export interface DeployRow extends DeployRecord {
  id: number;
  createdAt: string;
}

let db: DatabaseSync | null = null;

const DEPLOYS_SCHEMA = `(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT 'cloudflare' CHECK (target IN ('cloudflare', 'vercel')),
  kind TEXT NOT NULL CHECK (kind IN ('initial', 'update')),
  ok INTEGER NOT NULL,
  build_ms INTEGER,
  upload_ms INTEGER,
  total_ms INTEGER NOT NULL,
  url TEXT,
  http_status INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
)`;

function getDb(): DatabaseSync {
  if (!db) {
    const dir = join(ROOT_DIR, ".vibe");
    mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(join(dir, "vibe.db"));
    db.exec(`CREATE TABLE IF NOT EXISTS deploys ${DEPLOYS_SCHEMA}`);
    migrateLegacySchema(db);
    try {
      db.exec("ALTER TABLE deploys ADD COLUMN http_status INTEGER");
    } catch {
      // column already exists
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_deploys_app ON deploys(app)");
  }
  return db;
}

/**
 * Databases created before the dual-deploy race lack `target` and have
 * NOT NULL build/upload columns. SQLite can't relax constraints in place,
 * so rebuild the table while keeping existing rows.
 */
function migrateLegacySchema(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(deploys)").all() as {
    name: string;
    notnull: number;
  }[];
  const hasTarget = columns.some((col) => col.name === "target");
  const legacyNotNull = columns.some((col) => col.name === "build_ms" && col.notnull === 1);
  if (hasTarget && !legacyNotNull) return;
  db.exec(`
    BEGIN;
    ALTER TABLE deploys RENAME TO deploys_legacy;
    CREATE TABLE deploys ${DEPLOYS_SCHEMA};
    INSERT INTO deploys (id, app, target, kind, ok, build_ms, upload_ms, total_ms, url, created_at)
      SELECT id, app, ${hasTarget ? "target" : "'cloudflare'"}, kind, ok,
             build_ms, upload_ms, total_ms, url, created_at
      FROM deploys_legacy;
    DROP TABLE deploys_legacy;
    COMMIT;
  `);
}

/**
 * Persist a deploy timing. Called strictly AFTER the deploy has completed so
 * it can never affect deploy latency; failures here are swallowed because
 * stats must never break a deploy.
 */
export function recordDeploy(record: DeployRecord): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO deploys (app, target, kind, ok, build_ms, upload_ms, total_ms, url, http_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.app,
        record.target,
        record.kind,
        record.ok ? 1 : 0,
        record.buildMs === null ? null : Math.round(record.buildMs),
        record.uploadMs === null ? null : Math.round(record.uploadMs),
        Math.round(record.totalMs),
        record.url ?? null,
        record.httpStatus ?? null,
      );
  } catch {
    // stats are best-effort
  }
}

export function listDeploys(opts: { app?: string; limit?: number } = {}): DeployRow[] {
  try {
    const where = opts.app ? "WHERE app = ?" : "";
    const params: (string | number)[] = opts.app ? [opts.app] : [];
    params.push(opts.limit ?? 20);
    const rows = getDb()
      .prepare(
        `SELECT id, app, target, kind, ok, build_ms, upload_ms, total_ms, url, http_status, created_at
         FROM deploys ${where} ORDER BY id DESC LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      app: String(row.app),
      target: row.target as "cloudflare" | "vercel",
      kind: row.kind as "initial" | "update",
      ok: Boolean(row.ok),
      buildMs: row.build_ms === null ? null : Number(row.build_ms),
      uploadMs: row.upload_ms === null ? null : Number(row.upload_ms),
      totalMs: Number(row.total_ms),
      url: row.url ? String(row.url) : undefined,
      httpStatus: row.http_status === null ? undefined : Number(row.http_status),
      createdAt: String(row.created_at),
    }));
  } catch {
    return [];
  }
}

export function formatMs(ms: number): string {
  return ms >= 60_000
    ? `${Math.floor(ms / 60_000)}m ${((ms % 60_000) / 1000).toFixed(0)}s`
    : `${(ms / 1000).toFixed(1)}s`;
}
