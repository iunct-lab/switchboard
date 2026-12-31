import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@switchboard/protocol";
import { estimateOf, estimatesOf, judgeOf, profileDiffs, spBaselines, withinShare, type PbiActual, type PbiProfile } from "./backlog-estimate.ts";
import { Db, abortOrphanedTasks } from "./db.ts";
import { bundledIssues, implementTasksOf, implementTimes, turnTimes, turnTimesSql } from "./db/issue-work.ts";
import { delegatedNote, taskModelSkippedNote } from "./evals.ts";
import { commitEventsArchive, prepareEventsArchive } from "./events-archive.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

// The estimate's arithmetic, with no database: the actuals are given.

/** Five closed PBIs of 3 Story Points, each split into 2 Task Issues: 20, 30, 40, 50, 60 minutes per Task Issue. */
const withTasks: PbiActual[] = [40, 60, 80, 100, 120].map((m, i) => ({ number: 100 + i, storyPoints: 3, taskIssues: 2, implementMs: m * MIN, splitMs: 0 }));
/** Five closed PBIs of 3 Story Points with no Task Issue: 10 to 50 minutes. */
const noTasks: PbiActual[] = [10, 20, 30, 40, 50].map((m, i) => ({ number: 200 + i, storyPoints: 3, taskIssues: 0, implementMs: m * MIN, splitMs: 0 }));

test("the split's run time spreads over the PBIs that were split (a PBI with 0 is left out)", () => {
  const split = (number: number, taskIssues: number, splitMs: number): PbiActual => ({ number, storyPoints: 3, taskIssues, implementMs: MIN, splitMs });
  const b = spBaselines([split(1, 2, 4 * MIN), split(2, 0, 0), split(3, 2, 8 * MIN), split(4, 2, 6 * MIN)]);
  // the three split PBIs are 4, 8 and 6 minutes (the one with none is out): the median is 6
  expect(b[0]!.splitMs.p50).toBe(6 * MIN);
  expect(b[0]!.count).toBe(4);
  expect(b[0]!.withTasks).toBe(3);
});

test("an open PBI with Task Issues: the Task count times the median run time per Task Issue of the same Story Points", () => {
  const est = estimateOf(spBaselines(withTasks), 3, 3);
  // per Task Issue 20, 30, 40, 50, 60 min: p25 30, p50 40, p75 50; three Task Issues
  expect(est).toEqual({ kind: "range", p25: 90 * MIN, p50: 120 * MIN, p75: 150 * MIN, basis: "tasks", taskCount: 3, perTaskP50: 40 * MIN, count: 5, days: 45 });
});

test("an open PBI with no Task Issue: the spread of the run time of the closed PBIs of the same Story Points", () => {
  const est = estimateOf(spBaselines(noTasks), 3, 0);
  expect(est).toEqual({ kind: "range", p25: 20 * MIN, p50: 30 * MIN, p75: 40 * MIN, basis: "points", taskCount: 0, perTaskP50: null, count: 5, days: 45 });
});

test("four closed PBIs of the same Story Points give no estimate, with the count", () => {
  const four = noTasks.slice(0, 4);
  expect(estimateOf(spBaselines(four), 3, 0)).toEqual({ kind: "none", reason: "few", count: 4, days: 45 });
  expect(estimateOf(spBaselines(withTasks.slice(0, 4)), 3, 2)).toEqual({ kind: "none", reason: "few", count: 4, days: 45 });
});

test("the Task basis counts only the split PBIs, so PBIs with no Task Issue do not make up its count", () => {
  expect(estimateOf(spBaselines([...withTasks.slice(0, 2), ...noTasks]), 3, 2)).toEqual({ kind: "none", reason: "few", count: 2, days: 45 });
});

test("a PBI with no Story Points gives no estimate", () => {
  expect(estimateOf(spBaselines(withTasks), null, 2)).toEqual({ kind: "none", reason: "no-points", count: 0, days: 45 });
});

