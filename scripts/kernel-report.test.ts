// test-reads: packages/core/src/db.ts ops.config.json
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../packages/core/src/db.ts";
import { backlogReport, directMerges, kernelReport, median, NO_PROCESS, NO_PROVENANCE, reasonGroup, reasonKind, renderBacklogReport, renderReport, reworkOf, type GitCommit } from "./kernel-report.ts";

const prov = (process: string | null, skills: string, bytes: number | null, reason: string | null = null) => JSON.stringify({ v: 1, process: process ? { id: process, version: 1 } : null, processReason: reason, bundle: { skills, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: bytes, recordedAt: 1 });

test("a database without the provenance column (an older daemon's) reports every Task as 記録なし instead of failing", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT); CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT)");
  db.query("INSERT INTO tasks VALUES ('t', 'done', 100, 160, NULL)").run();
  const r = kernelReport(db, { days: 1, now: 1000 });
  expect(r.strata).toEqual([{ key: NO_PROVENANCE, process: NO_PROVENANCE, skills: "-", n: 1, reasons: { button: 0, auto: 0, returned: 0, other: 0, none: 1 }, durationMsMedian: 60, costUsdMedian: null, interventionsMedian: null, instructionBytesMedian: null }]);
  db.close();
});

test("median", () => {
  expect(median([])).toBeNull();
  expect(median([3])).toBe(3);
  expect(median([1, 5, 3])).toBe(3);
  expect(median([1, 2, 3, 4])).toBe(2.5);
});

test("kernelReport groups the window's Tasks by process and skills hash, with 記録なし for those without provenance, and medians per group", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-kernel-report-"));
  try {
    const path = join(dir, "switchboard.db");
    new Db(path).close(); // the schema, as the daemon creates it
    const raw = new Database(path);
    const now = 10_000_000_000;
    const day = 86_400_000;
    const task = (id: string, created: number, status: string, statusAt: number, provenance: string | null, shadowOf: string | null = null) =>
      raw.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, status_at, created_at, updated_at, provenance, shadow_of) VALUES (?, ?, 'claude', '/w', '[]', ?, ?, ?, ?, ?, ?)").run(id, id, status, statusAt, created, created, provenance, shadowOf);
    const skillsA = "a".repeat(64);
    const skillsB = "b".repeat(64);
    task("t1", now - day, "done", now - day + 60_000, prov("p0-pipeline", skillsA, 1000));
    task("t2", now - day, "done", now - day + 180_000, prov("p0-pipeline", skillsA, 3000));
    task("t3", now - day, "running", now - day, prov("p0-pipeline", skillsA, null)); // not done: no duration
    task("t4", now - day, "done", now - day + 600_000, prov("p1-direct", skillsB, 500));
    task("t5", now - day, "done", now - day + 120_000, null); // from before provenance
    task("t8", now - day, "done", now - day + 30_000, prov(null, skillsA, 100)); // recorded, no candidate named (typed on Home)
    task("t9", now - day, "done", now - day + 30_000, JSON.stringify({ v: 1, process: null })); // a row without bundle: counted as 記録なし, never a throw
    task("t6", now - day, "done", now - day + 1, prov("p0-pipeline", skillsA, 1), "t1"); // a shadow: left out
    task("t7", now - 40 * day, "done", now - 40 * day + 1, prov("p0-pipeline", skillsA, 1)); // outside the window
    const ledger = (id: string, usd: number) => raw.query("INSERT INTO ledger (task_id, runner, input_tokens, output_tokens, cache_read, cache_write, cost_usd, source, ts) VALUES (?, 'claude', 0, 0, 0, 0, ?, 'reported', ?)").run(id, usd, now);
    ledger("t1", 1); ledger("t1", 2); ledger("t2", 7); ledger("t4", 0.5);
    const rules = (id: string, userInstructions: number, asks: number) => raw.query("INSERT INTO task_evals (task_id, source, by, rubric, json, ts) VALUES (?, 'rules', 'rules@3', NULL, ?, ?)").run(id, JSON.stringify({ metrics: { userInstructions, asks } }), now);
    rules("t1", 2, 1); rules("t2", 0, 0); rules("t5", 4, 0);
    raw.close();

    const db = new Database(path, { readonly: true });
    try {
      const r = kernelReport(db, { days: 30, now });
      expect(r.tasks).toBe(7);
      // by candidate only: n descending, then the key (the Latin key sorts before the Japanese one); one row per candidate whatever the bundle
      expect(r.strata.map((s) => s.key)).toEqual(["p0-pipeline", NO_PROVENANCE, "p1-direct", NO_PROCESS]);
      const [p0, none, p1, noProc] = r.strata;
      expect(noProc).toMatchObject({ process: NO_PROCESS, skills: "-", n: 1, durationMsMedian: 30_000, instructionBytesMedian: 100 });
      expect(p0).toMatchObject({ process: "p0-pipeline", n: 3, durationMsMedian: 120_000, costUsdMedian: 5, interventionsMedian: 1.5, instructionBytesMedian: 2000 });
      expect(p1).toMatchObject({ process: "p1-direct", n: 1, durationMsMedian: 600_000, costUsdMedian: 0.5, interventionsMedian: null, instructionBytesMedian: 500 });
      expect(none).toMatchObject({ process: NO_PROVENANCE, skills: "-", n: 2, durationMsMedian: 75_000, costUsdMedian: null, interventionsMedian: 4, instructionBytesMedian: null });
      const text = renderReport(r);
      expect(text).toContain("Task 7 件");
      expect(text).not.toContain("スキルの束 |");
      expect(text).toContain("| p0-pipeline | 3 | ボタン 0 / 自動 0 / 戻した 0 | 2.0 分 | $5.00 | 1.5 | 2 KB |");
      expect(text).toContain(`| ${NO_PROVENANCE} | 2 |`);
      expect(text).toContain(`| ${NO_PROCESS} | 1 |`);
      expect(text).toContain("層別は観察で、決着ではない");

      // --by-bundle: the earlier stratification by candidate and skills bundle (two bundles here)
      const b = kernelReport(db, { days: 30, now, byBundle: true });
      expect(b.strata.map((s) => s.key)).toEqual([`p0-pipeline@${"a".repeat(8)}`, `${NO_PROVENANCE}@-`, `p1-direct@${"b".repeat(8)}`, `${NO_PROCESS}@${"a".repeat(8)}`]);
      const bt = renderReport(b);
      expect(bt).toContain("| プロセス | スキルの束 | n |");
      expect(bt).toContain(`| p0-pipeline | ${"a".repeat(8)} | 3 | ボタン 0 / 自動 0 / 戻した 0 | 2.0 分 | $5.00 | 1.5 | 2 KB |`);
      expect(bt).toContain(`| ${NO_PROCESS} | ${"a".repeat(8)} | 1 |`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reasonKind reads the words the choosers write", () => {
  expect(reasonKind("direct button")).toBe("button");
  expect(reasonKind("baseline button")).toBe("button");
  expect(reasonKind("backlog stage to-pbi")).toBe("button");
  expect(reasonKind("bundle button")).toBe("button");
  expect(reasonKind("auto direct: 本文 120 字 ≤ 400")).toBe("auto");
  expect(reasonKind("auto pipeline: 本文が長い")).toBe("auto");
  expect(reasonKind("direct returned")).toBe("returned");
  expect(reasonKind("something else")).toBe("other");
  expect(reasonKind(null)).toBe("none");
  expect(reasonKind("")).toBe("none");
});

test("p0-pipeline and p1-direct are separate rows, each with its Tasks counted by the kind of reason", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT, provenance TEXT, workspace_id TEXT, stage_issue INTEGER, stage_action TEXT); CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT); CREATE TABLE workspaces (id TEXT, backlog_source TEXT); CREATE TABLE backlog_records (repository TEXT, object_kind TEXT, remote TEXT)");
  const skills = "c".repeat(64);
  const rows: Array<[string, string | null]> = [
    ["t1", prov("p0-pipeline", skills, 1, "backlog stage to-pbi")],
    ["t2", prov("p0-pipeline", "d".repeat(64), 1, "direct returned")], // the same candidate under another skills bundle
    ["t3", prov("p1-direct", skills, 1, "direct button")],
    ["t4", prov("p1-direct", skills, 1, "auto direct: 本文 100 字")],
    ["t5", prov("p1-direct", skills, 1, "auto direct: 本文 90 字")],
    ["t6", prov("p1-direct", skills, 1, "hand-written")],
  ];
  for (const [id, p] of rows) db.query("INSERT INTO tasks (id, status, created_at, status_at, shadow_of, provenance) VALUES (?, 'done', 100, 160, NULL, ?)").run(id, p);
  const r = kernelReport(db, { days: 1, now: 1000 });
  const p0 = r.strata.find((s) => s.process === "p0-pipeline")!;
  const p1 = r.strata.find((s) => s.process === "p1-direct")!;
  expect(p0.reasons).toEqual({ button: 1, auto: 0, returned: 1, other: 0, none: 0 });
  expect(p1.reasons).toEqual({ button: 1, auto: 2, returned: 0, other: 1, none: 0 });
  const text = renderReport(r);
  expect(text).toContain(`| p0-pipeline | 2 | ボタン 1 / 自動 0 / 戻した 1 |`);
  expect(text).toContain(`| p1-direct | 4 | ボタン 1 / 自動 2 / 戻した 0 / その他 1 |`);
  // two bundles of one candidate: one row by default, one row per bundle with byBundle
  expect(r.strata.filter((s) => s.process === "p0-pipeline")).toHaveLength(1);
  const b = kernelReport(db, { days: 1, now: 1000, byBundle: true });
  expect(b.strata.filter((s) => s.process === "p0-pipeline").map((s) => [s.skills, s.n]).sort()).toEqual([["c".repeat(8), 1], ["d".repeat(8), 1]]);
  db.close();
});

