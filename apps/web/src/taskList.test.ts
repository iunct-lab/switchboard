import { expect, test } from "bun:test";
import { TaskSummary, taskSummary, type Task, type TaskStatus, type Workspace } from "@switchboard/protocol";
import { common } from "./i18n/common.ts";
import { filterTasks, openTask, STATUS_FILTERS, taskDot, upsertSummary, waitTitle, workspaceTag } from "./taskList.ts";

const task = (id: string, title: string, cwd: string, status: TaskStatus = "done", archivedAt: number | null = null): Task => ({ id, workspaceId: null, title, runner: "claude", cwd, scope: [cwd], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 0, createdAt: 0, updatedAt: 0, queuedAt: null });
const ids = (ts: Task[]) => ts.map((t) => t.id);
const all = { q: "", status: "all" as const, archived: false, workspaceId: null };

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
  expect(ids(filterTasks(list, { ...all, status: "active" }))).toEqual(["c", "h"]);
  expect(ids(filterTasks(list, { ...all, status: "needs" }))).toEqual(["d"]);
  expect(ids(filterTasks(list, { ...all, status: "waits" }))).toEqual([]);
  expect(ids(filterTasks(list, { ...all, status: "ended" }))).toEqual(["a", "b", "e", "f"]);
});

test("STATUS_FILTERS: no two choices share a word, and none holds another (ja and en)", () => {
  expect(STATUS_FILTERS.map((f) => f.value)).toEqual(["all", "needs", "active", "waits", "ended"]);
  // the words the select draws: two choices wired to one word would show here
  expect(new Set(STATUS_FILTERS.map((f) => f.label)).size).toBe(STATUS_FILTERS.length);
  for (const lang of ["ja", "en"] as const) {
    const words = [common.filterAll, common.laneNeeds, common.laneActive, common.laneWaits, common.laneEnded].map((w) => w[lang]);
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
  const lanes = (["needs", "active", "waits", "ended"] as const).map((status) => filterTasks(rows, { ...all, status }).length);
  expect(lanes.reduce((a, b) => a + b, 0)).toBe(total);
  expect(lanes.every((n) => n > 0)).toBe(true);
});

test("filterTasks: archived lists only the archived ones, and the search applies to them", () => {
  expect(ids(filterTasks(list, { ...all, archived: true }))).toEqual(["g"]);
  expect(ids(filterTasks(list, { ...all, archived: true, q: "FIX" }))).toEqual(["g"]);
  expect(ids(filterTasks(list, { ...all, archived: true, status: "needs" }))).toEqual([]);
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
  for (const t of [...replaced, ...added]) expect(Object.keys(t).sort()).toEqual(keys);
  expect(keys.length).toBe(24); // 23 and `waits`: what the Task waits on is shown on its row in the list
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

test("filters by workspace", () => {
  const ws = [withState("p", "w1", "done", "finished"), withState("q", "w2", "done", "finished"), withState("r", "w1", "done", "finished")];
  expect(ids(filterTasks(ws, { ...all, workspaceId: "w1" }))).toEqual(["p", "r"]);
  expect(ids(filterTasks(ws, { ...all, workspaceId: "w2", status: "ended" }))).toEqual(["q"]);
  expect(ids(filterTasks(ws, all))).toEqual(["p", "q", "r"]);
});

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
  expect(ids(filterTasks(ts, { ...all, status: "needs" }))).toEqual(["n", "f", "ap"]);
  expect(ids(filterTasks(ts, { ...all, status: "ended" }))).toEqual(["u", "ok", "seen"]);
  expect(ids(filterTasks(ts, { ...all, status: "waits" }))).toEqual(["w"]);
});

test("dot of a waiting Task", () => {
  expect(taskDot(taskSummary(withState("w", null, "done", "waits")))).toBe("hold");
  expect(taskDot(taskSummary(withState("d", null, "done", "finished")))).toBe("idle");
  expect(taskDot(taskSummary(withState("e", null, "error", "failed")))).toBe("err");
  expect(waitTitle(undefined)).toBeNull();
  const mark = { key: "k", reason: "depends", state: "open", conditions: [{ key: "pr#7", value: "open" }] } as never;
  expect(waitTitle(mark)).toBe("pr#7:open");
});

test("workspace tag", () => {
  const ws = (id: string, name: string, kind: Workspace["kind"] = "repo"): Workspace => ({ id, name, path: `/w/${id}`, kind, createdAt: 0 });
  const two = [ws("a", "alpha"), ws("m", "self", "meta")];
  expect(workspaceTag(two, "a")).toBe("alpha");
  expect(workspaceTag(two, "m")).toBe("self");
  expect(workspaceTag([ws("a", "alpha")], "a")).toBeNull();
  expect(workspaceTag(two, "gone")).toBeNull();
  expect(workspaceTag(two, null)).toBeNull();
});