test("other Story Points do not mix into the baseline of the one asked for", () => {
  const eight: PbiActual[] = [1, 2, 3, 4, 5].map((m, i) => ({ number: 300 + i, storyPoints: 8, taskIssues: 0, implementMs: m * 10 * HOUR, splitMs: 0 }));
  const est = estimateOf(spBaselines([...noTasks, ...eight]), 3, 0);
  expect(est).toMatchObject({ kind: "range", p50: 30 * MIN, count: 5 });
  expect(estimateOf(spBaselines([...noTasks, ...eight]), 13, 0)).toEqual({ kind: "none", reason: "few", count: 0, days: 45 });
});

// The run time and the stage Tasks, read from the events and the tasks table.

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-estimate-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const start = (runnerSessionId = "s") => ({ t: "session.start", runnerSessionId, model: "m", effort: "e" }) as unknown as AgentEvent;
const end = () => ({ t: "session.end", summary: "done" }) as unknown as AgentEvent;

function addTask(id: string, opts: { workspace?: string; issue?: number | null; action?: string | null } = {}): void {
  db.sqlite
    .query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, created_at, updated_at, status_at, stage_issue, stage_action) VALUES (?, ?, ?, 'claude', '/w', '[]', 'done', 1, 1, 1, ?, ?)")
    .run(id, opts.workspace ?? "ws-a", id, opts.issue ?? null, opts.action ?? null);
}

test("turnTimes adds the turns and leaves out the wait between them", () => {
  db.appendEventAt("t1", start(), 1_000);
  db.appendEventAt("t1", end(), 1_000 + MIN);
  db.appendEventAt("t1", start(), 1_000 + 3 * HOUR);
  db.appendEventAt("t1", end(), 1_000 + 3 * HOUR + MIN);
  expect(turnTimes(db.sqlite, ["t1"]).get("t1")).toEqual({ runMs: 2 * MIN, turns: 2, openSince: null });
});

test("turnTimes leaves the turn still running out of the run time and returns its start", () => {
  db.appendEventAt("t2", start(), 1_000);
  db.appendEventAt("t2", end(), 1_000 + 4_000);
  db.appendEventAt("t2", start(), 9_000);
  expect(turnTimes(db.sqlite, ["t2"]).get("t2")).toEqual({ runMs: 4_000, turns: 1, openSince: 9_000 });
});

test("turnTimes does not count a turn that was never ended before the next one started", () => {
  db.appendEventAt("t3", start(), 1_000);
  db.appendEventAt("t3", start(), 2_000);
  db.appendEventAt("t3", end(), 2_500);
  expect(turnTimes(db.sqlite, ["t3"]).get("t3")).toEqual({ runMs: 500, turns: 1, openSince: null });
});

test("turnTimes has no entry for a Task with no session.start, and an empty list reads nothing", () => {
  db.appendEventAt("t4", end(), 1_000);
  expect(turnTimes(db.sqlite, ["t4"]).has("t4")).toBe(false);
  expect(turnTimes(db.sqlite, []).size).toBe(0);
});

test("turnTimes counts a turn the daemon's death cut up to its last event, not to the end written at the restart", () => {
  addTask("t5", { issue: 7, action: "complete" });
  db.sqlite.query("UPDATE tasks SET status = 'running' WHERE id = 't5'").run();
  db.appendEventAt("t5", start(), 1_000);
  // the runner works 10 minutes, asks for a permission, and the daemon is killed before an answer; the restart is now, long after
  db.appendEventAt("t5", { t: "permission.ask", id: "p", kind: "other", tool: "T", detail: "d" } as unknown as AgentEvent, 1_000 + 10 * MIN);
  // the restart closes the open permission and then the turn, both at its own time
  expect(abortOrphanedTasks(db)).toEqual(["t5"]);
  expect(turnTimes(db.sqlite, ["t5"]).get("t5")).toEqual({ runMs: 10 * MIN, turns: 1, openSince: null });
});

