import { expect, test } from "bun:test";
import { taskSummary } from "@switchboard/protocol";
import type { Ask, AskBatch, StopReasonCode, StopState, Task, TaskOutcome, TaskStatus, TaskStopMark } from "@switchboard/protocol";
import { activeLabel, attentionGroups, heldKey, listedTaskIds, runningTasks, waitingCount, waitingRows, waitOwnerLine, waitText, endedLabel, judgementNote, outcomeDotClass, outcomeIsDerived, outcomeIsSettable, outcomeLabel, needsLabel, outcomeOptions, marksFromList, queuePosition, stopCandidates, stopsToRead, terminalMark } from "./attention.ts";
import { waitingAskRowsOf } from "./taskList.ts";

const NOW = 1_000_000;
const task = (id: string, status: TaskStatus, outcome: TaskOutcome, reviewedAt: number | null = null, updatedAt = 1): Task => ({ id, workspaceId: null, title: id, runner: "claude", cwd: "/w", scope: ["/w"], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome, reviewedAt, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 0, createdAt: 0, updatedAt, queuedAt: null });

const mark = (reason: StopReasonCode, state: StopState, key = "k", conditions: TaskStopMark["conditions"] = []): TaskStopMark => ({ key, reason, state, conditions, count: 1, answered: false });
// what 要対応 shows of one Task, and the order of its Tasks: Home reads attentionGroups (when the questions cannot be read)
// no notice and no batch: every question is counted
const shown = { stall: null, batches: [] };
const needsAttention = (x: Task, m?: TaskStopMark) => attentionGroups([x], m ? { [x.id]: m } : null, NOW).needs.length > 0;
const attentionList = (xs: Task[], marks: Record<string, TaskStopMark> | null) => attentionGroups(xs, marks, NOW).needs.flatMap((g) => g.tasks);
test("needsAttention: by lane — a done / error Task not reviewed yet whose outcome is 要対応 / 失敗; an open approval always; never 完了, 待ち, 未判定, an aborted, a running or idle one", () => {
  for (const status of ["done", "error"] as const) {
    expect(needsAttention(task("t", status, "finished")), `${status} finished`).toBe(false);
    expect(needsAttention(task("t", status, "waits")), `${status} waits`).toBe(false);
    expect(needsAttention(task("t", status, "unknown")), `${status} unknown`).toBe(false);
    for (const outcome of ["needs_action", "failed"] as const) {
      expect(needsAttention(task("t", status, outcome)), `${status} ${outcome}`).toBe(true);
      expect(needsAttention(task("t", status, outcome, 5)), `${status} ${outcome} reviewed`).toBe(false);
    }
  }
  // an aborted Task ends whatever its outcome says
  for (const outcome of ["finished", "needs_action", "waits", "failed", "unknown"] as const) expect(needsAttention(task("t", "aborted", outcome)), `aborted ${outcome}`).toBe(false);
  // an open approval needs the person whatever the judge guessed
  expect(needsAttention(task("t", "waiting", "finished"))).toBe(true);
  // the stop mark decides nothing: 完了 stays out whatever the mark says, 要対応 stays in
  expect(needsAttention(task("t", "done", "finished"), mark("decision", "waiting"))).toBe(false);
  expect(needsAttention(task("t", "done", "needs_action"), mark("depends", "waiting"))).toBe(true);
  for (const status of ["running", "background", "idle"] as const) for (const outcome of ["finished", "needs_action", "waits", "failed", "unknown"] as const) expect(needsAttention(task("t", status, outcome))).toBe(false);
});

test("stopCandidates: the stopped tasks not reviewed yet, 待ち ones too; not 完了, running, idle or reviewed ones", () => {
  const ids = stopCandidates([
    task("done", "done", "finished"),
    task("waits", "done", "waits"),
    task("ask", "waiting", "finished"),
    task("failed", "error", "failed"),
    task("reviewed", "done", "needs_action", 5),
    task("running", "running", "unknown"),
    task("idle", "idle", "finished"),
  ]).map((t) => t.id);
  expect(ids).toEqual(["waits", "ask", "failed"]);
});

