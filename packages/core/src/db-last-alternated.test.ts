// Two alternateDrive starts in the same millisecond (one queue pass starting the implementation of two workspaces):
// lastAlternatedProcess must name the one inserted last, or the next start repeats a process.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "./db.ts";

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard.alt-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const insert = (id: string, at: number, process: string) => {
  db.sqlite.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, created_at, updated_at, status_at) VALUES (?, 'ws', ?, 'claude', '/w', '[]', 'idle', ?, ?, ?)").run(id, id, at, at, at);
  db.setTaskProvenance(id, { v: 1, process: { id: process, version: 1 }, processReason: `設定で交互: ${process}` } as never);
};

test("same-ms starts: the last inserted one is read as the last turn (ids random like newId)", () => {
  // newId is random: the later Task's id may sort either way; both orders are tried
  insert("task_zzzz", 1000, "p4-drive");
  insert("task_aaaa", 1000, "p0-pipeline");
  expect(db.lastAlternatedProcess()).toBe("p0-pipeline");
});

test("same-ms starts, the other order", () => {
  insert("task_aaaa", 1000, "p4-drive");
  insert("task_zzzz", 1000, "p0-pipeline");
  expect(db.lastAlternatedProcess()).toBe("p0-pipeline");
});
