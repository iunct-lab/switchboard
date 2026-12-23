import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogIssueData, BacklogSource, StopRecord, Task } from "@switchboard/protocol";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { holderOwner, markWaitFacts, ownerOf, refKey, waitMarkEnv } from "./wait-owner.ts";
import { lastStopMark } from "./stops.ts";
import { WAIT_KEPT_ACTION, waitAnswerAction } from "./waits.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const HOUR = 3_600_000;
const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };

let dir: string;
let db: Db;
let wsId: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard.wait-owner."));
  db = new Db(join(dir, "t.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const issue = (n: number, labels: string[], over: Partial<BacklogIssueData> = {}): BacklogSnapshotEntry => ({
  objectKind: "issue", externalId: `I_${n}`, fetchState: "fetched",
  remote: { number: n, title: `題 ${n}`, url: `https://github.com/acme/app/issues/${n}`, state: "OPEN", stateReason: null, body: "", labels, milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null, ...over },
});
const pr = (n: number, closes: number[], headRefName: string | null = null): BacklogSnapshotEntry => ({ objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched", remote: { number: n, state: "OPEN", isDraft: false, labels: [], closes, mergeCommit: null, updatedAt: "2026-10-02T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null } });

const mk = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, workspaceId: wsId, title: id, runner: "claude", cwd: "/w", scope: [], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "waits", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1, ...over }) as Task;

/** The records of workspace `acme/app`: PBI 10 with Task 11 (its stage Task t_last), a request 20 with no parent, PR 111 closing Task 11, PR 110 closing PBI 10. */
function backlog() {
  const ws = db.upsertWorkspace({ name: "app", path: "/w/app", kind: "repo" });
  wsId = ws.id;
  db.putBacklogSnapshot(SOURCE, { records: [issue(10, ["type:pbi"], { subIssues: [11] }), issue(11, ["type:task"], { parent: 10 }), issue(20, ["type:request"]), pr(110, [10]), pr(111, [11]), pr(112, []), pr(113, [], "sb/bundle-10-wait"), pr(114, [], "sb/11-wait"), pr(115, [], "feature/x")], cursor: null, syncedAt: 5000 });
  db.setWorkspaceBacklogSource(ws.id, SOURCE);
  db.insertTask(mk("t_first", { stage: { issue: 10, action: "to-tasks" }, createdAt: 10, outcome: "finished" }));
  db.insertTask(mk("t_last", { stage: { issue: 10, action: "complete" }, createdAt: 20, outcome: "finished" }));
}

describe("holderOwner", () => {
  test("a holder's ref gives the owning Task with its lane and since when; none when the records name no Task", () => {
    backlog();
    const of = (ref: string) => holderOwner(db, wsId, refKey(ref)!, NOW);
    const lane = (over: Partial<Task>) => {
      db.sqlite.query("DELETE FROM tasks WHERE id = 't_last'").run();
      db.insertTask(mk("t_last", { stage: { issue: 10, action: "complete" }, createdAt: 20, statusAt: 30, ...over }));
      return of("PR #111");
    };
    expect(lane({ outcome: "needs_action" })).toEqual({ taskId: "t_last", title: "t_last", state: "needs", since: 30 });
    expect(lane({ status: "running" })?.state).toBe("active");
    expect(lane({ outcome: "waits" })?.state).toBe("waits");
    expect(lane({ outcome: "finished" })?.state).toBe("ended");
    for (const ref of ["PR #110", "Task #11", "#10 の順番"]) expect(of(ref)?.taskId).toBe("t_last");
    // a PR closing nothing, a PBI with no stage Task, and a Task that is gone: no owner
    expect(of("PR #112")).toBeNull();
    db.sqlite.query("DELETE FROM tasks").run();
    expect(of("PR #111")).toBeNull();
    expect(refKey("Issue #12")).toBe("issue#12");
    expect(refKey("PR9")).toBeNull();
  });
});

