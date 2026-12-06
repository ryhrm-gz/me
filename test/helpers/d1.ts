import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATION = readFileSync(new URL("../../migrations/0000_memories.sql", import.meta.url), "utf8");

function norm(params: unknown[]): SQLInputValue[] {
  return params.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : (v as SQLInputValue)));
}

/** Minimal in-memory D1Database backed by node:sqlite for unit and route tests. */
export function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  for (const stmt of MIGRATION.split("--> statement-breakpoint")) {
    const sql = stmt.trim();
    if (sql) sqlite.exec(sql);
  }

  type TestStmt = D1PreparedStatement & {
    _execBatch: () => { results: Record<string, unknown>[]; success: true; meta: { changes: number } };
  };

  const makeStmt = (sql: string, params: unknown[] = []): TestStmt => {
    const execAll = () => sqlite.prepare(sql).all(...norm(params)) as Record<string, unknown>[];
    return {
      bind(...next: unknown[]) {
        return makeStmt(sql, next);
      },
      async run() {
        const info = sqlite.prepare(sql).run(...norm(params));
        return { results: [], success: true as const, meta: { changes: Number(info.changes) } } as never;
      },
      async all() {
        return { results: execAll(), success: true as const, meta: {} } as never;
      },
      async first<T = unknown>(col?: string): Promise<T | null> {
        const row = execAll()[0];
        if (!row) return null;
        return (col ? row[col] : row) as T;
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...norm(params)) as never;
      },
      _execBatch() {
        return { results: execAll(), success: true as const, meta: { changes: 0 } };
      },
    } as TestStmt;
  };

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = stmts.map((s) => (s as TestStmt)._execBatch());
        sqlite.exec("COMMIT");
        return results as never;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession() {
      return this;
    },
  } as unknown as D1Database;
}