test("reasonGroup keeps the criterion's limit and drops the body's actual size", () => {
  expect(reasonGroup("direct button")).toBe("ボタン");
  expect(reasonGroup("baseline button")).toBe("ボタン");
  expect(reasonGroup("backlog stage to-tasks")).toBe("ボタン");
  expect(reasonGroup("auto direct: 本文 152 字 ≤ 600")).toBe("自動 direct: 本文 ≤ 600");
  expect(reasonGroup("auto direct: 本文 90 字 ≤ 600")).toBe("自動 direct: 本文 ≤ 600");
  expect(reasonGroup("auto direct: 要望の文 152 字 ≤ 600")).toBe("自動 direct: 要望の文 ≤ 600");
  expect(reasonGroup("auto direct: 本文 100 字")).toBe("自動 direct");
  expect(reasonGroup("auto pipeline: p1-direct: 本文 740 字 > 600")).toBe("自動 pipeline");
  expect(reasonGroup("direct returned")).toBe("戻した");
  expect(reasonGroup("schedule sch_x")).toBe("その他");
  expect(reasonGroup(null)).toBe("理由なし");
});

test("the choice scores count chosen, returned and merged per kind of reason, the merge read in the workspace's own repository", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT, provenance TEXT, workspace_id TEXT, stage_issue INTEGER, stage_action TEXT);
    CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT);
    CREATE TABLE workspaces (id TEXT, backlog_source TEXT);
    CREATE TABLE backlog_records (repository TEXT, object_kind TEXT, remote TEXT)`);
  db.query("INSERT INTO workspaces VALUES ('w1', ?), ('w2', ?)").run(JSON.stringify({ repository: "o/one" }), JSON.stringify({ repository: "o/two" }));
  const task = (id: string, created: number, ws: string, issue: number | null, action: string, reason: string | null) =>
    db.query("INSERT INTO tasks VALUES (?, 'done', ?, ?, NULL, ?, ?, ?, ?)").run(id, created, created, prov("p1-direct", "s".repeat(64), 1, reason), ws, issue, action);
  task("a", 100, "w1", 10, "direct", "auto direct: 本文 152 字 ≤ 600"); // sent back by r below, never merged
  task("r", 200, "w1", 10, "to-pbi", "direct returned");
  task("b", 100, "w1", 11, "direct", "auto direct: 本文 90 字 ≤ 600"); // merged in o/one
  task("c", 100, "w1", 12, "to-tasks", "backlog stage to-tasks"); // `#12` merged only in o/two: not this workspace's
  task("d", 100, "w1", null, "", "direct button"); // no issue: not counted
  task("e", 100, "w1", 13, "complete", "backlog stage complete"); // a PBI whose Task `#14` merged: merged
  task("f", 100, "w1", 15, "complete", "backlog stage complete"); // a PBI whose Task is open: not merged
  task("s", 100, "w1", 11, "direct", "direct button"); // a shadow: left out
  db.query("UPDATE tasks SET shadow_of = 'b' WHERE id = 's'").run();
  task("old", -90_000_000, "w1", 11, "direct", "direct button"); // before the window: left out
  const pr = (repo: string, state: string, closes: unknown) => db.query("INSERT INTO backlog_records VALUES (?, 'pull-request', ?)").run(repo, JSON.stringify({ state, closes }));
  pr("o/one", "MERGED", [11]);
  pr("o/one", "OPEN", [10]);
  pr("o/two", "MERGED", [12]);
  pr("o/one", "MERGED", [14]);
  const issue = (repo: string, number: number, parent: number | null) => db.query("INSERT INTO backlog_records VALUES (?, 'issue', ?)").run(repo, JSON.stringify({ number, parent }));
  issue("o/one", 14, 13);
  issue("o/one", 16, 15);
  issue("o/two", 12, 99); // the parent of a merge in another repository: not counted in o/one
  // two levels up, in either row order: issue 21 merged, its parent 20 and that one's parent 19 count, 19's parent 18 does not
  pr("o/one", "MERGED", [21]);
  issue("o/one", 21, 20);
  issue("o/one", 20, 19);
  issue("o/one", 19, 18);
  task("g", 100, "w1", 19, "complete", "backlog stage complete");
  task("h", 100, "w1", 18, "complete", "backlog stage complete");
  const r = kernelReport(db, { days: 1, now: 1000 });
  // the two Tasks on issue 10 are one request (the first one's reason, "auto direct", decides), so "戻した" is not a row of its own
  expect(r.choices).toEqual([
    { group: "ボタン", chosen: 5, returned: 0, merged: 2 },
    { group: "自動 direct: 本文 ≤ 600", chosen: 2, returned: 1, merged: 1 },
  ]);
  const text = renderReport(r);
  expect(text).toContain("| 自動 direct: 本文 ≤ 600 | 2 | 1 | 1 |");
  expect(text).toContain("見直す材料であって決着ではない");
  db.close();
});

