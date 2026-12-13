// test-reads: scripts/db-copy.ts packages/core/src/db/schema.ts
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA } from "../packages/core/src/db/schema.ts";
import { copyDbForScreens, parseEventsDays } from "./db-copy.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 12);
const NEW_TASK = "task_new";
const OLD_TASK = "task_old";

let dir: string;
let src: string;
let dest: string;

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** A database made from the real `SCHEMA`, with two Tasks (one updated a day ago, one eight days ago), their events, a FTS row, a trigger and a view. */
function makeSource(path: string) {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  db.exec(SCHEMA);
  db.exec("PRAGMA user_version = 5");
  const task = db.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, status_at, created_at, updated_at) VALUES (?, ?, 'claude', '/w', 'ws', 'idle', ?, ?, ?)");
  task.run(NEW_TASK, "new task", NOW, NOW, NOW - DAY);
  task.run(OLD_TASK, "old task", NOW, NOW, NOW - 8 * DAY);
  const ev = db.query("INSERT INTO events (task_id, seq, ts, json) VALUES (?, ?, ?, ?)");
  for (let seq = 1; seq <= 3; seq++) {
    ev.run(NEW_TASK, seq, NOW, `{"t":"message.delta","n":${seq}}`);
    ev.run(OLD_TASK, seq, NOW, `{"t":"message.delta","n":${seq}}`);
  }
  db.run("INSERT INTO knowledge_fts (path, title, body) VALUES ('a.md', 'Alpha note', 'the gamma line appears here')");
  db.run("INSERT INTO knowledge_fts (path, title, body) VALUES ('b.md', 'Beta note', 'nothing to see')");
  db.run("CREATE VIEW new_task_ids AS SELECT id FROM tasks WHERE updated_at > 0");
  db.run("CREATE TRIGGER tasks_touch AFTER UPDATE OF title ON tasks BEGIN UPDATE tasks SET status_at = status_at WHERE id = NEW.id; END");
  db.close();
}

/** The copy to `dest`, which an earlier test may have made: each test starts without it. */
const copyFresh = (opts: { eventsDays: number | "all"; now?: number }) => {
  rmSync(dest, { force: true });
  copyDbForScreens(src, dest, opts);
};

/** Every row of a table in a fixed order, as JSON text. */
function rowsOf(file: string, table: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.query<Record<string, unknown>, []>(`SELECT * FROM "${table}" ORDER BY rowid`).all().map((r) => JSON.stringify(r));
  } finally {
    db.close();
  }
}

function names(file: string, type: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.query<{ name: string }, [string]>("SELECT name FROM sqlite_schema WHERE type = ? AND sql IS NOT NULL ORDER BY name").all(type).map((r) => r.name);
  } finally {
    db.close();
  }
}

function eventTasks(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.query<{ task_id: string }, []>("SELECT DISTINCT task_id FROM events ORDER BY task_id").all().map((r) => r.task_id);
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "switchboard.db-copy-test."));
  src = join(dir, "live.db");
  dest = join(dir, "copy.db");
  makeSource(src);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("copyDbForScreens", () => {
  test("(a) with 7 days, the events of the Task updated a day ago are kept and the eight-day-old Task's events are not", () => {
    copyFresh({ eventsDays: 7, now: NOW });
    expect(eventTasks(dest)).toEqual([NEW_TASK]);
    const db = new Database(dest, { readonly: true });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events").get()!.n).toBe(3);
    db.close();
  });

  test("(b) every table except events holds the same rows as the source", () => {
    copyFresh({ eventsDays: 7, now: NOW });
    const tables = names(src, "table").filter((t) => t !== "events" && !t.startsWith("knowledge_fts_") && t !== "knowledge_fts");
    expect(tables.length).toBeGreaterThan(5);
    for (const t of tables) expect(rowsOf(dest, t)).toEqual(rowsOf(src, t));
  });

  test("(c) user_version, auto_vacuum, index, trigger and view names are the same as the source's", () => {
    copyFresh({ eventsDays: 7, now: NOW });
    const v = (file: string, pragma: "user_version" | "auto_vacuum") => {
      const db = new Database(file, { readonly: true });
      const n = (db.query(`PRAGMA ${pragma}`).get() as Record<string, number>)[pragma]!;
      db.close();
      return n;
    };
    expect(v(dest, "user_version")).toBe(5);
    // the daemon VACUUMs a file not in INCREMENTAL mode (2) when it opens it
    expect(v(src, "auto_vacuum")).toBe(2);
    expect(v(dest, "auto_vacuum")).toBe(2);
    expect(names(dest, "index")).toEqual(names(src, "index"));
    expect(names(dest, "trigger")).toEqual(["tasks_touch"]);
    expect(names(dest, "view")).toEqual(["new_task_ids"]);
  });

  test("(d) the copy passes integrity_check", () => {
    copyFresh({ eventsDays: 7, now: NOW });
    const db = new Database(dest, { readonly: true });
    expect(db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()!.integrity_check).toBe("ok");
    db.close();
  });

  test("(e) the FTS table answers MATCH the same way as the source", () => {
    copyFresh({ eventsDays: 7, now: NOW });
    const match = (file: string) => {
      const db = new Database(file, { readonly: true });
      try {
        return db.query<{ path: string }, []>("SELECT path FROM knowledge_fts WHERE knowledge_fts MATCH 'gamma' ORDER BY path").all().map((r) => r.path);
      } finally {
        db.close();
      }
    };
    expect(match(dest)).toEqual(["a.md"]);
    expect(match(dest)).toEqual(match(src));
  });

  test("(f) eventsDays 'all' keeps every event", () => {
    const out = join(dir, "all.db");
    copyDbForScreens(src, out, { eventsDays: "all", now: NOW });
    expect(eventTasks(out)).toEqual([NEW_TASK, OLD_TASK]);
    expect(rowsOf(out, "events")).toEqual(rowsOf(src, "events"));
  });

  test("(g) the source file is the same bytes before and after the copy", () => {
    const before = sha(src);
    copyFresh({ eventsDays: 7, now: NOW });
    expect(sha(src)).toBe(before);
  });

  test("refuses an existing dest and the source itself; writes nothing when the source is missing", () => {
    copyFresh({ eventsDays: 7, now: NOW });
    expect(() => copyDbForScreens(src, dest, { eventsDays: 7, now: NOW })).toThrow("taken");
    expect(() => copyDbForScreens(src, src, { eventsDays: 7, now: NOW })).toThrow("itself");
    const none = join(dir, "missing.db");
    copyDbForScreens(none, join(dir, "from-none.db"), { eventsDays: 7, now: NOW });
    expect(existsSync(join(dir, "from-none.db"))).toBe(false);
  });

  test("parseEventsDays takes a whole number of days or all", () => {
    expect(parseEventsDays("7")).toBe(7);
    expect(parseEventsDays("all")).toBe("all");
    expect(() => parseEventsDays("0")).toThrow("whole number");
    expect(() => parseEventsDays("1.5")).toThrow("whole number");
  });
});
