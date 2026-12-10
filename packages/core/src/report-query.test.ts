// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Db } from "./db.ts";
import { REPORT_READABLE, readReport, reportAuthorizer, type ReportDenial } from "./report-query.ts";

// A migrated database with one Task in each of two Workspaces, a settings row that must not be read, and a view over it.
function seeded(): { dir: string; path: string; db: Db } {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-report-query-"));
  const path = join(dir, "switchboard.db");
  const db = new Db(path);
  db.sqlite.exec(`
    INSERT INTO workspaces (id, name, path, kind, created_at) VALUES ('ws-a', 'a', '/tmp/a', 'git', 1), ('ws-b', 'b', '/tmp/b', 'git', 1);
    INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, runner_session_id, status_at, created_at, updated_at)
      VALUES ('t-a', 'ws-a', 'task a', 'claude', '/tmp/a', 'local', 'done', 'secret-session', 1, 1, 1),
             ('t-b', 'ws-b', 'task b', 'claude', '/tmp/b', 'local', 'done', 'other-session', 1, 1, 1);
    INSERT INTO settings (key, json) VALUES ('secret', '"hidden"');
    CREATE VIEW v_settings AS SELECT json FROM settings;
  `);
  return { dir, path, db };
}

describe("reportAuthorizer on a read-only connection", () => {
  test("a statement that is not a SELECT is denied at prepare, and the denial says what it was", () => {
    const { dir, path, db } = seeded();
    try {
      const conn = new DatabaseSync(path, { readOnly: true });
      const denials: ReportDenial[] = [];
      conn.setAuthorizer(reportAuthorizer(REPORT_READABLE, denials));
      expect(() => conn.prepare("DELETE FROM tasks")).toThrow();
      expect(denials).toEqual([{ kind: "operation", name: "DELETE" }]);
      // without the wrapper too: another file is not attached, and a view does not hide the table it reads
      expect(() => conn.prepare(`ATTACH DATABASE '${join(dir, "elsewhere.db")}' AS other`)).toThrow();
      expect(denials.at(-1)).toEqual({ kind: "operation", name: "ATTACH" });
      expect(() => conn.prepare("SELECT json FROM v_settings")).toThrow();
      expect(denials.at(-1)).toEqual({ kind: "unreadable", name: "settings.json" });
      expect(() => conn.prepare("SELECT load_extension('x')")).toThrow();
      expect(denials.at(-1)).toEqual({ kind: "operation", name: "action 31" });
      conn.close();
    } finally {
      db.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readReport", () => {
  test("a listed table and column are read, and count(*) over a listed table is allowed", () => {
    const { dir, path, db } = seeded();
    try {
      expect(readReport(path, "SELECT id, title FROM tasks WHERE workspace_id = ? ORDER BY id", ["ws-a"], 5000)).toEqual({
        status: 200,
        body: { columns: ["id", "title"], rows: [["t-a", "task a"]] },
      });
      expect(readReport(path, "SELECT count(*) AS n FROM tasks", [], 5000)).toEqual({ status: 200, body: { columns: ["n"], rows: [[2]] } });
      // a CTE or subquery that no column is taken from: its name is not a stored table, and what its body reads is listed
      expect(readReport(path, "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT 5) SELECT count(*) AS n FROM c", [], 5000)).toEqual({ status: 200, body: { columns: ["n"], rows: [[5]] } });
      expect(readReport(path, "WITH w AS (SELECT id FROM tasks) SELECT count(*) AS n FROM w", [], 5000)).toEqual({ status: 200, body: { columns: ["n"], rows: [[2]] } });
      // a query with no rows still names its columns
      expect(readReport(path, "SELECT id FROM tasks WHERE 1 = 0", [], 5000)).toEqual({ status: 200, body: { columns: ["id"], rows: [] } });
    } finally {
      db.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a table or column that is not listed is refused (403) in every spelling: direct, aliased, in a subquery, a CTE, a view, and by SELECT *", () => {
    const { dir, path, db } = seeded();
    try {
      const refused = [
        "SELECT json FROM settings",
        "SELECT json AS x FROM settings",
        "SELECT x.json FROM (SELECT json FROM settings) x",
        "WITH c AS (SELECT json FROM settings) SELECT json FROM c",
        "SELECT json FROM v_settings",
        "SELECT runner_session_id FROM tasks",
        "SELECT id FROM tasks ORDER BY runner_session_id",
        "SELECT * FROM tasks",
        "SELECT * FROM settings",
        "SELECT name FROM sqlite_master",
        "SELECT * FROM pragma_table_info('settings')",
        "SELECT count(*) FROM settings",
        "WITH c AS (SELECT json FROM settings) SELECT count(*) FROM c",
        "WITH settings AS (SELECT 1 AS x) SELECT count(*) FROM settings",
        "SELECT id FROM passkeys",
        "SELECT count(*) FROM task_grants",
        "SELECT count(*) FROM merge_grants",
        "SELECT config FROM workspaces",
        "SELECT id FROM workspaces WHERE config IS NOT NULL",
      ];
      for (const sql of refused) expect(readReport(path, sql, [], 5000).status, sql).toBe(403);
    } finally {
      db.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("anything that is not one SELECT is refused (400), and the rows are the same after it", () => {
    const { dir, path, db } = seeded();
    try {
      const count = () => (db.sqlite.query("SELECT (SELECT count(*) FROM tasks) AS t, (SELECT count(*) FROM events) AS e").get() as { t: number; e: number });
      const before = count();
      const refused = [
        "DELETE FROM tasks",
        "INSERT INTO tasks (id, title, runner, cwd, scope, status, status_at, created_at, updated_at) VALUES ('x', 'x', 'x', 'x', 'x', 'x', 1, 1, 1)",
        "UPDATE tasks SET title = 'changed'",
        "CREATE TABLE evil (x)",
        "DROP TABLE tasks",
        "ALTER TABLE tasks ADD COLUMN evil TEXT",
        "ATTACH DATABASE '/tmp/elsewhere.db' AS other",
        "PRAGMA journal_mode = delete",
        "VACUUM",
        "SELECT 1; DELETE FROM tasks",
        "SELECT 1) ; DELETE FROM tasks; SELECT (1",
      ];
      for (const sql of refused) expect(readReport(path, sql, [], 5000).status, sql).toBe(400);
      expect(count()).toEqual(before);
    } finally {
      db.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a query that fails at run time (a bad parameter) answers 400 with the message", () => {
    const { dir, path, db } = seeded();
    try {
      const r = readReport(path, "SELECT id FROM tasks WHERE id = ?", ["a", "b"], 5000);
      expect(r.status).toBe(400);
    } finally {
      db.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