test("turnTimes answers as a newly opened database does after each change of a Task's turns and after its conversation is archived", async () => {
  const same = () => {
    const fresh = new Db(join(dir, "switchboard.db"));
    try {
      const now = turnTimes(db.sqlite, ["t6"]).get("t6");
      expect(now).toEqual(turnTimes(fresh.sqlite, ["t6"]).get("t6")!);
      return now;
    } finally {
      fresh.close();
    }
  };
  const delta = { t: "message.delta", role: "assistant", text: "a", messageId: "m1" } as unknown as AgentEvent;
  addTask("t6");
  db.appendEventAt("t6", start(), 1_000);
  db.appendEventAt("t6", end(), 2_000);
  expect(same()).toEqual({ runMs: 1_000, turns: 1, openSince: null });
  db.appendEventAt("t6", start(), 10_000);
  expect(same()).toEqual({ runMs: 1_000, turns: 1, openSince: 10_000 });
  db.appendEventAt("t6", end(), 13_000);
  expect(same()).toEqual({ runMs: 4_000, turns: 2, openSince: null });
  db.appendEventAt("t6", start(), 20_000);
  db.appendEventAt("t6", delta, 21_000);
  db.appendEventAt("t6", delta, 25_000);
  expect(same()).toEqual({ runMs: 4_000, turns: 2, openSince: 20_000 });
  db.appendEventAt("t6", { t: "session.end", status: "aborted", summary: "x" } as unknown as AgentEvent, 90_000);
  expect(same()).toEqual({ runMs: 9_000, turns: 3, openSince: null });
  // the archive drops the second delta, which the aborted turn ran up to; no turn starts or ends
  const out = join(dir, "archive");
  await prepareEventsArchive(db.sqlite, out, { days: 0 });
  expect(commitEventsArchive(db.sqlite, out, new Map([["t6", "key"]]))).toEqual(["t6"]);
  expect(same()).toEqual({ runMs: 5_000, turns: 3, openSince: null });
});

test("turnTimes counts again only the Tasks whose turns grew, and what a caller writes on its answer is not kept", () => {
  db.appendEventAt("kept", start(), 1_000);
  db.appendEventAt("kept", end(), 2_000);
  db.appendEventAt("grown", start(), 1_000);
  turnTimes(db.sqlite, ["kept", "grown"]).get("kept")!.runMs = 999;
  db.appendEventAt("grown", end(), 4_000);
  const spy = spyOn(db.sqlite, "query");
  try {
    const times = turnTimes(db.sqlite, ["kept", "grown"]);
    expect(times.get("kept")).toEqual({ runMs: 1_000, turns: 1, openSince: null });
    expect(times.get("grown")).toEqual({ runMs: 3_000, turns: 1, openSince: null });
    expect(spy.mock.calls.map((c) => String(c[0])).filter((sql) => sql.includes("LEAD("))).toEqual([turnTimesSql(1)]);
  } finally {
    spy.mockRestore();
  }
});

test("both of turnTimes' queries, the last seqs and the turns, read the events_session partial index", () => {
  db.appendEventAt("t1", start(), 1_000);
  const spy = spyOn(db.sqlite, "query");
  let sqls: string[];
  try {
    turnTimes(db.sqlite, ["t1"]);
    sqls = spy.mock.calls.map((c) => String(c[0])).filter((sql) => sql.includes("MAX(seq)") || sql === turnTimesSql(1));
  } finally {
    spy.mockRestore();
  }
  expect(sqls).toHaveLength(2);
  for (const sql of sqls) {
    const plan = db.sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all("t1") as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join("\n")).toContain("USING INDEX events_session");
  }
});

test("implementTimes sums the implementation and the split of one PBI in one workspace, and leaves the bundle and other workspaces out", () => {
  addTask("impl-a", { issue: 7, action: "complete" });
  db.appendEventAt("impl-a", start(), 1_000);
  db.appendEventAt("impl-a", end(), 1_000 + 10 * MIN);
  addTask("split-a", { issue: 7, action: "to-tasks" });
  db.appendEventAt("split-a", start(), 1_000);
  db.appendEventAt("split-a", end(), 1_000 + 3 * MIN);
  addTask("other-ws", { workspace: "ws-b", issue: 7, action: "complete" });
  db.appendEventAt("other-ws", start(), 1_000);
  db.appendEventAt("other-ws", end(), 1_000 + 99 * MIN);
  addTask("bundle", { issue: null, action: null });
  db.appendEventAt("bundle", start(), 1_000);
  db.appendEventAt("bundle", end(), 1_000 + 50 * MIN);
  expect(implementTimes(db.sqlite, ["ws-a"], [7]).get(7)).toEqual({ implementMs: 10 * MIN, splitMs: 3 * MIN, openSince: null });
  expect(implementTimes(db.sqlite, ["ws-b"], [7]).get(7)?.implementMs).toBe(99 * MIN);
  expect(implementTimes(db.sqlite, ["ws-a"], [8]).has(8)).toBe(false);
});