test("stopsToRead: read when a candidate comes, moves status or a stop record comes; not when one goes away, only changes other fields, or there is none", () => {
  const done = task("done", "done", "unknown");
  const run = task("running", "running", "unknown");
  expect(stopsToRead(null, [run], 0).read).toBe(false);
  const first = stopsToRead(null, [done, run], 0);
  expect(first.read).toBe(true);
  // the same candidates and the same rev (what the list already covered): not read
  expect(stopsToRead(first.seen, [done, run], 0).read).toBe(false);
  // a stop record came: read, once
  const rec = stopsToRead(first.seen, [done, run], 1);
  expect(rec.read).toBe(true);
  expect(stopsToRead(rec.seen, [done, run], 1).read).toBe(false);
  // a title or a judged outcome moves updatedAt, not the mark
  expect(stopsToRead(first.seen, [{ ...done, updatedAt: 9, title: "renamed", outcome: "finished" }, task("running", "running", "unknown", null, 9)], 0).read).toBe(false);
  expect(stopsToRead(first.seen, [run], 0).read).toBe(false);
  expect(stopsToRead(first.seen, [done, task("running", "done", "unknown")], 0).read).toBe(true);
  expect(stopsToRead(first.seen, [{ ...done, statusAt: 5 }], 0).read).toBe(true);
  // no candidate: nothing to read, even for a new record
  expect(stopsToRead(first.seen, [run], 2).read).toBe(false);
  // one that went away and came back (確認済み undone) is read again
  const gone = stopsToRead(first.seen, [task("done", "done", "unknown", 3)], 0);
  expect(gone.read).toBe(false);
  expect(stopsToRead(gone.seen, [done], 0).read).toBe(true);
});

test("marksFromList: only the items with a stop become marks, by Task id", () => {
  const mark = { key: "k", reason: "done_report", state: "open", conditions: [], count: 1, answered: false } as unknown as TaskStopMark;
  const a = { ...task("a", "done", "unknown"), stop: mark };
  const b = task("b", "done", "unknown");
  expect(marksFromList([a, b])).toEqual({ a: mark });
  expect(marksFromList([b])).toEqual({});
});

test("attentionList: 要対応 → 失敗, newest first within each; 完了, 未判定, 待ち, reviewed and running ones left out, whatever their stop mark says", () => {
  const list = attentionList([
    task("done-old", "done", "finished", null, 1),
    task("unknown-new", "done", "unknown", null, 9),
    task("failed", "error", "failed", null, 2),
    task("ask-old", "waiting", "needs_action", null, 3),
    task("ask-new", "done", "needs_action", null, 8),
    task("stopped-done", "done", "finished", null, 4),
    task("waits", "done", "waits", null, 12),
    task("reviewed", "done", "needs_action", 7, 10),
    task("running", "running", "unknown", null, 11),
  ], { "stopped-done": mark("decision", "waiting") });
  expect(list.map((t) => t.id)).toEqual(["ask-new", "ask-old", "failed"]);
});

test("labels and dots per outcome", () => {
  expect((["needs_action", "failed", "finished", "waits", "unknown"] as const).map(outcomeLabel)).toEqual(["要対応", "失敗", "完了", "待ち", "未判定"]);
  expect((["needs_action", "failed", "finished", "waits", "unknown"] as const).map(outcomeDotClass)).toEqual(["wait", "err", "ok", "idle", "idle"]);
});

test("judgementNote: the judge's reason with who judged, never the judged result (the outcome is the one result shown)", () => {
  const judged = (outcome: TaskOutcome, result: "finished" | "needs_action"): Task => ({ ...task("t", "done", outcome), judgedResult: result, judgedReason: "A か B を聞いている", judgedBy: "codex:gpt-6-luna" });
  expect(judgementNote(task("t", "done", "unknown"))).toBeNull();
  const same = judgementNote(judged("needs_action", "needs_action"));
  expect(same).toEqual({ text: "A か B を聞いている", title: "自動判定（codex:gpt-6-luna）" });
  // set by hand to a different outcome: the same note, no result word
  expect(judgementNote(judged("finished", "needs_action"))).toEqual(same);
  // judged on the runner's CLI default model (model "", saved when the runner is changed): no dangling colon
  expect(judgementNote({ ...judged("finished", "finished"), judgedBy: "codex:" })?.title).toBe("自動判定（codex:CLI 既定）");
});

test("terminalMark: working / waiting show a mark, done and none do not", () => {
  expect(terminalMark("working")).toEqual({ text: "端末: 作業中", className: "m" });
  expect(terminalMark("waiting")).toEqual({ text: "端末: 返事待ち", className: "m term-wait" });
  expect(terminalMark("done")).toBeNull();
  expect(terminalMark(undefined)).toBeNull();
});

