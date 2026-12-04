/**
 * Local SQLite account cache for the Mac mini. Replaces the Cloudflare D1
 * database: same tables, same queries (src/store.ts is unchanged), behind the
 * small D1-shaped interface AccountStore already uses.
 */
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AccountDatabase } from './store.js';

type Sqlite = Database.Database;

/**
 * Schema migrations, applied in order and recorded in schema_migrations.
 * 0001 is the D1 migration (migrations/0001_account_cache.sql) verbatim.
 * Add new ones at the end; never edit an applied one.
 */
export const MIGRATIONS: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: '0001_account_cache',
    sql: `
-- Trimmed Flighty account snapshot. Reads use the published generation.
-- A refresh writes the next generation and flips the pointer only after the last page.

CREATE TABLE account_cache (
  account_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'empty',
  generation INTEGER NOT NULL DEFAULT 0,
  staging_generation INTEGER,
  fetched_at TEXT,
  stored_at INTEGER,
  pages INTEGER NOT NULL DEFAULT 0,
  pages_done INTEGER NOT NULL DEFAULT 0,
  unknown_fields INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  seen_cursors TEXT NOT NULL DEFAULT '[]',
  counts_json TEXT NOT NULL DEFAULT '{}',
  last_error TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  lock_id TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE account_records (
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  record_key TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  flight_id TEXT NOT NULL DEFAULT '',
  deleted INTEGER NOT NULL DEFAULT 0,
  updated TEXT,
  payload TEXT NOT NULL,
  PRIMARY KEY (account_id, generation, kind, record_key)
);

CREATE INDEX idx_account_records_kind
  ON account_records (account_id, generation, kind, deleted, user_id);

CREATE INDEX idx_account_records_flight
  ON account_records (account_id, generation, kind, flight_id);
`,
  },
];

/** Apply any migrations this database has not seen. Returns the ids applied now. */
export function migrate(db: Sqlite): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const done = new Set((db.prepare(`SELECT id FROM schema_migrations`).all() as { id: string }[]).map((row) => row.id));
  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.prepare(`INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)`).run(migration.id, new Date().toISOString());
    })();
    applied.push(migration.id);
  }
  return applied;
}

interface BoundStatement {
  bind(...values: unknown[]): BoundStatement;
  run(): Promise<{ success: true; meta: { changes: number } }>;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
  /** Synchronous run, used inside batch transactions. */
  runSync(): { success: true; meta: { changes: number } };
}

/** better-sqlite3 rejects booleans and undefined; D1 stored them as 1/0 and NULL. */
function sqlValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/** D1-shaped wrapper over better-sqlite3, so AccountStore runs unchanged. */
export class LocalDatabase implements AccountDatabase {
  private cache = new Map<string, Database.Statement>();

  constructor(readonly sqlite: Sqlite) {}

  private statement(sql: string): Database.Statement {
    let stmt = this.cache.get(sql);
    if (!stmt) {
      stmt = this.sqlite.prepare(sql);
      this.cache.set(sql, stmt);
    }
    return stmt;
  }

  prepare(sql: string): BoundStatement {
    const make = (args: unknown[]): BoundStatement => {
      const runSync = () => {
        const info = this.statement(sql).run(...args);
        return { success: true as const, meta: { changes: Number(info.changes ?? 0) } };
      };
      return {
        bind: (...values: unknown[]) => make(values.map(sqlValue)),
        runSync,
        run: async () => runSync(),
        all: async <T>() => ({ results: this.statement(sql).all(...args) as T[] }),
        first: async <T>() => (this.statement(sql).get(...args) as T | undefined) ?? null,
      };
    };
    return make([]);
  }

  /** D1 batch semantics: every statement commits, or none does. */
  async batch(statements: unknown[]): Promise<unknown[]> {
    return this.sqlite.transaction(() => (statements as BoundStatement[]).map((statement) => statement.runSync()))();
  }

  close(): void {
    this.cache.clear();
    this.sqlite.close();
  }
}

/**
 * Open (or create) the cache database and bring its schema up to date.
 * Use ':memory:' for tests. The file and its directory are private to the user.
 */
export function openDatabase(path: string): LocalDatabase {
  if (path !== ':memory:') {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const sqlite = new Database(path);
  if (path !== ':memory:') {
    try { chmodSync(path, 0o600); } catch { /* best effort */ }
    sqlite.pragma('journal_mode = WAL');
  }
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = NORMAL');
  migrate(sqlite);
  return new LocalDatabase(sqlite);
}