const requestDb = () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT, provenance TEXT, workspace_id TEXT, stage_issue INTEGER, stage_action TEXT);
    CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT);
    CREATE TABLE workspaces (id TEXT, backlog_source TEXT);
    CREATE TABLE backlog_records (repository TEXT, object_kind TEXT, remote TEXT)`);
  db.query("INSERT INTO workspaces VALUES ('w1', ?), ('w2', ?)").run(JSON.stringify({ repository: "o/one" }), JSON.stringify({ repository: "o/two" }));
  return db;
};
const addStage = (db: Database, id: string, created: number, ws: string, issue: number, action: string, reason: string) =>
  db.query("INSERT INTO tasks VALUES (?, 'done', ?, ?, NULL, ?, ?, ?, ?)").run(id, created, created, prov("p0-pipeline", "s".repeat(64), 1, reason), ws, issue, action);
const addIssue = (db: Database, repo: string, number: number, parent: number | null, body: string) =>
  db.query("INSERT INTO backlog_records VALUES (?, 'issue', ?)").run(repo, JSON.stringify({ number, parent, body }));
const addMerged = (db: Database, repo: string, closes: number[]) => db.query("INSERT INTO backlog_records VALUES (?, 'pull-request', ?)").run(repo, JSON.stringify({ state: "MERGED", closes }));

test("the choice scores count a request once however many of its stages ran, the PBI read from the request's body or its own", () => {
  const db = requestDb();
  addIssue(db, "o/one", 50, null, "## 要望\n\n```text\n## 派生 PBI\n- #99\n```\n\n## 派生 PBI\n\n- #51 一つ目\n");
  addIssue(db, "o/one", 52, null, "## 元要望\n\n#50\n\n## Tasks\n"); // linked from its own side too
  addStage(db, "p", 100, "w1", 50, "to-pbi", "backlog stage to-pbi");
  addStage(db, "t", 200, "w1", 51, "to-tasks", "backlog stage to-tasks");
  addStage(db, "c", 300, "w1", 52, "complete", "backlog stage complete");
  // a PBI with no request whose reason cites one is its own request
  addIssue(db, "o/one", 53, null, "## 元要望\n\nなし（#50 のレビューの残り）\n");
  addStage(db, "n", 400, "w1", 53, "complete", "backlog stage complete");
  expect(kernelReport(db, { days: 1, now: 1000 }).choices).toEqual([{ group: "ボタン", chosen: 2, returned: 0, merged: 0 }]);
  db.close();
});

test("the choice scores count a request merged when a Task of its derived PBI merged, and keep another repository's numbers apart", () => {
  const db = requestDb();
  addIssue(db, "o/one", 60, null, "## 派生 PBI\n\n- #61\n");
  addIssue(db, "o/one", 62, 61, "Task"); // 62 is a Task of PBI 61, the PBI of request 60
  addMerged(db, "o/one", [62]);
  addStage(db, "r", 100, "w1", 60, "to-pbi", "backlog stage to-pbi");
  // the same numbers in another repository link to nothing there and merged nothing there
  addStage(db, "q", 100, "w2", 60, "to-pbi", "direct button");
  addStage(db, "s", 200, "w2", 61, "complete", "direct button");
  expect(kernelReport(db, { days: 1, now: 1000 }).choices).toEqual([{ group: "ボタン", chosen: 3, returned: 0, merged: 1 }]);
  db.close();
});

