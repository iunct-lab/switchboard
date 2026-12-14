import { expect, test } from "bun:test";
import { taskSummary, type Task, type TaskSummary } from "@switchboard/protocol";
import { filterTasks } from "./taskList.ts";
import { applyRailFilter, clearRailFilter, loadRailFilter, RAIL_FACETS, RAIL_FILTER_KEY, railFilterChips, type RailCtx, type RailFacet, removeRailChip, saveRailFilter, toggleRailValue } from "./railFilter.ts";

const task = (id: string, over: Partial<Task> = {}): TaskSummary =>
  taskSummary({ id, workspaceId: null, title: `title-${id}`, runner: "claude", cwd: "/w", scope: ["/w"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "finished", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 0, createdAt: 0, updatedAt: 0, queuedAt: null, ...over } as Task);

const ids = (ts: TaskSummary[]) => ts.map((x) => x.id);
const ctx: RailCtx = { marks: null, now: 1_000_000 };
const tasks = [
  task("run", { status: "running" }),
  task("need", { status: "waiting" }),
  task("wait", { outcome: "waits" }),
  task("end"),
  task("old", { archivedAt: 5 }),
];

test("the state facet: each Task is in its lane, and the lanes picked are one of them (OR)", () => {
  expect(ids(applyRailFilter(tasks, { state: ["active"] }, "", ctx))).toEqual(["run"]);
  expect(ids(applyRailFilter(tasks, { state: ["needs"] }, "", ctx))).toEqual(["need"]);
  expect(ids(applyRailFilter(tasks, { state: ["active", "waits"] }, "", ctx))).toEqual(["run", "wait"]);
});

test("the archive facet: with no pick the archived Tasks are left out; picked, only they are listed, and a state pick narrows them (AND)", () => {
  expect(ids(applyRailFilter(tasks, {}, "", ctx))).toEqual(["run", "need", "wait", "end"]);
  expect(ids(applyRailFilter(tasks, { archive: ["archived"] }, "", ctx))).toEqual(["old"]);
  expect(ids(applyRailFilter(tasks, { archive: ["archived"], state: ["active"] }, "", ctx))).toEqual([]);
});

test("the search holds the title or the cwd, case-insensitive, together with the facets", () => {
  expect(ids(applyRailFilter(tasks, {}, "  TITLE-RUN ", ctx))).toEqual(["run"]);
  expect(ids(applyRailFilter(tasks, { state: ["ended"] }, "/W", ctx))).toEqual(["end"]);
});

test("a facet added as one row of the table shows in applyRailFilter and railFilterChips, and the default table does not know it", () => {
  const trial: RailFacet = { key: "trial", label: "試し", options: [{ value: "x", label: "X のみ" }], match: (x) => x.id === "end" };
  const facets = [...RAIL_FACETS, trial];
  expect(ids(applyRailFilter(tasks, { trial: ["x"] }, "", ctx, facets))).toEqual(["end"]);
  expect(ids(applyRailFilter(tasks, { trial: ["x"], state: ["active"] }, "", ctx, facets))).toEqual([]);
  expect(railFilterChips({ trial: ["x"], state: ["active"] }, facets).map((c) => `${c.facet}:${c.value}`)).toEqual(["state:active", "trial:x"]);
  expect(railFilterChips({ trial: ["x"] })).toEqual([]);
  expect(ids(applyRailFilter(tasks, { trial: ["x"] }, "", ctx))).toEqual(["run", "need", "wait", "end"]);
});

test("the chips: × removes one value, a facet with none left drops out, 解除 removes all", () => {
  const f = toggleRailValue(toggleRailValue({}, "state", "active"), "state", "waits");
  expect(f).toEqual({ state: ["active", "waits"] });
  expect(removeRailChip(f, railFilterChips(f)[0]!)).toEqual({ state: ["waits"] });
  expect(removeRailChip({ state: ["waits"] }, railFilterChips({ state: ["waits"] })[0]!)).toEqual({});
  expect(toggleRailValue({ state: ["waits"] }, "state", "waits")).toEqual({});
  expect(clearRailFilter()).toEqual({});
});

test("loadRailFilter keeps only the table's facets and values; nothing kept or no store is no condition; saving none removes the key", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  kept.set(RAIL_FILTER_KEY, JSON.stringify({ state: ["waits", "nope"], gone: ["x"], archive: "archived" }));
  expect(loadRailFilter(store)).toEqual({ state: ["waits"] });
  kept.set(RAIL_FILTER_KEY, "not json");
  expect(loadRailFilter(store)).toEqual({});
  expect(loadRailFilter(undefined)).toEqual({});
  saveRailFilter(store, { state: ["waits"] });
  expect(kept.get(RAIL_FILTER_KEY)).toBe('{"state":["waits"]}');
  saveRailFilter(store, {});
  expect(kept.has(RAIL_FILTER_KEY)).toBe(false);
});

test("started: 自分で始めた drops the Tasks started by themselves (a schedule, a self-started stage, a release review)", () => {
  const started = [task("me"), task("sch", { scheduleId: "sch_1" }), task("queue", { stage: { issue: 1, action: "complete", auto: true } }), task("btn", { stage: { issue: 2, action: "complete" } }), task("rel", { origin: "release-review" })];
  expect(ids(applyRailFilter(started, { started: ["me"] }, "", ctx))).toEqual(["me", "btn"]);
});

test("started: 自動で始まった keeps only the Tasks started by themselves", () => {
  const started = [task("me"), task("sch", { scheduleId: "sch_1" }), task("queue", { stage: { issue: 1, action: "complete", auto: true } }), task("btn", { stage: { issue: 2, action: "complete" } })];
  expect(ids(applyRailFilter(started, { started: ["auto"] }, "", ctx))).toEqual(["sch", "queue"]);
});

test("started combines with the state and the search (AND)", () => {
  const mix = [task("sch-run", { scheduleId: "sch_1", status: "running" }), task("me-run", { status: "running" }), task("sch-end", { scheduleId: "sch_1" })];
  expect(ids(applyRailFilter(mix, { started: ["auto"], state: ["active"] }, "", ctx))).toEqual(["sch-run"]);
  expect(ids(applyRailFilter(mix, { started: ["me"], state: ["active"] }, "", ctx))).toEqual(["me-run"]);
  expect(ids(applyRailFilter(mix, { started: ["me"], state: ["ended"] }, "", ctx))).toEqual([]);
  expect(ids(applyRailFilter(mix, { started: ["auto"] }, "TITLE-SCH-E", ctx))).toEqual(["sch-end"]);
});

test("started: a shadow of an auto primary is dropped by 自分で始めた and listed by 自動で始まった, through the page's own Tasks", () => {
  const primary = task("primary", { scheduleId: "sch_1" });
  const shadow = task("shadow", { shadowOf: "primary" });
  const orphan = task("orphan", { shadowOf: "gone" });
  const list = [primary, shadow, orphan, task("me")];
  expect(ids(filterTasks(list, { q: "", filter: { started: ["me"] }, marks: null, now: 0 }))).toEqual(["orphan", "me"]);
  expect(ids(filterTasks(list, { q: "", filter: { started: ["auto"] }, marks: null, now: 0 }))).toEqual(["primary", "shadow"]);
});