describe("ownerOf", () => {
  test("an Issue that is a PBI is its own owner, a Task's is its parent PBI, a PR's is its closed Issue's, each with the PBI's last stage Task", () => {
    backlog();
    const owner = { pbi: { number: 10, title: "題 10" }, taskId: "t_last" };
    expect(ownerOf(db, wsId, "issue#10")).toEqual(owner);
    expect(ownerOf(db, wsId, "issue#11")).toEqual(owner);
    expect(ownerOf(db, wsId, "pr#111")).toEqual(owner);
    expect(ownerOf(db, wsId, "pr#110")).toEqual(owner);
    // a PR that closes nothing is the one its branch names: a bundle's PBI, or a Task
    expect(ownerOf(db, wsId, "pr#113")).toEqual(owner);
    expect(ownerOf(db, wsId, "pr#114")).toEqual(owner);
  });

  test("a PBI with no stage Task has an owner with no Task; what cannot be told has none: a request, a PR closing nothing, a number not stored, a job, a workspace with no backlog", () => {
    backlog();
    db.sqlite.query("DELETE FROM tasks").run();
    expect(ownerOf(db, wsId, "issue#10")).toEqual({ pbi: { number: 10, title: "題 10" }, taskId: null });
    for (const key of ["issue#20", "pr#112", "pr#115", "pr#999", "issue#999", "job#3", "after"]) expect(ownerOf(db, wsId, key)).toBeUndefined();
    expect(ownerOf(db, db.upsertWorkspace({ name: "none", path: "/w/none", kind: "repo" }).id, "issue#10")).toBeUndefined();
  });
});

