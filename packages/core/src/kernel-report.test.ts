import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { choiceScores, kernelStrata, NO_PROCESS, NO_PROVENANCE, reasonGroup, reasonKind } from "./kernel-report.ts";

const prov = (process: string | null, skills: string, bytes: number | null, reason: string | null = null) => JSON.stringify({ v: 1, process: process ? { id: process, version: 1 } : null, processReason: reason, bundle: { skills, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: bytes, recordedAt: 1 });

const schema = `CREATE TABLE tasks (id TEXT, status TEXT, created_at INTEGER, status_at INTEGER, shadow_of TEXT, provenance TEXT, workspace_id TEXT, stage_issue INTEGER, stage_action TEXT);
  CREATE TABLE ledger (task_id TEXT, cost_usd REAL); CREATE TABLE task_evals (task_id TEXT, source TEXT, json TEXT);
  CREATE TABLE workspaces (id TEXT, backlog_source TEXT);
  CREATE TABLE backlog_records (repository TEXT, object_kind TEXT, remote TEXT)`;

/** A database with the two workspaces: w1 on a GitHub repository, w2 a Switchboard-only one (its backlog has no repository). */
const twoWorkspaces = () => {
  const db = new Database(":memory:");
  db.exec(schema);
  db.query("INSERT INTO workspaces VALUES ('w1', ?), ('w2', ?)").run(JSON.stringify({ repository: "o/one" }), JSON.stringify({ service: "switchboard", host: "local" }));
  return db;
};

const task = (db: Database, id: string, ws: string, process: string, reason: string | null, issue: number | null = null, action: string | null = null, created = 100) =>
  db.query("INSERT INTO tasks VALUES (?, 'done', ?, ?, NULL, ?, ?, ?, ?)").run(id, created, created + 60, prov(process, "s".repeat(64), 1, reason), ws, issue, action);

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

test("kernelStrata of one workspace counts only its Tasks; without the filter it counts all", () => {
  const db = twoWorkspaces();
  task(db, "a", "w1", "p0-pipeline", "backlog stage to-pbi");
  task(db, "b", "w1", "p1-direct", "direct button");
  task(db, "c", "w2", "p1-direct", "auto direct: 本文 100 字");
  task(db, "d", "w2", "p1-direct", "direct button");
  const count = (r: ReturnType<typeof kernelStrata>) => Object.fromEntries(r.strata.map((s) => [s.process, s.n]));
  const all = kernelStrata(db, { days: 1, now: 1000 });
  expect(all.tasks).toBe(4);
  expect(count(all)).toEqual({ "p1-direct": 3, "p0-pipeline": 1 });
  const w2 = kernelStrata(db, { days: 1, now: 1000, workspaceId: "w2" });
  expect(w2.tasks).toBe(2);
  expect(count(w2)).toEqual({ "p1-direct": 2 });
  expect(w2.strata[0]!.reasons).toEqual({ button: 1, auto: 1, returned: 0, other: 0, none: 0 });
  const w1 = kernelStrata(db, { days: 1, now: 1000, workspaceId: "w1" });
  expect(count(w1)).toEqual({ "p1-direct": 1, "p0-pipeline": 1 });
  expect(kernelStrata(db, { days: 1, now: 1000, workspaceId: "nobody" })).toEqual({ since: 1000 - 86_400_000, tasks: 0, strata: [] });
  db.close();
});

test("kernelStrata of a Switchboard-only workspace on its own still reads its groups, with 記録なし for a Task without provenance", () => {
  const db = new Database(":memory:");
  db.exec(schema);
  db.query("INSERT INTO workspaces VALUES ('w2', ?)").run(JSON.stringify({ service: "switchboard", host: "local" }));
  task(db, "x", "w2", "p1-direct", "direct button");
  db.query("INSERT INTO tasks (id, status, created_at, status_at, shadow_of, provenance, workspace_id) VALUES ('y', 'running', 100, 100, NULL, NULL, 'w2')").run();
  const r = kernelStrata(db, { days: 1, now: 1000, workspaceId: "w2" });
  expect(r.strata.map((s) => [s.key, s.n])).toEqual(expect.arrayContaining([["p1-direct", 1], [NO_PROVENANCE, 1]]));
  expect(r.strata).toHaveLength(2);
  expect(r.strata[0]!.durationMsMedian).toBe(60);
  db.close();
});

test("choiceScores of one workspace count only its requests and merge in its own repository", () => {
  const db = twoWorkspaces();
  task(db, "a", "w1", "p1-direct", "direct button", 11, "direct");
  task(db, "b", "w2", "p1-direct", "direct button", 12, "direct");
  db.query("INSERT INTO backlog_records VALUES ('o/one', 'pull-request', ?)").run(JSON.stringify({ state: "MERGED", closes: [11] }));
  db.query("INSERT INTO backlog_records VALUES ('o/one', 'pull-request', ?)").run(JSON.stringify({ state: "MERGED", closes: [12] }));
  expect(choiceScores(db, 0)).toEqual([{ group: "ボタン", chosen: 2, returned: 0, merged: 1 }]);
  expect(choiceScores(db, 0, "w1")).toEqual([{ group: "ボタン", chosen: 1, returned: 0, merged: 1 }]);
  // w2 has no repository, so o/one's merge of its request 12 does not count for w2
  expect(choiceScores(db, 0, "w2")).toEqual([{ group: "ボタン", chosen: 1, returned: 0, merged: 0 }]);
  db.close();
});