test("activeLabel: running / waiting / background / an idle Task in the run-slot queue (開始前); nothing else", () => {
  const q = (status: TaskStatus, queuedAt: number | null) => ({ ...task("t", status, "unknown"), queuedAt });
  expect(activeLabel(q("running", null))).toBe("実行中");
  expect(activeLabel(q("waiting", null))).toBe("承認待ち");
  expect(activeLabel(q("background", null))).toBe("裏で実行中");
  expect(activeLabel(q("idle", 5))).toBe("開始前");
  for (const status of ["idle", "done", "error", "aborted"] as const) expect(activeLabel(q(status, null)), status).toBeNull();
});

test("queuePosition: oldest queuedAt first from 1; null for a Task not queued", () => {
  const q = (id: string, queuedAt: number | null) => ({ ...task(id, "idle", "unknown"), queuedAt });
  const all = [q("b", 20), q("a", 10), q("c", 30), q("n", null)];
  expect(all.map((x) => queuePosition(x, all))).toEqual([2, 1, 3, null]);
});

test("needsLabel: an open approval is 承認, the others say their outcome", () => {
  expect(needsLabel(task("t", "waiting", "finished"))).toBe("承認");
  expect(needsLabel(task("t", "done", "needs_action"))).toBe("要対応");
  expect(needsLabel(task("t", "error", "failed"))).toBe("失敗");
});

test("endedLabel: the state in the screen's words, no stored value in ja", () => {
  expect(endedLabel(task("t", "done", "finished"))).toBe("完了");
  expect(endedLabel(task("t", "error", "failed"))).toBe("失敗");
  expect(endedLabel(task("t", "aborted", "finished"))).toBe("中断");
  for (const status of ["idle", "running", "waiting", "background", "done", "error", "aborted"] as const) expect(endedLabel(task("t", status, "finished")), status).not.toMatch(/^[a-z]+$/);
});

const split = (outcome: TaskOutcome, m?: TaskStopMark) => {
  const r = attentionGroups([task("t", "done", outcome)], m ? { t: m } : null, NOW);
  return r.needs.length === 1 && r.waiting.length === 0 ? "needs" : r.waiting.length === 1 && r.needs.length === 0 ? "waiting" : r.needs.length + r.waiting.length === 0 ? "none" : "?";
};

test("attentionGroups: split by lane — 要対応 / 失敗 under needs, 待ち folded, 完了 and 未判定 in neither; the stop mark changes none of it", () => {
  const marks = [undefined, mark("decision", "waiting"), mark("depends", "waiting"), mark("decision", "resolved"), mark("transient", "retrying")];
  for (const m of marks) {
    for (const outcome of ["needs_action", "failed"] as const) expect(split(outcome, m), `${outcome} ${m?.reason}/${m?.state}`).toBe("needs");
    expect(split("unknown", m), `unknown ${m?.reason}/${m?.state}`).toBe("none");
    expect(split("waits", m), `waits ${m?.reason}/${m?.state}`).toBe("waiting");
    expect(split("finished", m), `finished ${m?.reason}/${m?.state}`).toBe("none");
  }
  // marks not loaded yet hide nothing
  expect(split("needs_action")).toBe("needs");
  expect(split("waits")).toBe("waiting");
});

test("attentionGroups: the stop mark only gives a 待ち row its reason and conditions (none when there is no mark), and a 要対応 row its key", () => {
  const conditions = [{ key: "pr#12", value: "open", met: false }];
  const r = attentionGroups([task("t", "done", "waits"), task("u", "done", "waits")], { t: mark("depends", "waiting", "k", conditions) }, NOW);
  expect(r.needs).toEqual([]);
  expect(r.waiting.map((w) => [w.task.id, w.reason, w.conditions])).toEqual([["t", "depends", conditions], ["u", null, []]]);
  const n = attentionGroups([task("a", "done", "needs_action")], { a: mark("decision", "waiting", "series") }, NOW).needs;
  expect(n.map((g) => [g.key, g.reason])).toEqual([["series", "decision"]]);
});

