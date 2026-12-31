// test-reads: apps/web/src/components/Rail.tsx apps/web/src/components/WaitInfo.tsx
import { expect, test } from "bun:test";
import { TaskSummary, taskSummary, type Task, type TaskStatus, type Workspace } from "@switchboard/protocol";
import { common } from "./i18n/common.ts";
import { RAIL_FACETS, type RailFilter } from "./railFilter.ts";
import { boundsOf, waitsOf } from "../../../packages/core/src/waits.ts";
import { waitingCount, waitingRows } from "./attention.ts";
import type { Ask } from "@switchboard/protocol";
import { readFileSync } from "node:fs";
import { waitingAskRowsOf, filterTasks, liveCountByWorkspace, openTask, railRows, RAIL_RECENT_SHOWN, taskDot, upsertSummary, waitLine, waitPartLine, waitParts, workspaceTag } from "./taskList.ts";

const task = (id: string, title: string, cwd: string, status: TaskStatus = "done", archivedAt: number | null = null): Task => ({ id, workspaceId: null, title, runner: "claude", cwd, scope: [cwd], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 0, createdAt: 0, updatedAt: 0, queuedAt: null });
const ids = (ts: Task[]) => ts.map((t) => t.id);
const all = { q: "", filter: {} as RailFilter, marks: null, now: 1_000_000, hide: { stall: null, batches: [] } };

const list = [
  task("a", "Fix the Rail", "/work/app"),
  task("b", "Write docs", "/work/Site"),
  task("c", "run", "/work/app", "running"),
  task("d", "wait", "/work/app", "waiting"),
  task("e", "boom", "/work/app", "error"),
  task("f", "stopped", "/work/app", "aborted"),
  task("g", "Fix old", "/work/app", "done", 5),
  task("h", "bg", "/work/app", "background"),
];

test("filterTasks: q matches the title, case-insensitive and trimmed", () => {
  expect(ids(filterTasks(list, { ...all, q: "  fix " }))).toEqual(["a"]);
});

test("filterTasks: q matches the cwd too", () => {
  expect(ids(filterTasks(list, { ...all, q: "site" }))).toEqual(["b"]);
});

test("filterTasks: an empty q keeps every row not archived", () => {
  expect(ids(filterTasks(list, all))).toEqual(["a", "b", "c", "d", "e", "f", "h"]);
});

test("filterTasks: the state filter — one lane each: running / waiting(approval) split between active and needs, done / unjudged / aborted ended", () => {
  expect(ids(filterTasks(list, { ...all, filter: { state: ["active"] } }))).toEqual(["c", "h"]);
  expect(ids(filterTasks(list, { ...all, filter: { state: ["needs"] } }))).toEqual(["d"]);
  expect(ids(filterTasks(list, { ...all, filter: { state: ["waits"] } }))).toEqual([]);
  expect(ids(filterTasks(list, { ...all, filter: { state: ["ended"] } }))).toEqual(["a", "b", "e", "f"]);
});

test("RAIL_FACETS: no two choices share a word, and none holds another (ja and en)", () => {
  const labels = RAIL_FACETS.flatMap((f) => f.options.map((o) => o.label));
  // the words the panel draws: two choices wired to one word would show here
  expect(new Set(labels).size).toBe(labels.length);
  for (const lang of ["ja", "en"] as const) {
    const words = [common.laneNeeds, common.laneActive, common.laneWaits, common.laneEnded].map((w) => w[lang]);
    expect(new Set(words).size).toBe(words.length);
    for (const a of words) for (const b of words) if (a !== b) expect(a.includes(b), `${a} holds ${b}`).toBe(false);
  }
});

test("filterTasks: the four lane filters add up to all — every Task not archived is in exactly one", () => {
  const stati: TaskStatus[] = ["idle", "running", "waiting", "background", "done", "error", "aborted"];
  const outcomes: Task["outcome"][] = ["finished", "needs_action", "waits", "failed", "unknown"];
  const rows: Task[] = [];
  for (const s of stati) for (const o of outcomes) for (const r of [null, 5]) for (const q of [null, 7]) rows.push({ ...withState(`${s}-${o}-${r}-${q}`, null, s, o, r), queuedAt: q, resumeAt: null });
  const total = filterTasks(rows, all).length;
  expect(total).toBe(rows.length);
  const lanes = (["needs", "active", "waits", "ended"] as const).map((status) => filterTasks(rows, { ...all, filter: { state: [status] } }).length);
  expect(lanes.reduce((a, b) => a + b, 0)).toBe(total);
  expect(lanes.every((n) => n > 0)).toBe(true);
});