const outcomeDb = () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT, provenance TEXT, workspace_id TEXT, stage_issue INTEGER, stage_action TEXT);
    CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT);
    CREATE TABLE workspaces (id TEXT, backlog_source TEXT);
    CREATE TABLE backlog_records (repository TEXT, object_kind TEXT, remote TEXT)`);
  db.query("INSERT INTO workspaces VALUES ('w1', ?)").run(JSON.stringify({ repository: "o/one" }));
  return db;
};
const dayMs = 86_400_000;
const at = (date: string) => Date.parse(`${date}T12:00:00Z`);
const task = (db: Database, id: string, created: number, bytes: number | null, shadow: string | null = null) =>
  db.query("INSERT INTO tasks (id, status, created_at, status_at, shadow_of, provenance) VALUES (?, 'done', ?, ?, ?, ?)").run(id, created, created, shadow, prov("p1-direct", "s".repeat(64), bytes));
const request = (db: Database, repo: string, createdAt: string, closedAt: string | null, labels = ["type:request"]) =>
  db.query("INSERT INTO backlog_records VALUES (?, 'issue', ?)").run(repo, JSON.stringify({ state: closedAt ? "CLOSED" : "OPEN", labels, createdAt, closedAt }));

test("the outcome rows hold the medians of the 28 days up to the baseline date and of the 28 days up to now", () => {
  const db = outcomeDb();
  const now = at("2026-12-01");
  // bytes: the baseline window is 2026-10-07 .. 2026-11-03 (inclusive), the recent one 2026-11-03 12:00 .. now
  task(db, "b1", at("2026-10-20"), 1000);
  task(db, "b2", at("2026-10-21"), 3000);
  task(db, "b3", at("2026-10-22"), 5000);
  task(db, "b4", at("2026-10-22"), 99_999, "b1"); // a shadow: left out
  task(db, "b5", at("2026-09-01"), 77_777); // before both windows
  task(db, "r1", at("2026-11-20"), 8000);
  task(db, "r2", at("2026-11-25"), 4000);
  task(db, "r3", at("2026-11-25"), null); // no instruction size recorded
  // closeDays: requests of this workspace's repository, by the day they closed
  request(db, "o/one", "2026-10-10T12:00:00Z", "2026-10-20T12:00:00Z"); // 10 days, baseline
  request(db, "o/one", "2026-10-01T12:00:00Z", "2026-10-26T12:00:00Z"); // 25 days, baseline
  request(db, "o/one", "2026-11-10T12:00:00Z", "2026-11-12T12:00:00Z"); // 2 days, recent
  request(db, "o/one", "2026-11-10T12:00:00Z", "2026-11-18T12:00:00Z"); // 8 days, recent
  request(db, "o/one", "2026-11-10T12:00:00Z", "2026-11-19T12:00:00Z", ["type:pbi"]); // not a request
  request(db, "o/one", "2026-11-10T12:00:00Z", null); // still open
  request(db, "o/mirror", "2026-11-10T12:00:00Z", "2026-11-11T12:00:00Z"); // a repository no workspace points at
  const r = kernelReport(db, { days: 30, now });
  expect(r.baselineDate).toBe("2026-11-03");
  expect(r.outcomes).toEqual([
    { key: "bytes", baseline: { n: 3, value: 3000 }, recent: { n: 2, value: 6000 } },
    { key: "closeDays", baseline: { n: 2, value: 17.5 }, recent: { n: 2, value: 5 } },
    { key: "rework", baseline: { n: 0, value: null }, recent: { n: 0, value: null } },
  ]);
  const text = renderReport(r);
  expect(text).toContain("## 成果の条件");
  expect(text).toContain("| b. Task が読み始める命令の大きさ（中央値） | 3 KB | 6 KB | 3 / 2 |");
  expect(text).toContain("| c. 要望が閉じるまでの日数（中央値） | 17.5 日 | 5 日 | 2 / 2 |");
  expect(/良い|悪い|改善した|悪化/.test(text)).toBe(false);
  // --baseline moves the first window
  expect(kernelReport(db, { days: 30, now, baseline: "2026-12-01" }).outcomes[0]!.baseline.n).toBe(2);
  db.close();
});

test("a side with no records reads 記録なし, not 0", () => {
  const db = outcomeDb();
  task(db, "r1", at("2026-11-20"), 2048);
  request(db, "o/one", "2026-11-10T12:00:00Z", "2026-11-12T12:00:00Z");
  const r = kernelReport(db, { days: 30, now: at("2026-12-01") });
  expect(r.outcomes[0]).toEqual({ key: "bytes", baseline: { n: 0, value: null }, recent: { n: 1, value: 2048 } });
  const text = renderReport(r);
  expect(text).toContain("| b. Task が読み始める命令の大きさ（中央値） | 記録なし | 2 KB | 0 / 1 |");
  expect(text).toContain("| c. 要望が閉じるまでの日数（中央値） | 記録なし | 2 日 | 0 / 1 |");
  expect(text).toContain("| a. 再作業（直した後にまた直す） | 記録なし | 記録なし | 0 / 0 |");
  db.close();
});

const pr = (number: number, mergedAt: string, files: string[], mergeCommit?: string) => ({ number, mergedAt, files, mergeCommit });
const commit = (at: string, subject: string, files: string[], sha?: string): GitCommit => ({ at, subject, files, sha });

test("reworkOf: a fix or revert touching the same file within 7 days after the merge is a rework", () => {
  const prs = [pr(1, "2026-11-01T00:00:00Z", ["a.ts", "b.ts"])];
  expect([...reworkOf(prs, [commit("2026-11-03T00:00:00Z", "fix(core): x", ["b.ts"])])]).toEqual([1]);
  expect([...reworkOf(prs, [commit("2026-11-03T00:00:00Z", 'Revert "feat: y"', ["a.ts"])])]).toEqual([1]);
  expect([...reworkOf(prs, [commit("2026-11-03T00:00:00Z", "fix(core): x", ["c.ts"])])]).toEqual([]); // no file in common
  expect([...reworkOf(prs, [commit("2026-11-08T00:00:01Z", "fix: late", ["a.ts"])])]).toEqual([]); // after 7 days
  expect([...reworkOf(prs, [commit("2026-11-08T00:00:00Z", "fix: on the day", ["a.ts"])])]).toEqual([1]);
  expect([...reworkOf(prs, [commit("2026-10-31T00:00:00Z", "fix: before the merge", ["a.ts"])])]).toEqual([]);
  expect([...reworkOf(prs, [commit("2026-11-03T00:00:00Z", "feat(core): not a fix", ["a.ts"]), commit("2026-11-03T00:00:00Z", "prefix: nor this", ["a.ts"])])]).toEqual([]); // the subject must start with fix / revert
});

test("reworkOf: the PR's own merge commit is not its rework", () => {
  const prs = [pr(1, "2026-11-01T00:00:00Z", ["a.ts"], "abc")];
  expect([...reworkOf(prs, [commit("2026-11-01T00:00:01Z", "fix(core): the PR itself", ["a.ts"], "abc")])]).toEqual([]);
  expect([...reworkOf(prs, [commit("2026-11-01T00:00:01Z", "fix(core): another PR", ["a.ts"], "def")])]).toEqual([1]);
});

test("reworkOf: the commits a rebase merge brought in with the PR (the merge's committer date) are not its rework, a later PR's fix is", () => {
  const prs = [pr(1, "2026-11-01T00:00:00Z", ["a.ts"], "last")];
  const own = commit("2026-11-01T00:00:00Z", "fix(core): review follow-ups", ["a.ts"], "mid");
  const merge = commit("2026-11-01T00:00:00Z", "feat(core): the PR", ["a.ts"], "last");
  expect([...reworkOf(prs, [merge, own])]).toEqual([]);
  expect([...reworkOf(prs, [merge, own, commit("2026-11-02T00:00:00Z", "fix(core): another PR", ["a.ts"], "later")])]).toEqual([1]);
  expect([...reworkOf(prs, [own])]).toEqual([1]); // no mergeCommit in the history: only that one commit is left out, as before
});

test("the rework row splits the window's merged PRs into p0-pipeline's and the rest's, and a side with no pull request reads 記録なし", () => {
  const db = outcomeDb();
  const taskOn = (id: string, process: string | null, issue: number, withProvenance = true) =>
    db.query("INSERT INTO tasks (id, status, created_at, status_at, provenance, workspace_id, stage_issue) VALUES (?, 'done', 1, 1, ?, 'w1', ?)").run(id, withProvenance ? prov(process, "s".repeat(64), 1) : null, issue);
  taskOn("p", "p0-pipeline", 10);
  taskOn("q", "p0-pipeline", 20);
  taskOn("d", "p1-direct", 30);
  taskOn("e", null, 40); // recorded, no candidate named: the rest
  taskOn("f", "p1-direct", 50, false); // no provenance: its PR is in neither group
  taskOn("g", "p1-direct", 60); // a PBI: its Task's PR closes `#61`, parent `#60`
  const prRec = (repo: string, number: number, closes: number[], mergedAt: string | null, files: string[] | null, state = "MERGED") =>
    db.query("INSERT INTO backlog_records VALUES (?, 'pull-request', ?)").run(repo, JSON.stringify({ number, state, closes, mergedAt, files, mergeCommit: `sha${number}` }));
  prRec("o/one", 1, [10], "2026-11-20T00:00:00Z", ["a.ts"]); // p0, reworked
  prRec("o/one", 2, [20], "2026-11-21T00:00:00Z", ["b.ts"]); // p0, not reworked
  prRec("o/one", 3, [30], "2026-11-22T00:00:00Z", ["c.ts"]); // rest, reworked
  prRec("o/one", 4, [40], "2026-11-23T00:00:00Z", ["d.ts"]); // rest, reworked
  prRec("o/one", 5, [50], "2026-11-23T00:00:00Z", ["d.ts"]); // no provenance: left out
  prRec("o/one", 6, [61], "2026-11-24T00:00:00Z", ["e.ts"]); // rest through the parent, not reworked
  prRec("o/one", 7, [10], null, ["a.ts"]); // no mergedAt: cannot be dated
  prRec("o/one", 8, [10], "2026-11-20T00:00:00Z", ["a.ts"], "OPEN"); // not merged
  prRec("o/two", 9, [10], "2026-11-20T00:00:00Z", ["a.ts"]); // another repository
  prRec("o/one", 10, [30], "2026-10-20T00:00:00Z", ["c.ts"]); // baseline window, rest, not reworked
  prRec("o/one", 11, [20], "2026-11-21T00:00:00Z", null); // no file list: unknown, left out (not counted as unreworked)
  db.query("INSERT INTO backlog_records VALUES ('o/one', 'issue', ?)").run(JSON.stringify({ number: 61, parent: 60 }));
  const commits = [
    commit("2026-11-21T00:00:00Z", "fix(core): a", ["a.ts"], "x1"),
    commit("2026-11-23T00:00:00Z", "fix(core): c", ["c.ts"], "x2"),
    commit("2026-11-25T00:00:00Z", "Revert \"feat: d\"", ["d.ts"], "x3"),
    commit("2026-11-23T00:00:00Z", "fix(core): d itself", ["d.ts"], "sha5"), // a fix by another PR on d.ts (PR 5 is left out of the groups, so its commit only matters to PR 4)
  ];
  const r = kernelReport(db, { days: 30, now: at("2026-12-01"), git: { repository: "o/one", commits } });
  const rework = r.outcomes.find((o) => o.key === "rework")!;
  expect(rework.recent.split).toEqual({ p0: { n: 2, reworked: 1 }, other: { n: 3, reworked: 2 } });
  expect(rework.recent.n).toBe(5);
  expect(rework.baseline.split).toEqual({ p0: { n: 0, reworked: 0 }, other: { n: 1, reworked: 0 } });
  const text = renderReport(r);
  expect(text).toContain("| p0-pipeline 記録なし / それ以外 0% | p0-pipeline 50% / それ以外 67% | 0 + 1 / 2 + 3 |");
  expect(/良い|悪い|改善した|悪化/.test(text)).toBe(false);
  db.close();
});