test("attentionGroups: Home's heading counts the rows (groups) of the list it falls back to — three Tasks of one key are one row, count 3", () => {
  const ts = [task("a", "done", "needs_action", null, 5), task("b", "done", "failed", null, 7), task("c", "error", "failed", null, 6)];
  const { needs } = attentionGroups(ts, { a: mark("decision", "waiting", "same"), b: mark("decision", "waiting", "same"), c: mark("decision", "waiting", "same") }, NOW);
  expect(needs.length).toBe(1);
  expect(needs[0]!.count).toBe(3);
});

test("attentionGroups: Tasks of the same key are one group with the count, placed at the newest; order as attentionList", () => {
  const ts = [task("a", "done", "needs_action", null, 5), task("f", "error", "failed", null, 9), task("b", "done", "needs_action", null, 7), task("c", "done", "needs_action", null, 6), task("n", "done", "needs_action", null, 8)];
  const marks = { a: mark("decision", "waiting", "same"), b: mark("decision", "waiting", "same"), c: mark("decision", "waiting", "same"), n: mark("input", "waiting", "other") };
  const { needs } = attentionGroups(ts, marks, NOW);
  expect(needs.map((g) => [g.key, g.count, g.tasks.map((x) => x.id)])).toEqual([["other", 1, ["n"]], ["same", 3, ["b", "c", "a"]], ["task:f", 1, ["f"]]]);
});

test("outcomeIsDerived: derived outcome — only the statuses the outcome follows from cannot be set by hand", () => {
  for (const status of ["waiting", "error", "aborted"] as const) expect(outcomeIsDerived(status), status).toBe(true);
  for (const status of ["idle", "running", "background", "done"] as const) expect(outcomeIsDerived(status), status).toBe(false);
});

test("outcomeIsSettable: derived outcome aside, idle and running store none either — only an ended turn takes one by hand", () => {
  for (const status of ["done", "background"] as const) expect(outcomeIsSettable(status), status).toBe(true);
  for (const status of ["idle", "running", "waiting", "error", "aborted"] as const) expect(outcomeIsSettable(status), status).toBe(false);
});

test("the outcome select offers the three a person can pick, and shows a failed or waits Task's own value without offering it", () => {
  const picks = [{ value: "needs_action", disabled: false }, { value: "finished", disabled: false }, { value: "unknown", disabled: false }];
  expect(outcomeOptions("finished")).toEqual(picks);
  expect(outcomeOptions("waits")).toEqual([...picks, { value: "waits", disabled: true }]);
  expect(outcomeOptions("failed")).toEqual([...picks, { value: "failed", disabled: true }]);
});

test("attentionGroups: a Task with a resume time is in neither 要対応 nor 待ち (it is running)", () => {
  const r = attentionGroups([{ ...task("a", "done", "waits"), resumeAt: 9 }, { ...task("b", "idle", "unknown"), resumeAt: 9 }], null, NOW);
  expect(r.needs).toEqual([]);
  expect(r.waiting).toEqual([]);
});

const over = (x: Task, until = NOW - 1): Task => ({ ...x, waits: [{ kind: "depends", key: "pr#5", label: "PR #5 のマージ", since: 0, until }] });
const heldAsk = (id: string, taskId: string, deferred: Ask["deferred"] = "later"): Ask => ({ id, kind: "confirmation", needs: "person", state: "open", deferred, task: { id: taskId, title: taskId }, pbi: null, workspace: null, source: { label: "", url: null, taskId }, unblocks: [], waiting: [], questions: [], choices: [], answers: ["confirm", "hold"], conditions: [], blockers: [], grants: [] } as unknown as Ask);

test("attentionGroups: a waits Task past its limit is in 要対応, one within it stays under 待機中", () => {
  const r = attentionGroups([over(task("over", "done", "waits")), over(task("within", "done", "waits"), NOW + 1), task("plain", "done", "waits")], null, NOW);
  expect(r.needs.flatMap((g) => g.tasks.map((x) => x.id))).toEqual(["over"]);
  expect(r.waiting.map((w) => w.task.id).sort()).toEqual(["plain", "within"]);
  // the same Task before its limit is folded, and moves up with the time alone
  expect(attentionGroups([over(task("t", "done", "waits"), NOW + 5)], null, NOW).waiting).toHaveLength(1);
  expect(attentionGroups([over(task("t", "done", "waits"), NOW + 5)], null, NOW + 5).needs).toHaveLength(1);
});

