import assert from "node:assert/strict";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** Minimal D1Database surface over node:sqlite for host-side journals. The
 * packaged host service has no workerd D1, but the shared publication journal
 * modules (budgets, funded pins) are written against D1's interface. This
 * adapter implements exactly the surface those modules use — prepare/bind/
 * run/first/all and transactional batch — over the real SQLite engine in the
 * pinned Node runtime. It is not a general D1 emulator: anything outside that
 * surface throws rather than approximating. */
type BindValue = string | number | null | bigint | Uint8Array;
const WRITE_SQL = /^\s*(insert|update|delete|replace)\b/i;
const READ_ONLY_SQL = /^\s*(select|with)\b/i;
const STATEMENT_CACHE_LIMIT = 256;

function bindable(value: unknown): BindValue {
  assert(
    value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      value instanceof Uint8Array,
    "d1_sqlite_unsupported_bind_value",
  );
  return value as BindValue;
}

class SqliteStatement {
  private values: BindValue[] = [];
  private readonly getStatement: () => StatementSync;
  readonly sql: string;
  constructor(getStatement: () => StatementSync, sql: string) {
    this.getStatement = getStatement;
    this.sql = sql;
  }
  bind(...values: unknown[]): this {
    this.values = values.map(bindable);
    return this;
  }
  private statement() {
    return this.getStatement();
  }
  async run() {
    const stmt = this.statement();
    const result = stmt.run(...this.values);
    return {
      success: true,
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid),
      },
    };
  }
  async first<T>(column?: string): Promise<T | null> {
    const stmt = this.statement();
    const row = stmt.get(...this.values) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (column !== undefined) return row[column] as T;
    // node:sqlite rows are null-prototype objects; D1 rows are ordinary records
    // and strict canonicalization refuses anything else. Normalize at the
    // boundary, preserving columns, values and the no-row null.
    return { ...row } as T;
  }
  async all<T>(): Promise<{ results: T[]; success: true; meta: { changes: number; last_row_id: number | bigint } }> {
    return this.allSync<T>();
  }
  allSync<T>(): { results: T[]; success: true; meta: { changes: number; last_row_id: number | bigint } } {
    const stmt = this.statement();
    // D1 batch consumers read meta.changes after writes. node:sqlite exposes
    // write counts only through run(); reads keep result rows with zero changes.
    const write = WRITE_SQL.test(this.sql);
    if (write && !/\breturning\b/i.test(this.sql)) {
      const ran = stmt.run(...this.values) as { changes: number | bigint; lastInsertRowid: number | bigint };
      return { results: [] as T[], success: true, meta: { changes: Number(ran.changes), last_row_id: ran.lastInsertRowid } };
    }
    const rows = (stmt.all(...this.values) as Record<string, unknown>[]).map(row => ({ ...row }) as T);
    // Row-returning writes yield exactly the rows they changed, including zero
    // rows for a no-op conflict; plain reads never count as changes.
    return { results: rows, success: true, meta: { changes: write ? rows.length : 0, last_row_id: 0 } };
  }
  async raw(): Promise<unknown[][]> {
    throw new Error("d1_sqlite_raw_unsupported");
  }
}

export interface SqliteD1 {
  withSession(constraint: "first-primary"): Pick<SqliteD1, "prepare" | "batch">;
  prepare(sql: string): SqliteStatement;
  batch<T>(statements: SqliteStatement[]): Promise<{ results: T[]; success: true; meta: { changes: number; last_row_id: number | bigint } }[]>;
  exec(sql: string): Promise<void>;
  close(): void;
}

/** Open (creating if needed) a SQLite database file as a D1-shaped client.
 * Write batches execute inside one IMMEDIATE transaction so concurrent-process
 * interleavings cannot split a reservation pair, matching D1's atomic batch. */
export function openSqliteD1(file: string): SqliteD1 {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("PRAGMA busy_timeout=5000");
  db.exec("PRAGMA cache_size=-16000");
  db.exec("PRAGMA temp_store=MEMORY");
  const statementsCache = new Map<string, StatementSync>();
  const prepared = (sql: string): StatementSync => {
    let stmt = statementsCache.get(sql);
    if (stmt) return stmt;
    stmt = db.prepare(sql);
    if (statementsCache.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = statementsCache.keys().next().value;
      if (oldest !== undefined) statementsCache.delete(oldest);
    }
    statementsCache.set(sql, stmt);
    return stmt;
  };
  const client: SqliteD1 = {
    withSession(constraint) {
      assert.equal(constraint, "first-primary");
      return client;
    },
    prepare: (sql) => new SqliteStatement(() => prepared(sql), sql),
    async batch<T>(statements: SqliteStatement[]) {
      const readOnly =
        statements.length > 0 &&
        statements.every(
          (statement) =>
            READ_ONLY_SQL.test(statement.sql) &&
            !WRITE_SQL.test(statement.sql) &&
            !/\b(insert|update|delete|replace|create|drop|alter|pragma)\b/i.test(statement.sql),
        );
      db.exec(readOnly ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
      try {
        const out: { results: T[]; success: true; meta: { changes: number; last_row_id: number | bigint } }[] = [];
        // Keep the entire SQLite transaction in a single synchronous turn.
        for (const statement of statements) out.push(statement.allSync<T>());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // The rollback failure surfaces with the original error below.
        }
        throw error;
      }
    },
    async exec(sql) {
      statementsCache.clear();
      db.exec(sql);
    },
    close() {
      statementsCache.clear();
      db.close();
    },
  };
  return client;
}