test("without git history the rework row reads 記録なし", () => {
  const db = outcomeDb();
  const r = kernelReport(db, { days: 30, now: at("2026-12-01"), git: null });
  expect(r.outcomes.find((o) => o.key === "rework")).toEqual({ key: "rework", baseline: { n: 0, value: null }, recent: { n: 0, value: null } });
  expect(renderReport(r)).toContain("| 記録なし | 記録なし | 0 / 0 |");
  db.close();
});

const emptyDb = () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT); CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT)");
  return db;
};
const jobsDb = () => {
  const db = emptyDb();
  db.exec("CREATE TABLE jobs (id INTEGER PRIMARY KEY, kind TEXT, pr INTEGER, repo TEXT, started_at INTEGER, ended_at INTEGER, result TEXT)");
  return db;
};
const gateJob = (db: Database, pr: number, at: number, gate: object | null, kind = "gate", repo = "o/r", endedAt: number | null = at) =>
  db.query("INSERT INTO jobs (kind, pr, repo, started_at, ended_at, result) VALUES (?, ?, ?, ?, ?, ?)").run(kind, pr, repo, at, endedAt, gate === null ? null : JSON.stringify({ gate }));

test("direct merges are counted from the gate jobs without calling gh", () => {
  const now = Date.parse("2026-11-14T00:00:00Z");
  const db = jobsDb();
  const direct = { merged: true, reviewSkipped: true };
  gateJob(db, 7, now - 1000, direct);
  gateJob(db, 3, now - 2000, direct);
  gateJob(db, 3, now - 3000, direct); // the same PR twice is one
  gateJob(db, 9, now - 1000, { merged: true, reviewSkipped: false }); // a reviewed merge
  gateJob(db, 11, now - 1000, { merged: false, reviewSkipped: true }); // a verdict that did not merge
  gateJob(db, 12, now - 8 * 86_400_000, direct); // before the window
  gateJob(db, 13, now - 1000, direct, "review"); // not a verdict
  gateJob(db, 14, now - 1000, direct, "gate", "o/other"); // another repository
  gateJob(db, 15, now - 1000, null); // no judgement
  gateJob(db, 16, now - 7 * 86_400_000 - 1000, direct, "gate", "o/r", now - 7 * 86_400_000 + 1000); // started before the window, merged inside it
  // a stack run for reviewed top PR 21: its direct lower PR 20 is counted by its own entry; a lower PR with no entry's reviewSkipped (an older record) is not
  gateJob(db, 21, now - 1000, { merged: true, reviewSkipped: false, stack: [{ pr: 20, merged: true, reviewSkipped: true }, { pr: 22, merged: true }, { pr: 21, merged: true, reviewSkipped: false }] });
  // the repository as named (any case) against the jobs' lower-case one; no command is run (the function takes none)
  expect(directMerges(db, 7, now, () => "O/R")).toEqual([3, 7, 16, 20]);
  const r = kernelReport(db, { days: 1, now: 1000, directMerges: [3, 7] });
  expect(renderReport(r)).toContain("レビューなしで出た PR（判定が主レビューを省いてマージ）: 2 件");
});