test("waitingCount: the waiting Tasks and the rows of questions that cannot be answered now, a Task's questions counted once, one past its limit not at all", () => {
  const tasks = [task("plain", "done", "waits"), over(task("over", "done", "waits")), task("ok", "done", "finished")];
  expect(waitingCount(tasks, null, [], NOW, shown)).toBe(1);
  // two deferred questions of one Task are one row; another Task's is another
  expect(waitingCount(tasks, null, [heldAsk("a", "x"), heldAsk("b", "x"), heldAsk("c", "y")], NOW, shown)).toBe(3);
});

test("waitingCount: a PBI's wait on a PR is a row of its own, a listed Task's own depends stop is not counted again (waiting or past its limit)", () => {
  const tasks = [task("t1", "done", "waits"), over(task("t2", "done", "waits"))];
  const pbiWait = { ...heldAsk("w", ""), deferred: undefined, kind: "wait", needs: "auto", task: null, source: { label: "", url: null, taskId: null }, pbi: { number: 304, title: "p", url: "" }, reason: "PR #779 の完了待ち" } as unknown as Ask;
  const depends = { ...heldAsk("s", "t1"), deferred: undefined, kind: "stop", needs: "auto", reason: "depends: PR #5" } as unknown as Ask;
  const overStop = { ...depends, id: "s2", task: { id: "t2", title: "t2" }, source: { label: "", url: null, taskId: "t2" } } as Ask;
  expect(waitingCount(tasks, null, [pbiWait, depends, overStop], NOW, shown)).toBe(2);
});

test("heldKey: the Tasks whose wait is past its limit at that time, so a screen reads its questions again as time passes", () => {
  const tasks = [over(task("a", "done", "waits"), NOW + 5), over(task("b", "done", "waits"), NOW - 1), task("c", "done", "waits")];
  expect(heldKey(tasks, null, NOW)).toBe("b");
  expect(heldKey(tasks, null, NOW + 5)).toBe("a b");
});

test("waitingCount: an open depends question of a Task that is ended or running is a row of 待機中 (its Task is not listed with its wait)", () => {
  const depends = (id: string, taskId: string) => ({ ...heldAsk(id, taskId), deferred: undefined, kind: "stop", needs: "auto", reason: "depends: PR #5" }) as unknown as Ask;
  const tasks = [task("aborted", "aborted", "waits"), task("reviewed", "done", "waits", 5), task("waiting", "done", "waits")];
  expect([...listedTaskIds(tasks, null, NOW)]).toEqual(["waiting"]);
  // the waiting Task's row, and the two ended Tasks' questions
  expect(waitingCount(tasks, null, [depends("a", "aborted"), depends("r", "reviewed"), depends("w", "waiting")], NOW, shown)).toBe(3);
});

test("waitingCount / waitingRows: the queue's stall notice and a question a batch's card answers are not 待機中", () => {
  const tasks = [task("a", "done", "waits"), task("b", "done", "waits"), task("c", "done", "waits")];
  const stall = { ...heldAsk("notice:queue-stall@1", ""), kind: "notice", task: null } as Ask;
  const batched = heldAsk("stop:sso", "x");
  const batch = { id: "batch:sso", kind: "sso", loggingIn: null, asks: [{ askId: batched.id }] } as unknown as AskBatch;
  const asks = [stall, batched];
  const hide = { stall, batches: [batch] };
  // each of the two is a row of its own when nothing answers it elsewhere
  expect(waitingCount(tasks, null, asks, NOW, shown)).toBe(5);
  expect(waitingCount(tasks, null, asks, NOW, hide)).toBe(3);
  expect(waitingRows(tasks, null, asks, NOW, hide).asks).toEqual([]);
  // the rail's 待機中 filter draws its question rows from the same
  expect(waitingAskRowsOf(tasks.map(taskSummary), asks, { q: "", filter: { state: ["waits"] }, marks: null, now: NOW, hide })).toEqual([]);
});

test("runningTasks: the Tasks at work and one whose terminal waits for the person, not one whose terminal only works", () => {
  const tasks = [task("r1", "running", "unknown"), task("r2", "background", "unknown"), task("asks", "done", "finished"), task("types", "done", "finished")];
  expect(runningTasks(tasks, { asks: "waiting", types: "working" }).map((x) => x.id)).toEqual(["r1", "r2", "asks"]);
});

