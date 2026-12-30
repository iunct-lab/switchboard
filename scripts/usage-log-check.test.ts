// The usage-log check over a fixture: a database that stands for the copy, and fake Claude Code record files.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ABORTED_AT_START } from "../packages/core/src/task-status.ts";
import { Db } from "../packages/core/src/db.ts";
import { scanUsageLogs } from "../packages/core/src/server/usage-log.ts";
import type { LedgerRow } from "../packages/protocol/src/index.ts";
import { main } from "./usage-log-check.ts";

let dir: string;
let dbPath: string;

const T = Date.parse("2026-12-01T10:00:00.000Z");

const record = (session: string, msg: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "assistant",
    sessionId: session,
    timestamp: new Date(T).toISOString(),
    cwd: "/outside/run.Ab12Cd34",
    entrypoint: "sdk-cli",
    ...extra,
    message: { id: msg, model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 7 } },
  });

const write = (path: string, lines: string[]) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n");
};

const row = (o: Partial<LedgerRow> & { ts: number }): LedgerRow => ({ taskId: "unnamed", runner: "claude", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 0, billing: "claude.ai", source: "reported", session: null, ...o });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard.usagecheck.test."));
  dbPath = join(dir, "copy.db");
  const projects = join(dir, "projects", "p");
  // "app" has a row of the app's; "early" was booked by the daemon's scan already; "new" is not booked yet
  write(join(projects, "app.jsonl"), [record("app", "m-app")]);
  write(join(projects, "early.jsonl"), [record("early", "m-early")]);
  write(join(projects, "new.jsonl"), [record("new", "m-new")]);
  const db = new Db(dbPath);
  db.insertLedger(row({ ts: T - 5_000 })); // before the sessions were kept: not the cutoff
  db.insertLedger(row({ ts: T - 1_000, session: "app" }));
  db.insertLedgerOnce(row({ ts: T, session: "early", responseId: "m-early", source: "log", inputTokens: 100, outputTokens: 7 }));
  // the daemon's scan has read the files to their end
  db.startUsageLogScan(T);
  for (const name of ["app", "early", "new"]) db.saveUsageLogFile({ path: join(projects, `${name}.jsonl`), runner: "claude", offset: 1_000_000, size: 1, state: "", scannedAt: T, whole: false, mtime: null, session: null, firstTs: null, lastTs: null, totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(scan?: typeof scanUsageLogs) {
  let out = "";
  const env = { SWITCHBOARD_HOME: join(dir, "home"), SWITCHBOARD_CANDIDATE: "1", SWITCHBOARD_CLAUDE_PROJECTS: join(dir, "projects"), SWITCHBOARD_CODEX_HOME: join(dir, "codex") };
  const code = main(["--db", dbPath], { env, ...(scan ? { scan } : {}), log: (t) => void (out = t) });
  return { code, out };
}

test("the records are read again from the daemon's cutoff: the app's rows stay, everything read from the records is booked anew, and compared with the daemon's", () => {
  const { code, out } = run();
  expect(code).toBe(0);
  expect(out).toContain(`(${T})`);
  expect(out).toContain("アプリが書いた 2 行の全列のチェックサム");
  expect(out).toContain("→ 一致");
  const section = (title: string) => out.split(`### ${title}`)[1]!.split("###")[0]!;
  expect(section("この回で拾った行")).toContain("| `claude` | `sdk-cli` | `名指せない` | 2 | 200 | 14 |");
  // the fixture's earlier row was priced by hand: the second booking's price differs, and only that
  expect(out).toContain('デーモンが先に入れた 1 行との突き合わせ: 全列同じ 0、違いのある列 {"cost_usd":1}、この回で入らなかった 0。この回だけの行 1');
  expect(section("出どころ（1 件）")).toContain("`/outside/run.*`");
  const db = new Db(dbPath);
  expect(db.sqlite.query("SELECT response_id AS id FROM ledger WHERE response_id IS NOT NULL ORDER BY response_id").all()).toEqual([{ id: "m-early" }, { id: "m-new" }]);
  db.close();
});

test("a scan that rewrites a row that was there fails the check", () => {
  const { code, out } = run((sc, now, book) => {
    sc.db.sqlite.run("UPDATE ledger SET cost_usd = cost_usd + 1 WHERE id = 1");
    return scanUsageLogs(sc, now, book);
  });
  expect(code).toBe(1);
  expect(out).toContain("→ 不一致");
});

test("a booked row in a session that also has a row of the app's fails the check, unless it is a person's subagent", () => {
  const db = new Db(dbPath);
  db.insertLedger(row({ ts: T + 1, session: "early" }));
  db.close();
  const failed = run();
  expect(failed.code).toBe(1);
  expect(failed.out).toContain("- claude early: 1 行");
  // the same record as a person's terminal subagent is booked by design
  write(join(dir, "projects", "p", "early.jsonl"), [record("early", "m-early", { entrypoint: "cli", isSidechain: true })]);
  const passed = run();
  expect(passed.code).toBe(0);
  expect(passed.out).toContain("設計どおりの対話のサブエージェント（アプリの行もあるセッション）: 1 行");
});

test("a booked row of a turn a daemon's stop cut passes the check beside the resumed turn's row of the app's, and fails where the turn had reported before that stop", () => {
  // "early" was cut: its response, then the stop that names its Task, then the resumed turn's row
  const db = new Db(dbPath);
  db.insertLedger(row({ ts: T + 2_000, session: "early" }));
  db.sqlite.query("INSERT INTO daemon_runs (started_at, ended_at, end_reason, interrupted_task_ids) VALUES (?, ?, 'oomd', ?)").run(T - 10_000, T + 1_000, '["unnamed"]');
  db.close();
  const passed = run();
  expect(passed.code).toBe(0);
  expect(passed.out).toContain("設計どおりの切れたターンの分（アプリの行もあるセッション）: 1 行");
  // a row of the app's between the response and the stop with no turn's end after it (a subagent's): still the cut turn
  const rebook = (db: Db) => db.insertLedgerOnce(row({ ts: T, session: "early", responseId: "m-early", source: "log", inputTokens: 100, outputTokens: 7 }));
  const sub = new Db(dbPath);
  sub.insertLedger(row({ ts: T + 500, session: "early" }));
  // the next start's own abort, written before the stop's time where nothing tells an earlier one, ends no turn
  sub.sqlite.query("INSERT INTO events (task_id, seq, ts, json) VALUES ('unnamed', 0, ?, ?)").run(T + 900, JSON.stringify({ t: "session.end", status: "aborted", summary: `${ABORTED_AT_START}（返信すると同じセッションを再開します）` }));
  rebook(sub);
  sub.close();
  expect(run().code).toBe(0);
  // a terminal went on with the session and was imported: the row and the end are the terminal's, not the cut turn's
  const end = (db: Db) => db.sqlite.query("INSERT INTO events (task_id, seq, ts, json) VALUES ('unnamed', 1, ?, ?)").run(T + 600, JSON.stringify({ t: "session.end", status: "ok", summary: "" }));
  const imported = new Db(dbPath);
  end(imported);
  imported.upsertHistoryImport({ sessionId: "early", taskId: "unnamed", path: "/none", offset: 0, state: "{}", importedAt: T });
  rebook(imported);
  imported.close();
  expect(run().code).toBe(0);
  // the turn ended before the stop: it reported, so the booked row counts it twice
  const again = new Db(dbPath);
  again.sqlite.run("DELETE FROM history_imports");
  // the run above wrote the copy: the daemon's booked row, set aside and not booked again, is put back
  rebook(again);
  again.close();
  const failed = run();
  expect(failed.code).toBe(1);
  expect(failed.out).toContain("- claude early: 1 行");
});

test("a terminal session imported later, with its records' old time, does not move the cutoff back", () => {
  const old = T - 86_400_000;
  // counted by a row of the app's from before the sessions were kept: booking it from the records would count it twice
  write(join(dir, "projects", "p", "legacy.jsonl"), [record("legacy", "m-legacy", { timestamp: new Date(old + 1_000).toISOString() })]);
  const db = new Db(dbPath);
  db.insertLedger(row({ ts: old + 1_000 }));
  db.insertLedger(row({ ts: old, session: "imported" }));
  db.close();
  expect(run().code).toBe(0);
  const after = new Db(dbPath);
  expect(after.sqlite.query("SELECT response_id AS id FROM ledger WHERE response_id IS NOT NULL ORDER BY response_id").all()).toEqual([{ id: "m-early" }, { id: "m-new" }]);
  after.close();
});