test("filterTasks: archived lists only the archived ones, and the search applies to them", () => {
  expect(ids(filterTasks(list, { ...all, filter: { archive: ["archived"] } }))).toEqual(["g"]);
  expect(ids(filterTasks(list, { ...all, filter: { archive: ["archived"] }, q: "FIX" }))).toEqual(["g"]);
  expect(ids(filterTasks(list, { ...all, filter: { archive: ["archived"], state: ["needs"] } }))).toEqual([]);
});


test("upsertSummary keeps a task.updated in the list shape", () => {
  const listed = list.map(taskSummary);
  const keys = Object.keys(TaskSummary.shape).sort();
  const updated = { ...task("b", "Renamed", "/work/Site", "running"), model: "m", scope: ["/x"], budgetUsd: 3 };
  const replaced = upsertSummary(listed, updated);
  expect(replaced.map((t) => t.id)).toEqual(ids(list));
  expect(replaced[1]!.title).toBe("Renamed");
  expect(replaced[1]!.status).toBe("running");
  const added = upsertSummary(listed, task("z", "New", "/work/new"));
  expect(added.map((t) => t.id)).toEqual(["z", ...ids(list)]);
  // the conductor's Task is in no list
  expect(upsertSummary(listed, { ...task("y", "指揮", "/x"), origin: "conductor" })).toBe(listed);
  for (const t of [...replaced, ...added]) expect(Object.keys(t).sort()).toEqual(keys);
  expect(keys.length).toBe(25); // 23, `waits` (what the Task waits on is shown on its row in the list) and `auto` (it started by itself: a schedule, a self-started stage, a release review)
});

test("openTask keeps the Task last shown while its detail is forgotten", () => {
  const a = task("a", "Shown", "/work/a");
  expect(openTask(a, "a", { ...a, title: "Read" })?.title).toBe("Read");
  // the detail forgotten after a failed catch-up: the one last shown stays
  expect(openTask(a, "a", undefined)).toBe(a);
  // another Task opened: the last one is not shown for it
  expect(openTask(a, "b", undefined)).toBeUndefined();
});

const withState = (id: string, workspaceId: string | null, status: TaskStatus, outcome: Task["outcome"], reviewedAt: number | null = null): Task => ({ ...task(id, id, "/work/app", status), workspaceId, outcome, reviewedAt });

test("filters by lane: an unjudged Task has ended, not needs", () => {
  const ts = [
    withState("n", null, "done", "needs_action"),
    withState("f", null, "done", "failed"),
    withState("u", null, "done", "unknown"),
    withState("w", null, "done", "waits"),
    withState("ok", null, "done", "finished"),
    withState("seen", null, "done", "needs_action", 9),
    withState("ap", null, "waiting", "finished"),
  ];
  expect(ids(filterTasks(ts, { ...all, filter: { state: ["needs"] } }))).toEqual(["n", "f", "ap"]);
  expect(ids(filterTasks(ts, { ...all, filter: { state: ["ended"] } }))).toEqual(["u", "ok", "seen"]);
  expect(ids(filterTasks(ts, { ...all, filter: { state: ["waits"] } }))).toEqual(["w"]);
});

test("dot of a waiting Task", () => {
  expect(taskDot(taskSummary(withState("w", null, "done", "waits")), undefined, 1_000_000)).toBe("hold");
  expect(taskDot(taskSummary(withState("d", null, "done", "finished")), undefined, 1_000_000)).toBe("idle");
  expect(taskDot(taskSummary(withState("e", null, "error", "failed")), undefined, 1_000_000)).toBe("err");
});

