// test-reads: none
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StopRecord, Task } from "@switchboard/protocol";
import { peersOf, taskLane } from "@switchboard/protocol";
import { asksFromTasks } from "./asks.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { reduceStops, stopMarks } from "./stops.ts";
import { dbPeers } from "./wait-owner.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-05T12:00:00Z");
const SOURCE = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } } as const;
let dir: string;
let db: Db;
let wsId: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "review.odd."));
  db = new Db(join(dir, "t.db"));
  wsId = db.upsertWorkspace({ name: "app", path: "/w/app", kind: "repo" }).id;
  const issue: BacklogSnapshotEntry = { objectKind: "issue", externalId: "I_40", fetchState: "fetched", remote: { number: 40, title: "p", url: "", state: "OPEN", stateReason: null, body: "", labels: ["type:pbi"], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null } };
  db.putBacklogSnapshot(SOURCE, { records: [issue], cursor: null, syncedAt: 5000 });
  db.setWorkspaceBacklogSource(wsId, SOURCE);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const mk = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, workspaceId: wsId, title: id, runner: "claude", cwd: "/w", scope: [], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "waits", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: NOW - HOUR, createdAt: NOW - 9 * HOUR, updatedAt: NOW - HOUR, ...over }) as Task;
const stop = (key: string, value: string, at: number): StopRecord => ({ id: "tk_w/s1", work: { workspaceId: wsId, issue: null, taskId: "tk_w" }, op: "wait", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: [{ key, value, met: false }], answer: null, actions: [], state: "waiting", at });
const run = (w: Task, records: StopRecord[]) => {
  db.insertTask(w);
  for (const r of records) db.appendEvent(w.id, { t: "stop.record", stop: r });
  const marks = stopMarks(db, [w], NOW, { waitLimitMs: 6 * HOUR });
  const asks = asksFromTasks({ approvals: [], tasks: [w], lastTurnQuestions: () => null, permissionEvents: () => [], stops: () => reduceStops(records), stopMark: (t) => marks[t.id] ?? null, peer: dbPeers(db), workspaceName: () => null, now: NOW });
  return { mark: marks[w.id]!, asks: asks.filter((a) => a.kind === "wait") };
};
const lostLine = (ts: number) => {
  db.appendEvent("tk_w", { t: "status", text: "裏で実行中の処理が前回のデーモンの終了で失われました: sleep 600" });
  db.sqlite.query("UPDATE events SET ts = ? WHERE task_id = 'tk_w' AND json LIKE '%失われました%'").run(ts);
};

/** A turn of the Task that ended at `ts`. */
const turnEnd = (ts: number) => {
  db.appendEvent("tk_w", { t: "session.end", status: "ok", summary: "done" });
  db.sqlite.query("UPDATE events SET ts = ? WHERE rowid = (SELECT max(rowid) FROM events)").run(ts);
};

test("a turn that ran after the restart and reported the same stop again is not 'lost'", () => {
  const w = mk("tk_w", { waits: [{ kind: "depends", key: "pr#9", label: "PR #9", since: NOW - 5 * HOUR, until: NOW + 24 * HOUR }] });
  db.insertTask(w);
  db.appendEvent("tk_w", { t: "stop.record", stop: stop("pr#9", "open", NOW - 5 * HOUR) });
  turnEnd(NOW - 5 * HOUR);
  lostLine(NOW - 4 * HOUR);
  db.sqlite.query("INSERT INTO daemon_runs (started_at) VALUES (?)").run(NOW - 4 * HOUR);
  // the resumed turn (after the restart) ends on the same stop id
  turnEnd(NOW - HOUR);
  db.sqlite.query("DELETE FROM tasks WHERE id = 'tk_w'").run();
  const { asks, mark } = run(w, [stop("pr#9", "open", NOW - HOUR)]);
  expect(mark.lostSince ?? null).toBeNull();
  expect(asks).toEqual([]);
});

test("a stop record the daemon writes after the restart, with no turn of the Task, leaves the runs lost", () => {
  const w = mk("tk_w", { waits: [{ kind: "depends", key: "pr#9", label: "PR #9", since: NOW - 5 * HOUR, until: NOW + 24 * HOUR }] });
  db.insertTask(w);
  db.appendEvent("tk_w", { t: "stop.record", stop: stop("pr#9", "open", NOW - 5 * HOUR) });
  turnEnd(NOW - 5 * HOUR);
  lostLine(NOW - 4 * HOUR);
  db.sqlite.query("INSERT INTO daemon_runs (started_at) VALUES (?)").run(NOW - 4 * HOUR);
  db.sqlite.query("DELETE FROM tasks WHERE id = 'tk_w'").run();
  // the daemon reports the stop again (a job condition met, an answer written) after the restart
  const { asks, mark } = run(w, [stop("pr#9", "open", NOW - HOUR)]);
  expect(mark.lostSince).toBe(NOW - 4 * HOUR);
  expect(taskLane(w, mark, NOW)).toBe("needs");
  expect(asks).toHaveLength(1);
});

test("a lost wait on a date that moves to 要対応 has a question", () => {
  const value = "2026-12-20T00:00:00Z";
  const w = mk("tk_w", { waits: [{ kind: "date", key: `after:${value}`, label: `期日 ${value}`, since: NOW - 5 * HOUR, until: Date.parse(value) }] });
  db.insertTask(w);
  db.appendEvent("tk_w", { t: "status", text: "x" });
  db.sqlite.query("DELETE FROM tasks WHERE id = 'tk_w'").run();
  db.insertTask(w);
  lostLine(NOW - 4 * HOUR);
  db.sqlite.query("INSERT INTO daemon_runs (started_at) VALUES (?)").run(NOW - 4 * HOUR);
  db.sqlite.query("DELETE FROM tasks WHERE id = 'tk_w'").run();
  const { asks, mark } = run(w, [stop("after", value, NOW - 5 * HOUR)]);
  expect(taskLane(w, mark, NOW)).toBe("needs");
  expect(asks.length).toBe(1);
});

test("an archived owner Task: the screen's lane and core's question agree", () => {
  db.insertTask(mk("t_owner", { stage: { issue: 40, action: "complete" }, outcome: "finished" }));
  db.updateTask("t_owner", { archivedAt: NOW - HOUR });
  const w = mk("tk_w", { waits: [{ kind: "depends", key: "issue#40", label: "Issue #40", since: NOW - 5 * HOUR, until: NOW + 24 * HOUR }] });
  const { asks, mark } = run(w, [stop("issue#40", "open", NOW - 5 * HOUR)]);
  // the screen holds GET /api/tasks: the Tasks not archived
  const screen = taskLane(w, mark, NOW, peersOf(db.listTasks(false)));
  expect({ screen, asked: asks.length }).toEqual({ screen: asks.length ? "needs" : "waits", asked: asks.length });
});

test("a superseded stage Task whose owner stopped is not moved to 要対応 without a question", () => {
  db.insertTask(mk("t_owner", { stage: { issue: 40, action: "complete" }, outcome: "finished" }));
  // superseded: the wait watch stores no wait for it
  const w = mk("tk_w", { waits: null as never });
  const { asks, mark } = run(w, [stop("issue#40", "open", NOW - 5 * HOUR)]);
  const screen = taskLane(w, mark, NOW, peersOf(db.listTasks(false)));
  expect({ screen, asked: asks.length }).not.toEqual({ screen: "needs", asked: 0 });
});