// who moves what a stop's PR / Issue condition waits on: the mark's owner and what the screen holds
const ownerCond = (over: Record<string, unknown> = {}) => ({ key: "pr#7", value: "open", met: false, owner: { pbi: { number: 40, title: "実装" }, taskId: "stage" }, ...over }) as never;
const stageTask = (status: TaskStatus) => [task("stage", status, "unknown")] as never;
const personAsk = (over: Partial<Ask>): Ask => ({ id: "decision:1", kind: "decision", needs: "person", state: "open", deferred: null, task: null, pbi: null, issue: null, source: { label: "", url: null, taskId: null }, ...over }) as Ask;

test("waitOwnerLine: the owner's stage Task is running", () => {
  expect(waitOwnerLine(ownerCond(), stageTask("running"), [], null)).toEqual({ kind: "running", text: "持ち主: #40 の工程 Task が動いている", askId: null });
});

test("waitOwnerLine: the owner's stage Task is stopped", () => {
  expect(waitOwnerLine(ownerCond(), stageTask("done"), [], null)).toEqual({ kind: "stopped", text: "持ち主: #40 の工程 Task は止まっている", askId: null });
});

test("waitOwnerLine: the owner has a question the person can answer (by its Task or its PBI): it links to that row; one put off does not", () => {
  const byTask = personAsk({ id: "stop:stage", task: { id: "stage", title: null } });
  const byPbi = personAsk({ id: "decision:40", pbi: { number: 40, title: "実装", url: "" }, workspace: { id: "ws", name: "ws" } });
  expect(waitOwnerLine(ownerCond(), stageTask("running"), [byTask], null)).toMatchObject({ kind: "ask", askId: "stop:stage" });
  expect(waitOwnerLine(ownerCond(), [], [byPbi], "ws")).toMatchObject({ kind: "ask", askId: "decision:40" });
  expect(waitOwnerLine(ownerCond(), stageTask("done"), [{ ...byPbi, deferred: "later" }], "ws")).toMatchObject({ kind: "stopped" });
});

test("waitOwnerLine: no owner on the mark, or its Task not in the list, is 分からない; a condition with no owner to name has no line", () => {
  expect(waitOwnerLine(ownerCond({ owner: undefined }), stageTask("running"), [], null)).toEqual({ kind: "unknown", text: "持ち主: 分からない", askId: null });
  expect(waitOwnerLine(ownerCond(), [], [], null)).toMatchObject({ kind: "unknown" });
  expect(waitOwnerLine(ownerCond({ key: "job#3" }), [], [], null)).toBeNull();
});

test("waitOwnerLine: another Workspace's question on a PBI of the same number is not the owner's", () => {
  const other = personAsk({ id: "decision:other", pbi: { number: 40, title: "y", url: "" }, workspace: { id: "ws_other", name: "other" } });
  const stage = [{ ...task("stage", "running", "unknown"), workspaceId: "ws_mine" }] as never;
  expect(waitOwnerLine(ownerCond(), stage, [other], "ws_mine")).toMatchObject({ kind: "running" });
  expect(waitOwnerLine(ownerCond(), stage, [{ ...other, workspace: { id: "ws_mine", name: "mine" } }], "ws_mine")).toMatchObject({ kind: "ask" });
});

test("waitOwnerLine: a stage Task queued for a run slot or a planned resume is running (実行中), not stopped", () => {
  expect(waitOwnerLine(ownerCond(), [{ ...task("stage", "idle", "unknown"), queuedAt: 5 }] as never, [], null)).toMatchObject({ kind: "running" });
  expect(waitOwnerLine(ownerCond(), [{ ...task("stage", "done", "unknown"), resumeAt: 5 }] as never, [], null)).toMatchObject({ kind: "running" });
});

test("waitText: one part each unmet condition joined by ' / ', the stop's reason when all are met, the outcome when there is no stop", () => {
  const t = task("t", "done", "waits");
  const unmet = [{ key: "pr#12", value: "open", met: false }, { key: "after", value: "2026-12-10", met: false }];
  const two = waitText(t, mark("depends", "waiting", "k", unmet), NOW).split(" / ");
  expect(two.length).toBe(2);
  expect(two[0]).toContain("PR #12");
  expect(waitText(t, mark("depends", "waiting", "k", [{ key: "pr#12", value: "open", met: true }]), NOW)).toBe(waitText(t, mark("depends", "waiting", "k"), NOW));
  expect(waitText(t, undefined, NOW)).toBe(outcomeLabel("waits"));
});