test("waitParts: each condition in the screen's words with since and the time left, the stored key never shown", () => {
  const NOW = 10_000_000;
  const cond = (key: string, value = "open") => ({ key, value, met: false });
  const mark = (conditions: ReturnType<typeof cond>[], usual?: Array<{ key: string; medianMs: number; slowAt: number; n: number }>) => ({ key: "k", reason: "depends", state: "waiting", conditions, count: 1, answered: false, replies: [], usual }) as never;
  const waits = [
    { kind: "depends", key: "pr#7", label: "", since: NOW - 3 * 86_400_000, until: NOW + 2 * 86_400_000 },
    { kind: "depends", key: "issue#9", label: "", since: NOW - 90 * 60_000, until: NOW + 30 * 60_000 },
  ] as never;
  const parts = waitParts({ waits }, mark([cond("pr#7"), cond("issue#9"), cond("job#3", "queued"), cond("after", "2026-12-06T03:00:00+09:00"), cond(`promoted#abcdef1`), cond("runner#claude")], [{ key: "pr#7", medianMs: 3_600_000, slowAt: 0, n: 30 }]), NOW);
  expect(parts.map((p) => p.what)).toEqual(["PR #7 のマージ", "Issue #9 が閉じる", "頼んだ仕事 job#3", "12/6 03:00 まで", "昇格", "依存の待ち"]);
  expect(waitLine(parts[0]!, NOW)).toBe("PR #7 のマージ · 3 日 待っている · 上限まで 2 日");
  expect(waitLine(parts[1]!, NOW)).toBe("Issue #9 が閉じる · 1 時間 待っている · 上限まで 30 分");
  expect(parts[0]!.usual).toBe(3_600_000);
  expect(parts[1]!.usual).toBeNull();
  expect(parts[2]).toMatchObject({ since: null, left: null });
  for (const p of parts) expect(waitLine(p, NOW)).not.toMatch(/#\w*:|open|queued/);
  expect(waitParts({ waits: null }, undefined, NOW)).toEqual([]);
  expect(waitParts({ waits: null }, { ...mark([]), reason: "permission" }, NOW).map((p) => p.what)).toEqual(["承認待ち"]);
});

test("workspace tag", () => {
  const ws = (id: string, name: string, kind: Workspace["kind"] = "repo"): Workspace => ({ id, name, path: `/w/${id}`, kind, createdAt: 0 });
  const two = [ws("a", "alpha"), ws("m", "self", "meta")];
  expect(workspaceTag(two, "a")).toEqual({ id: "a", name: "alpha" });
  expect(workspaceTag(two, "m")).toEqual({ id: "m", name: "self" });
  expect(workspaceTag([ws("a", "alpha")], "a")).toBeNull();
  expect(workspaceTag(two, "gone")).toBeNull();
  expect(workspaceTag(two, null)).toBeNull();
});

test("filterTasks and taskDot: a waits Task past its limit is under 要対応 and not 待機中, as attentionGroups says; the lanes still add up", () => {
  const now = 1_000_000;
  const w = (id: string, until: number) => ({ ...taskSummary(withState(id, null, "done", "waits")), waits: [{ kind: "depends" as const, key: "pr#5", label: "PR #5", since: 0, until }] });
  const ts = [w("over", now - 1), w("within", now + 1)];
  const f = { ...all, now };
  expect(ids(filterTasks(ts as never, { ...f, filter: { state: ["needs"] } }))).toEqual(["over"]);
  expect(ids(filterTasks(ts as never, { ...f, filter: { state: ["waits"] } }))).toEqual(["within"]);
  expect(taskDot(ts[0]!, undefined, now)).toBe("idle");
  expect(taskDot(ts[1]!, undefined, now)).toBe("hold");
});

test("waitParts: a job the mark knows the kind of reads `見直し job#8618`", () => {
  const NOW = 10_000_000;
  const mark = { key: "k", reason: "depends", state: "waiting", conditions: [{ key: "job#8618", value: "running", met: false }, { key: "job#3", value: "queued", met: false }], count: 1, answered: false, replies: [], jobs: [{ key: "job#8618", word: "見直し", state: "running", since: NOW, oddAt: NOW }] } as never;
  expect(waitParts({ waits: null }, mark, NOW).map((p) => p.what)).toEqual(["見直し job#8618", "頼んだ仕事 job#3"]);
});

test("waitPartLine: the owner goes on the wait it moves and `ふつう` on the wait that has one, each wait its own line", () => {
  const NOW = 10_000_000;
  const mark = { key: "k", reason: "depends", state: "waiting", conditions: [{ key: "issue#9", value: "open", met: false }, { key: "job#8618", value: "running", met: false }], count: 1, answered: false, replies: [], usual: [{ key: "job#8618", medianMs: 60_000, slowAt: 0, n: 30 }], jobs: [{ key: "job#8618", word: "見直し", state: "running", since: NOW, oddAt: NOW }] } as never;
  const waits = [{ kind: "depends", key: "issue#9", label: "", since: NOW - 5 * 60_000, until: NOW + 60 * 60_000 }, { kind: "job", key: "job#8618", label: "", since: NOW - 2 * 60_000, until: NOW + 30 * 60_000 }] as never;
  const [issue, job] = waitParts({ waits }, mark, NOW);
  expect(waitPartLine(issue!, NOW, "実装中の Task")).toBe("Issue #9 が閉じる · 5 分 待っている · 上限まで 1 時間 · 実装中の Task");
  expect(waitPartLine(job!, NOW, null)).toBe("見直し job#8618 · 2 分 待っている · 上限まで 30 分 · ふつう 1 分");
});

test("the rail's title and Home's 待機中 lines are made by waitPartLine alone", () => {
  for (const f of ["Rail.tsx", "WaitInfo.tsx"]) {
    const src = readFileSync(new URL(`./components/${f}`, import.meta.url), "utf8");
    expect(src).toContain("waitPartLine(");
    expect(src).not.toContain("home.waitUsual");
  }
});

// the waits core writes for a stop (waitsOf) read by the screen's waitParts: the keys of a date and a promotion are not the condition's
test("waitParts with core's waits: a date and a promotion have since and the time left; a decision stop on an Issue names it; a met condition is not listed", () => {
  const NOW = Date.parse("2026-12-05T00:00:00+09:00");
  const t0 = { id: "t", status: "done", outcome: "waits", reviewedAt: null, resumeAt: null, queuedAt: null, statusAt: NOW, updatedAt: NOW, executionMode: "local" } as never;
  const bounds = boundsOf({ silentAfterMs: 600_000, waitLimitMs: 21_600_000, dependsLimitMs: 259_200_000 });
  const partsOf = (reason: string, conditions: Array<{ key: string; value: string; met: boolean }>) => {
    const stop = { id: "t/s", work: { workspaceId: null, issue: null, taskId: "t" }, op: "op", target: "x", reason, state: "waiting", conditions, actions: [], at: NOW - 3_600_000 } as never;
    const waits = waitsOf({ task: t0, stops: [stop], files: [], lastEventAt: null, superseded: false, queue: null, now: NOW, bounds });
    return waitParts({ waits }, { key: "k", reason, state: "waiting", conditions, count: 1, answered: false, replies: [] } as never, NOW);
  };
  const date = partsOf("depends", [{ key: "after", value: "2026-12-06T03:00:00+09:00", met: false }]);
  expect(date[0]!.since).not.toBeNull();
  expect(date[0]!.left).not.toBeNull();
  expect(partsOf("depends", [{ key: "promoted#abcdef1", value: "open", met: false }])[0]!.since).not.toBeNull();
  expect(partsOf("decision", [{ key: "issue#9", value: "open", met: false }]).map((p) => p.what)).toEqual(["Issue #9 が閉じる"]);
  expect(partsOf("depends", [{ key: "pr#1", value: "merged", met: true }, { key: "pr#2", value: "open", met: false }]).map((p) => p.what)).toEqual(["PR #2 のマージ"]);
});

test("waitingAskRowsOf: the rail's 待機中 rows (Tasks and question rows) are as many as waitingCount, the question rows only under that filter", () => {
  const waiting = { ...taskSummary(task("w", "waits", "/work/app")), status: "done" as const };
  const tasks = [taskSummary(task("a", "plain", "/work/app")), { ...waiting, waits: [{ kind: "depends" as const, key: "pr#5", label: "PR #5", since: 0, until: null }] }] as TaskSummary[];
  const later = { id: "q", kind: "confirmation", needs: "person", state: "open", deferred: "later", task: { id: "x", title: "x" }, pbi: null, workspace: null, source: { label: "", url: null, taskId: "x" }, unblocks: [], waiting: [], questions: [], choices: [], answers: ["confirm", "hold"], conditions: [], blockers: [], grants: [] } as unknown as Ask;
  const f = { ...all, filter: { state: ["waits"] } };
  const rows = filterTasks(tasks, f).length + waitingAskRowsOf(tasks, [later], f).length;
  expect(rows).toBe(waitingCount(tasks, null, [later], f.now, f.hide));
  expect(waitingAskRowsOf(tasks, [later], f)).toHaveLength(1);
  expect(waitingAskRowsOf(tasks, [later], { ...f, filter: {} })).toEqual([]);
  expect(waitingAskRowsOf(tasks, [later], { ...f, filter: { state: ["waits"], archive: ["archived"] } })).toEqual([]);
});

test("waitingAskRowsOf started: 始め方 narrows the question rows by their Task as it narrows the Task rows", () => {
  const me = taskSummary(task("me", "me", "/work/app"));
  const sch = taskSummary({ ...task("sch", "sch", "/work/app"), scheduleId: "sch_1" });
  const later = (taskId: string) => ({ id: `q-${taskId}`, kind: "confirmation", needs: "person", state: "open", deferred: "later", task: { id: taskId, title: taskId }, pbi: null, workspace: null, source: { label: "", url: null, taskId }, unblocks: [], waiting: [], questions: [], choices: [], answers: ["confirm", "hold"], conditions: [], blockers: [], grants: [] }) as unknown as Ask;
  const asks = [later("me"), later("sch"), later("gone")];
  const rowsFor = (started: string[]) => waitingAskRowsOf([me, sch], asks, { ...all, filter: { state: ["waits"], started } }).map((r) => r.asks[0]!.id);
  expect(rowsFor(["me"])).toEqual(["q-me"]);
  expect(rowsFor(["auto"])).toEqual(["q-sch"]);
  // an archived hand-started Task the page holds keeps its row (the archive's default does not apply to these rows)
  const old = taskSummary(task("old", "old", "/work/app", "done", 1));
  expect(waitingAskRowsOf([me, sch, old], [later("old")], { ...all, filter: { state: ["waits"], started: ["me"] } })).toHaveLength(1);
  // no 始め方 picked: every row, the one whose Task is not on the page too
  expect(rowsFor([]).sort()).toEqual(["q-gone", "q-me", "q-sch"]);
});

test("waitingAskRowsOf: an archived Task the rail holds (after its アーカイブ box was ticked) does not hide its question row, as on Home", () => {
  const archived = { ...taskSummary({ ...task("old", "old", "/work/app", "done", 1), outcome: "waits" }) } as TaskSummary;
  const stop = { id: "stop:old", kind: "stop", needs: "auto", state: "open", reason: "depends: pr#5", task: { id: "old", title: "old" }, pbi: null, workspace: null, source: { label: "", url: null, taskId: "old" }, unblocks: [], waiting: [], questions: [], choices: [], answers: [], conditions: [{ key: "pr#5", value: "open", met: false }], blockers: [], grants: [] } as unknown as Ask;
  const f = { ...all, filter: { state: ["waits"] } };
  const home = waitingRows([], null, [stop], f.now, f.hide).asks.map((r) => r.key);
  expect(home).toHaveLength(1);
  expect(waitingAskRowsOf([archived], [stop], f).map((r) => r.key)).toEqual(home);
});

test("liveCountByWorkspace counts the Tasks that are not archived, per Workspace (null for none), and leaves the archived ones out", () => {
  const inWs = (id: string, workspaceId: string | null, archivedAt: number | null = null) => taskSummary({ ...task(id, id, "/w", "done", archivedAt), workspaceId });
  const counts = liveCountByWorkspace([inWs("1", "a"), inWs("2", "a"), inWs("3", "a", 5), inWs("4", "b"), inWs("5", null), inWs("6", "c", 5)]);
  expect(counts.get("a")).toBe(2);
  expect(counts.get("b")).toBe(1);
  expect(counts.get(null)).toBe(1);
  expect(counts.has("c")).toBe(false);
});

test("railRows: by default the newest 10 with no paging; a search, another state or the archive gives every match", () => {
  const rows = Array.from({ length: 60 }, (_, i) => taskSummary({ ...task(`t${i}`, `title ${i}`, "/w"), updatedAt: i }));
  const dflt = railRows(rows, { q: "", filter: {}, all: false });
  expect(RAIL_RECENT_SHOWN).toBe(10);
  expect(dflt.paged).toBe(false);
  expect(dflt.rows.map((r) => r.id)).toEqual(Array.from({ length: 10 }, (_, i) => `t${59 - i}`));
  expect(railRows(rows, { q: "  ", filter: {}, all: false }).paged).toBe(false);
  const searched = railRows(rows.slice(0, 20), { q: "title", filter: {}, all: false });
  expect(searched).toEqual({ rows: rows.slice(0, 20), paged: true });
  expect(railRows(rows, { q: "", filter: {}, all: true })).toEqual({ rows, paged: true });
  expect(railRows(rows, { q: "", filter: { archive: ["archived"] }, all: false })).toEqual({ rows, paged: true });
});
