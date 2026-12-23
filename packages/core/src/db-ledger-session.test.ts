import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LedgerRow } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { SCHEMA } from "./db/schema.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-ledger-session-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const row = (o: Partial<LedgerRow> = {}): LedgerRow => ({
  taskId: "t1", runner: "claude", model: "sonnet", inputTokens: 100, outputTokens: 50, cacheRead: 10, cacheWrite: 5, cacheWrite1h: 0,
  session: null, costUsd: 0.25, billedUsd: 0.25, billing: "console", source: "priced", ts: 1000, ...o,
});

// A database as the release before migration 0084 left it: the full schema with the ledger's two new columns taken off
function oldDb(path: string) {
  const raw = new Database(path);
  raw.exec(SCHEMA);
  raw.exec("ALTER TABLE ledger DROP COLUMN session");
  raw.exec("ALTER TABLE ledger DROP COLUMN response_id");
  return raw;
}

const sums = (raw: Database) =>
  raw.query("SELECT count(*) AS n, sum(input_tokens) AS i, sum(output_tokens) AS o, sum(cache_read) AS r, sum(cache_write) AS w, round(sum(cost_usd), 6) AS c FROM ledger").get();

test("migration 0084: a ledger from before the session columns keeps its rows, gets NULL columns, and opening again changes nothing", () => {
  const path = join(dir, "switchboard.db");
  const raw = oldDb(path);
  raw.query("INSERT INTO ledger (task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cache_write_1h, cost_usd, billed_usd, source, ts, billing) VALUES (?, 'claude', 'sonnet', ?, ?, ?, ?, 0, ?, 0, 'reported', ?, 'console')").run("t1", 100, 50, 10, 5, 0.25, 1000);
  raw.query("INSERT INTO ledger (task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cache_write_1h, cost_usd, billed_usd, source, ts, billing) VALUES (?, 'codex', NULL, ?, ?, 0, 0, 0, 1.5, 0, 'unpriced', ?, 'api')").run("t2", 7, 3, 2000);
  const before = sums(raw);
  raw.close();

  let db = new Db(path);
  db.close();
  const after = new Database(path, { readonly: true });
  expect(sums(after)).toEqual(before);
  expect(after.query("SELECT session, response_id FROM ledger").all()).toEqual([
    { session: null, response_id: null },
    { session: null, response_id: null },
  ]);
  after.close();

  db = new Db(path);
  db.close();
  const again = new Database(path, { readonly: true });
  expect(sums(again)).toEqual(before);
  again.close();
});

test("ledger session: a row written with a session reads it back, and a row without one stores NULL", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.insertLedger(row({ session: "s-1" }));
  db.insertLedger(row({ session: null, ts: 2000 }));
  const rows = db.sqlite.query("SELECT session FROM ledger ORDER BY id").all();
  expect(rows).toEqual([{ session: "s-1" }, { session: null }]);
  db.close();
});

test("insertLedgerOnce: the second row with the same runner and response id is left out, and a row with no response id is always written", () => {
  const db = new Db(join(dir, "switchboard.db"));
  expect(db.insertLedgerOnce(row({ session: "s-1", responseId: "msg_1" }))).toBe(true);
  expect(db.insertLedgerOnce(row({ session: "s-1", responseId: "msg_1", inputTokens: 999 }))).toBe(false);
  expect(db.insertLedgerOnce(row({ session: "s-1", responseId: "msg_1", runner: "codex" }))).toBe(true);
  expect(db.insertLedgerOnce(row({ session: "s-1" }))).toBe(true);
  expect(db.insertLedgerOnce(row({ session: "s-1" }))).toBe(true);
  expect(db.sqlite.query("SELECT runner, response_id, input_tokens FROM ledger WHERE response_id IS NOT NULL ORDER BY id").all()).toEqual([
    { runner: "claude", response_id: "msg_1", input_tokens: 100 },
    { runner: "codex", response_id: "msg_1", input_tokens: 100 },
  ]);
  expect(db.sqlite.query("SELECT count(*) AS n FROM ledger").get()).toEqual({ n: 4 });
  // only the response id's conflict is skipped: a row that breaks another constraint fails instead of reading as booked
  expect(() => db.insertLedgerOnce(row({ session: "s-1", responseId: "msg_2", costUsd: Number.NaN }))).toThrow();
  db.close();
});

test("sessionHasLiveRow: only a row the app wrote counts; a reader's row (source log) of the same session does not", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.insertLedger(row({ session: "s-log", source: "log", responseId: "msg_9" }));
  expect(db.sessionHasLiveRow("claude", "s-log")).toBe(false);
  db.insertLedger(row({ session: "s-live", source: "reported" }));
  expect(db.sessionHasLiveRow("claude", "s-live")).toBe(true);
  expect(db.sessionHasLiveRow("codex", "s-live")).toBe(false);
  expect(db.sessionHasLiveRow("claude", "other")).toBe(false);
  db.close();
});

test("usage log files: a file's position is saved, read back, listed, and forgotten", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const file = { path: "/x/a.jsonl", runner: "claude" as const, offset: 10, size: 10, state: "", scannedAt: 5, whole: true, mtime: 3, session: "s", firstTs: 1, lastTs: 2, totals: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } };
  db.saveUsageLogFile(file);
  db.saveUsageLogFile({ ...file, offset: 20, size: 30, state: "s", scannedAt: 6 });
  expect(db.usageLogFile("/x/a.jsonl")).toEqual({ ...file, offset: 20, size: 30, state: "s", scannedAt: 6 });
  expect(db.listUsageLogFiles()).toHaveLength(1);
  db.forgetUsageLogFiles(["/x/a.jsonl"]);
  expect(db.usageLogFile("/x/a.jsonl")).toBeNull();
  db.close();
});