test("implementTimes reports the start of a complete Task's running turn as openSince", () => {
  addTask("running", { issue: 9, action: "complete" });
  db.appendEventAt("running", start(), 5_000);
  expect(implementTimes(db.sqlite, ["ws-a"], [9]).get(9)).toEqual({ implementMs: 0, splitMs: 0, openSince: 5_000 });
});

test("implementTasksOf reads the implementation Tasks' model, the model handed to (first three events only), judged result and cost", () => {
  const status = (text: string) => ({ t: "status", text }) as unknown as AgentEvent;
  const ledger = (taskId: string, cost: number) => db.sqlite.query("INSERT INTO ledger (task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cost_usd, source, ts) VALUES (?, 'claude', 'model-a', 1, 1, 0, 0, ?, 'reported', 1)").run(taskId, cost);
  addTask("pair", { issue: 7, action: "complete" });
  db.sqlite.query("UPDATE tasks SET model = 'model-a', judged_result = 'finished' WHERE id = 'pair'").run();
  db.appendEventAt("pair", status(delegatedNote("model-b")), 1_000);
  ledger("pair", 2.5);
  ledger("pair", 0.5);
  addTask("plain", { issue: 7, action: "complete" });
  db.appendEventAt("plain", status(taskModelSkippedNote("model-c")), 1_000);
  addTask("late", { issue: 7, action: "complete" });
  for (let i = 0; i < 3; i++) db.appendEventAt("late", status("other"), 1_000 + i);
  db.appendEventAt("late", status(delegatedNote("model-d")), 1_100);
  addTask("split", { issue: 7, action: "to-tasks" });
  db.appendEventAt("split", status(delegatedNote("model-e")), 1_000);
  addTask("other-ws", { workspace: "ws-b", issue: 7, action: "complete" });
  addTask("other-pbi", { issue: 8, action: "complete" });
  const rows = implementTasksOf(db.sqlite, ["ws-a"], [7]);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  expect(Object.keys(byId).sort()).toEqual(["late", "pair", "plain"]);
  expect(byId.pair).toEqual({ pbi: 7, id: "pair", model: "model-a", delegated: "model-b", judged: "finished", costUsd: 3 });
  expect(byId.plain).toEqual({ pbi: 7, id: "plain", model: null, delegated: null, judged: null, costUsd: 0 });
  expect(byId.late?.delegated).toBeNull();
  expect(implementTasksOf(db.sqlite, [], [7])).toEqual([]);
  expect(implementTasksOf(db.sqlite, ["ws-a"], [])).toEqual([]);
});

test("estimatesOf gives the same PBIs a different estimate in each workspace, from that workspace's own run time", () => {
  const closed = [1, 2, 3, 4, 5].map((n) => ({ number: n, storyPoints: 3, taskIssues: 0 }));
  for (const n of [1, 2, 3, 4, 5]) {
    addTask(`a${n}`, { workspace: "ws-a", issue: n, action: "complete" });
    db.appendEventAt(`a${n}`, start(), 1_000);
    db.appendEventAt(`a${n}`, end(), 1_000 + 10 * MIN);
    addTask(`b${n}`, { workspace: "ws-b", issue: n, action: "complete" });
    db.appendEventAt(`b${n}`, start(), 1_000);
    db.appendEventAt(`b${n}`, end(), 1_000 + HOUR);
  }
  const open = [{ number: 9, storyPoints: 3, taskCount: 0 }];
  expect(estimatesOf(db.sqlite, "ws-a", closed, open).get(9)).toMatchObject({ kind: "range", p50: 10 * MIN, count: 5, elapsed: null });
  expect(estimatesOf(db.sqlite, "ws-b", closed, open).get(9)).toMatchObject({ kind: "range", p50: HOUR, count: 5, elapsed: null });
});