test("directMerges is null when the repository cannot be named or the database has no job records, and the report says it could not count", () => {
  expect(directMerges(jobsDb(), 7, 0, () => { throw new Error("Cannot resolve repository"); })).toBeNull();
  expect(directMerges(emptyDb(), 7, 0, () => "o/r")).toBeNull();
  expect(renderReport(kernelReport(emptyDb(), { days: 1, now: 1000, directMerges: null }))).toContain("数えられない（リポジトリか仕事の記録が読めない）");
});

const experimentsDb = () => {
  const db = emptyDb();
  db.exec("CREATE TABLE experiments (id TEXT PRIMARY KEY, question TEXT NOT NULL, branch_a TEXT NOT NULL, branch_b TEXT NOT NULL, metric TEXT NOT NULL, window_days INTEGER NOT NULL, registered_at INTEGER NOT NULL, decided_at INTEGER, changed INTEGER, note TEXT)");
  return db;
};
const experiment = (db: Database, id: string, registeredAt: number, decidedAt: number | null, changed: number | null) =>
  db.query("INSERT INTO experiments (id, question, branch_a, branch_b, metric, window_days, registered_at, decided_at, changed) VALUES (?, 'q', 'a', 'b', 'm', 7, ?, ?, ?)").run(id, registeredAt, decidedAt, changed);

test("a database without the experiments table reports 実験の記録なし and zeros", () => {
  const r = kernelReport(emptyDb(), { days: 30, now: 1000 });
  expect(r.experiments).toEqual({ registered: 0, decided: 0, changed: 0, changedShare: null });
  expect(renderReport(r)).toContain("実験の記録なし");
});

test("experiments: 3 registered, 2 decided, 1 changed is 50% with 1 waiting for its record", () => {
  const db = experimentsDb();
  const now = 10_000_000_000;
  experiment(db, "e1", now - 1000, now - 500, 1);
  experiment(db, "e2", now - 1000, now - 500, 0);
  experiment(db, "e3", now - 1000, null, null);
  const r = kernelReport(db, { days: 30, now });
  expect(r.experiments).toEqual({ registered: 3, decided: 2, changed: 1, changedShare: 0.5 });
  expect(renderReport(r)).toContain("決定を変えた実験: 1/2（50%）、記録待ち 1 件");
});

test("experiments registered before the window are not counted, even when decided inside it", () => {
  const db = experimentsDb();
  const now = 10_000_000_000;
  const day = 86_400_000;
  experiment(db, "old", now - 40 * day, now - day, 1); // registered outside, decided inside: left out whole
  experiment(db, "new", now - day, now - 1000, 0);
  const r = kernelReport(db, { days: 30, now });
  expect(r.experiments).toEqual({ registered: 1, decided: 1, changed: 0, changedShare: 0 });
  expect(renderReport(r)).toContain("決定を変えた実験: 0/1（0%）、記録待ち 0 件");
});