describe("markWaitFacts", () => {
  const stop = (taskId: string, conditions: Array<{ key: string; met?: boolean }>, over: Partial<StopRecord> = {}): StopRecord => ({ id: `${taskId}/s1`, work: { workspaceId: wsId, issue: null, taskId }, op: "wait", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: conditions.map((c) => ({ key: c.key, value: "open", met: c.met ?? false })), answer: null, actions: [], state: "waiting", at: NOW - 5 * HOUR, ...over });
  const job = (taskId: string, over: Partial<Parameters<Db["insertJob"]>[0]> = {}) => db.insertJob({ kind: "review", taskId, pr: 1, runner: null, cwd: "/w/job", startedAt: NOW - 5 * HOUR, repo: "acme/app", head: null, as: null, kinds: [], ...over });
  const factsOf = (t: Task, records: StopRecord[], env = {}) => markWaitFacts(db, t, lastStopMark(records)!, records, NOW, { waitLimitMs: 6 * HOUR, ...env });
  const waiter = () => {
    backlog();
    return mk("t_wait");
  };

  test("a pr / issue condition carries its owner, a job or a date does not; only a Task that waits (outcome waits, stop waiting) is read", () => {
    const t = waiter();
    const records = [stop(t.id, [{ key: "pr#111" }, { key: "issue#20" }, { key: "after" }, { key: "issue#10", met: true }])];
    const { conditions } = factsOf(t, records);
    expect(conditions.map((c) => c.owner?.pbi.number ?? null)).toEqual([10, null, null, null]);
    expect(conditions[0]!.owner!.taskId).toBe("t_last");
    expect(factsOf({ ...t, outcome: "needs_action" }, records).conditions).toEqual(lastStopMark(records)!.conditions);
    expect(factsOf(t, [stop(t.id, [{ key: "pr#111" }], { state: "retrying" })]).conditions[0]!.owner).toBeUndefined();
  });

  test("a job that failed is odd at once, one in the host's queue half the wait limit after it began, one that runs or passed is not listed", () => {
    const t = waiter();
    const failed = job(t.id);
    db.finishJob(failed.id, { status: "fail", exitCode: 1, summary: "", endedAt: NOW - 2 * HOUR });
    const queued = job(t.id, { cwd: "/w/queued" });
    const running = job(t.id, { cwd: "/w/running" });
    const passed = job(t.id);
    db.finishJob(passed.id, { status: "pass", exitCode: 0, summary: "", endedAt: NOW - HOUR });
    const records = [stop(t.id, [failed, queued, running, passed].map((j) => ({ key: `job#${j.id}` })))];
    const { jobs } = factsOf(t, records, { queued: (j: { cwd: string }) => j.cwd === "/w/queued" });
    expect(jobs).toEqual([
      { key: `job#${failed.id}`, state: "failed", since: NOW - 2 * HOUR, oddAt: NOW - 2 * HOUR, word: "見直し" },
      { key: `job#${queued.id}`, state: "queued", since: NOW - 5 * HOUR, oddAt: NOW - 5 * HOUR + 3 * HOUR, word: "見直し" },
      { key: `job#${running.id}`, state: "running", since: NOW - 5 * HOUR, oddAt: NOW - 5 * HOUR, word: "見直し" },
    ]);
    // the person's 待ち続ける is on the entry
    const kept = [stop(t.id, [{ key: `job#${failed.id}` }], { actions: [{ attempt: 1, at: NOW - HOUR, what: waitAnswerAction(WAIT_KEPT_ACTION, `job#${failed.id}`), ok: true }] })];
    expect(factsOf(t, kept).jobs![0]!.keptAt).toBe(NOW - HOUR);
  });

  test("lostSince is when the daemon began again after the stop and wrote that the background runs were lost; none when it did not start after the stop, the line is older than the stop, or 待ち続ける came after it", () => {
    const t = waiter();
    const records = [stop(t.id, [{ key: "pr#111" }])];
    const lost = (ts: number) => db.sqlite.query("INSERT INTO events (task_id, seq, ts, json) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE task_id = ?), ?, ?)").run(t.id, t.id, ts, JSON.stringify({ t: "status", text: "裏で実行中の処理が前回のデーモンの終了で失われました: sleep 600" }));
    const start = (at: number) => db.sqlite.query("INSERT INTO daemon_runs (started_at) VALUES (?)").run(at);
    expect(factsOf(t, records).lostSince).toBeUndefined();
    lost(NOW - 4 * HOUR);
    expect(factsOf(t, records).lostSince).toBeUndefined();
    start(NOW - 4 * HOUR);
    expect(factsOf(t, records).lostSince).toBe(NOW - 4 * HOUR);
    // a line from before the stop was reported is of an earlier wait
    expect(factsOf(t, [stop(t.id, [{ key: "pr#111" }], { at: NOW - 3 * HOUR })]).lostSince).toBeUndefined();
    // the line that is not of a daemon restart (the runner's own end) is not it
    db.sqlite.query("DELETE FROM events").run();
    db.sqlite.query("INSERT INTO events (task_id, seq, ts, json) VALUES (?, 1, ?, ?)").run(t.id, NOW - 4 * HOUR, JSON.stringify({ t: "status", text: "裏で実行中の処理がランナーの終了で失われました: sleep 600" }));
    expect(factsOf(t, records).lostSince).toBeUndefined();
    lost(NOW - 4 * HOUR);
    const kept = [stop(t.id, [{ key: "pr#111" }], { actions: [{ attempt: 1, at: NOW - HOUR, what: waitAnswerAction(WAIT_KEPT_ACTION, "pr#111"), ok: true }] })];
    expect(factsOf(t, kept).lostSince).toBeUndefined();
    expect(factsOf(t, kept).conditions[0]!.keptAt).toBe(NOW - HOUR);
  });
});

describe("waitMarkEnv", () => {
  test("a job is queued when the host's queue holds a waiter of its Task in its folder; the queue is read once and only when asked", () => {
    const home = join(dir, "home");
    const state = join(home, ".local", "state", "ops-kit", "heavy");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "wait-1-abc.json"), JSON.stringify({ pid: process.pid, name: "review", cwd: "/w/job", taskId: "t_a", queuedAt: new Date(NOW).toISOString(), reason: "slot" }));
    const env = waitMarkEnv(HOUR, home);
    expect(env.waitLimitMs).toBe(HOUR);
    expect(env.queued!({ taskId: "t_a", cwd: "/w/job" })).toBe(true);
    expect(env.queued!({ taskId: "t_a", cwd: "/w/other" })).toBe(false);
    expect(env.queued!({ taskId: "t_b", cwd: "/w/job" })).toBe(false);
  });
});