// The outlier judgement: the same arithmetic, with no database. The closed PBIs of 3 Story Points: 10 to 50 minutes, median 30.

test("judgeOf: exactly twice the median is within, more than twice is an outlier", () => {
  const b = spBaselines(noTasks);
  expect(judgeOf(b, 3, 60 * MIN, false)).toMatchObject({ kind: "judged", implementMs: 60 * MIN, p50: 30 * MIN, ratio: 2, outlier: false, count: 5, days: 45 });
  expect(judgeOf(b, 3, 61 * MIN, false)).toMatchObject({ kind: "judged", ratio: 61 / 30, outlier: true });
  expect(judgeOf(b, 3, 15 * MIN, false)).toMatchObject({ kind: "judged", ratio: 0.5, outlier: false });
});

test("judgeOf gives no judgement for a bundle, a PBI with no Story Points, no actual, or fewer than 5 of its Story Points", () => {
  const b = spBaselines(noTasks);
  expect(judgeOf(b, 3, 90 * MIN, true)).toEqual({ kind: "none", reason: "bundle", count: 5, days: 45 });
  expect(judgeOf(b, null, 90 * MIN, false)).toEqual({ kind: "none", reason: "no-points", count: 0, days: 45 });
  expect(judgeOf(b, 3, 0, false)).toEqual({ kind: "none", reason: "no-actual", count: 5, days: 45 });
  expect(judgeOf(spBaselines(noTasks.slice(0, 4)), 3, 90 * MIN, false)).toEqual({ kind: "none", reason: "few", count: 4, days: 45 });
});

test("withinShare counts the judged PBIs whose ratio is from half to twice the median, both ends included", () => {
  const b = spBaselines(noTasks);
  const js = [judgeOf(b, 3, 15 * MIN, false), judgeOf(b, 3, 60 * MIN, false), judgeOf(b, 3, 90 * MIN, false), judgeOf(b, 3, 90 * MIN, true)];
  expect(withinShare(js)).toEqual({ within: 2, judged: 3 });
});

test("profileDiffs gives each count's median over the same Story Points' PBIs, in the profile's order", () => {
  const profile = (n: number): PbiProfile => ({ taskIssues: n, prs: n * 2, reviews: n * 3, implementLaunches: 1, userWaits: n % 2 });
  const same = [1, 2, 3, 4, 5].map(profile);
  const of = profile(6);
  expect(profileDiffs(of, same)).toEqual([
    { key: "taskIssues", value: 6, median: 3 },
    { key: "prs", value: 12, median: 6 },
    { key: "reviews", value: 18, median: 9 },
    { key: "implementLaunches", value: 1, median: 1 },
    { key: "userWaits", value: 0, median: 1 },
  ]);
});

test("bundledIssues reads the Issue numbers of the bundle Tasks in these workspaces only", () => {
  const insert = (id: string, workspace: string, prov: unknown) => {
    db.sqlite.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, created_at, updated_at, status_at) VALUES (?, ?, ?, 'claude', '/w', '[]', 'done', 1, 1, 1)").run(id, workspace, id);
    if (prov) db.setTaskProvenance(id, prov as never);
  };
  insert("bundle-a", "ws-a", { v: 1, process: { id: "p3-bundle", version: 1 }, processReason: null, issues: [7, 11] });
  insert("bundle-b", "ws-b", { v: 1, process: { id: "p3-bundle", version: 1 }, processReason: null, issues: [8] });
  insert("pipeline-a", "ws-a", { v: 1, process: { id: "p0-pipeline", version: 1 }, processReason: null, issues: [9] });
  insert("plain-a", "ws-a", null);
  expect([...bundledIssues(db.sqlite, ["ws-a"])].sort((a, b) => a - b)).toEqual([7, 11]);
  expect(bundledIssues(db.sqlite, []).size).toBe(0);
});