test("experiments registered but none decided read 実験の記録なし with the waiting count", () => {
  const db = experimentsDb();
  experiment(db, "e1", 900, null, null);
  const r = kernelReport(db, { days: 1, now: 1000 });
  expect(r.experiments).toMatchObject({ registered: 1, decided: 0, changedShare: null });
  expect(renderReport(r)).toContain("実験の記録なし、記録待ち 1 件");
});

const KERNEL = { Problem: ["明確", "曖昧", "不明"], Fit: ["合う", "どの候補にも合わない", "不明"] };
const stored = (issues: Array<[number, string, "OPEN" | "CLOSED", Record<string, string> | null]>, unread: number[] = []) => ({
  repository: "acme/app",
  unread,
  issues: issues.map(([number, label, state, fields]) => ({ number, title: `t${number}`, state, labels: [label] , fields })),
}) as unknown as Parameters<typeof backlogReport>[0];

test("backlogReport counts the open PBIs' and requests' marks per axis, lists the ones that fit no candidate, and leaves Tasks, closed Issues and unread ones out", () => {
  const r = backlogReport(
    stored([
      [1, "type:pbi", "OPEN", { Problem: "明確", Fit: "合う" }],
      [9, "type:pbi", "OPEN", { Problem: "不明", Fit: "どの候補にも合わない" }],
      [5, "type:request", "OPEN", { Problem: "選択肢に無い値" }], // outside the choices: unmarked
      [7, "type:request", "OPEN", null], // not in the config's Project: unmarked on every axis, still counted
      [2, "type:task", "OPEN", { Problem: "明確", Fit: "どの候補にも合わない" }], // a Task: not counted
      [3, "type:pbi", "CLOSED", { Problem: "曖昧", Fit: "どの候補にも合わない" }], // closed: not counted
      [4, "type:pbi", "OPEN", { Problem: "曖昧", Fit: "どの候補にも合わない" }], // the last import could not read it: not counted, said
    ], [4]),
    KERNEL,
  );
  expect(r.byKind).toEqual({ pbi: 2, request: 2 });
  expect(r.unread).toBe(1);
  expect(r.axes).toEqual([
    { field: "Problem", counts: { 明確: 1, 曖昧: 0, 不明: 1 }, unmarked: 2 },
    { field: "Fit", counts: { 合う: 1, どの候補にも合わない: 1, 不明: 0 }, unmarked: 2 },
  ]);
  expect(r.unfit).toEqual([{ number: 9, title: "t9", kind: "pbi" }]);
  const text = renderBacklogReport(r);
  expect(text).toContain("PBI 2 件・要望 2 件");
  expect(text).toContain("| 明確 | 曖昧 | 不明 | 未印 |");
  expect(text).toContain("| 1 | 0 | 1 | 2 |");
  expect(text).toContain("- #9 [pbi] t9");
  expect(text).toContain("読めていない PBI・要望 1 件は数えていない");
  expect(text).toContain("記録が溜まれば見直す");
  expect(renderBacklogReport(backlogReport(stored([[1, "type:pbi", "OPEN", { Fit: "合う" }]]), KERNEL))).toContain("\nなし\n");
});

test("kernel-report --backlog refuses --days and --db, and a config without fields.kernel, with exit 1 and the reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-kernel-cli-"));
  try {
    const cfg = JSON.parse(readFileSync(join(import.meta.dir, "..", "ops.config.json"), "utf8"));
    delete cfg.fields.kernel;
    writeFileSync(join(dir, "ops.config.json"), JSON.stringify(cfg));
    const run = (...args: string[]) => spawnSync("bun", [join(import.meta.dir, "kernel-report.ts"), "--backlog", ...args], { encoding: "utf8", env: { ...process.env, BACKLOG_URL: "" } });
    for (const flag of ["--days", "--db"]) {
      const r = run(flag, "1");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`--backlog は ${flag} と併用できません`);
    }
    const r = run("--repo-dir", dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("fields.kernel がありません");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the drive comparison counts closed PBIs with one Task and one PR per process, and each column by hand", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-kernel-report-"));
  try {
    const path = join(dir, "switchboard.db");
    new Db(path).close();
    const raw = new Database(path);
    const now = Date.parse("2026-12-01T00:00:00Z");
    const closedAt = "2026-11-25T00:00:00Z";
    raw.query("INSERT INTO workspaces (id, name, path, kind, created_at, backlog_source) VALUES ('w1', 'w', '/w', 'repo', 1, ?)").run(JSON.stringify({ repository: "o/r" }));
    let ext = 0;
    const record = (kind: string, remote: object) => raw.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, fetch_state) VALUES ('github', 'github.com', 'o/r', ?, ?, ?, 'ok')").run(kind, String(++ext), JSON.stringify(remote));
    const issue = (number: number, state: string, parent: number | null, at = closedAt) => record("issue", { number, state, parent, closedAt: state === "CLOSED" ? at : null });
    const merged = (number: number, closes: number[], files: string[]) => record("pull-request", { number, state: "MERGED", closes, mergedAt: "2026-11-24T00:00:00Z", files, mergeCommit: `m${number}` });
    const task = (id: string, process: string, pbi: number, action = "complete") =>
      raw.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, status_at, created_at, updated_at, provenance, workspace_id, stage_issue, stage_action) VALUES (?, ?, 'claude', '/w', '[]', 'done', ?, ?, ?, ?, 'w1', ?, ?)").run(id, id, now, now - 5 * 86_400_000, now, prov(process, "s".repeat(64), 1, process === "p4-drive" ? "drive button" : "backlog stage complete"), pbi, action);
    const cost = (id: string, usd: number, source = "reported") => raw.query("INSERT INTO ledger (task_id, runner, input_tokens, output_tokens, cache_read, cache_write, cost_usd, source, ts) VALUES (?, 'claude', 0, 0, 0, 0, ?, ?, ?)").run(id, usd, source, now);
    const job = (id: string, kind: string, asReason: string | null) => raw.query("INSERT INTO jobs (kind, task_id, pr, cwd, status, started_at, as_reason) VALUES (?, ?, 1, '/w', 'pass', ?, ?)").run(kind, id, now, asReason);
    let seq = 0;
    const event = (id: string, ev: object) => raw.query("INSERT INTO events VALUES (?, ?, ?, ?)").run(id, ++seq, now, JSON.stringify(ev));
    const stop = (id: string, stopId: string, reason: string) => event(id, { t: "stop.record", stop: { id: stopId, reason } });
    const said = (id: string, text: string) => event(id, { t: "message.delta", role: "user", text });
    // drive PBI 10: Task 11, PR 100 (fixed again within 7 days)
    issue(10, "CLOSED", null); issue(11, "CLOSED", 10); merged(100, [11], ["a.ts"]);
    task("d1", "p4-drive", 10); cost("d1", 1); cost("d1", 0.5, "job"); job("d1", "review", null); job("d1", "review", null); job("d1", "review", "attack"); job("d1", "local-ci", null);
    stop("d1", "merge-ask-100", "decision"); stop("d1", "merge-ask-100", "decision"); stop("d1", "other", "permission");
    said("d1", "進行型から今の工程に戻しました。理由: x\n\n入口"); said("d1", "進行型から外れました。理由: y"); said("d1", "直してください");
    // pipeline PBIs 20 and 60: one Task, one PR each
    issue(20, "CLOSED", null); issue(21, "CLOSED", 20); merged(101, [21], ["b.ts"]);
    task("p1", "p0-pipeline", 20); cost("p1", 4); job("p1", "review", null); job("p1", "review", null); job("p1", "review", null); stop("p1", "ask", "decision");
    said("p1", "進行型から今の工程に戻しました。理由: not a drive Task");
    issue(60, "CLOSED", null); issue(61, "CLOSED", 60); merged(102, [61], ["c.ts"]);
    task("p2", "p0-pipeline", 60); cost("p2", 2); job("p2", "review", null);
    // left out: two Tasks (PBI 30), closed before the window (40), still open (50), another stage of PBI 20's Task
    issue(30, "CLOSED", null); issue(31, "CLOSED", 30); issue(32, "CLOSED", 30); merged(103, [31, 32], ["d.ts"]); task("p3", "p0-pipeline", 30); cost("p3", 100);
    issue(40, "CLOSED", null, "2026-09-01T00:00:00Z"); issue(41, "CLOSED", 40); merged(104, [41], ["e.ts"]); task("p4", "p0-pipeline", 40); cost("p4", 100);
    issue(50, "OPEN", null); issue(51, "OPEN", 50); task("p5", "p0-pipeline", 50); cost("p5", 100);
    issue(70, "CLOSED", null); issue(71, "CLOSED", 70); merged(105, [71], ["f.ts"]); merged(106, [71], ["f.ts"]); task("p7", "p0-pipeline", 70); cost("p7", 100); // one Task, two PRs
    task("p6", "p0-pipeline", 20, "to-tasks"); cost("p6", 100);
    raw.close();

    const db = new Database(path, { readonly: true });
    try {
      const git = { repository: "o/r", commits: [commit("2026-11-26T00:00:00Z", "fix: a again", ["a.ts"]), commit("2026-11-26T00:00:00Z", "fix: other", ["z.ts"])] };
      const r = kernelReport(db, { days: 30, now, git });
      expect(r.drive).toEqual([
        { process: "p4-drive", pbis: 1, costMedian: 1.5, reviewRoundsMedian: 2, reworked: 1, merged: 1, decisions: 1, returned: 2 },
        { process: "p0-pipeline", pbis: 2, costMedian: 3, reviewRoundsMedian: 2, reworked: 0, merged: 2, decisions: 1, returned: null },
      ]);
      const text = renderReport(r);
      expect(text).toContain("## PR の後の進行の比較（直近 30 日）");
      expect(text).toContain("| p4-drive | 1 | $1.50 | 2 | 1 / 1 | 1 | 2 |");
      expect(text).toContain("| p0-pipeline | 2 | $3.00 | 2 | 0 / 2 | 1 | - |");
      // without git history the rework cell is unknown, the rest is unchanged
      expect(kernelReport(db, { days: 30, now }).drive.map((d) => d.reworked)).toEqual([null, null]);
      // git reading another repository: the PBIs still count in every column but rework
      const elsewhere = kernelReport(db, { days: 30, now, git: { repository: "o/elsewhere", commits: [] } }).drive;
      expect(elsewhere.map((d) => [d.pbis, d.reworked])).toEqual([[1, null], [2, null]]);
      // a history that starts after the PRs merged judges none of them (unknown, not "not reworked")
      const late = kernelReport(db, { days: 30, now, git: { repository: "o/r", commits: [], since: Date.parse("2026-11-25T00:00:00Z") } }).drive;
      expect(late.map((d) => [d.pbis, d.reworked])).toEqual([[1, null], [2, null]]);
      expect(reasonKind("drive button")).toBe("button");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the drive comparison of a database without the job and event tables is two empty rows", () => {
  const r = kernelReport(requestDb(), { days: 30, now: 1000 });
  expect(r.drive.map((d) => [d.process, d.pbis])).toEqual([["p4-drive", 0], ["p0-pipeline", 0]]);
  expect(renderReport(r)).toContain("| p4-drive | 0 | - | - | - | - | - |");
});

// A database an older daemon still owns: provenance is there, the jobs table's later columns are not. The read-only report never
// migrates it and still prints, with the comparison empty.
test("the report still prints on a database whose jobs table has no as_reason column yet", () => {
  const dir = mkdtempSync(join(tmpdir(), "kr-old-"));
  try {
    const path = join(dir, "switchboard.db");
    new Db(path).close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE jobs DROP COLUMN as_reason");
    raw.close();
    const db = new Database(path, { readonly: true });
    try {
      expect(renderReport(kernelReport(db, { days: 30 }))).toContain("# カーネルの報告");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
