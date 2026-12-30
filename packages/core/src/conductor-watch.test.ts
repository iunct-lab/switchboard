import { describe, expect, test } from "bun:test";
import type { Ask, BacklogItem, BacklogQueue, Schedule, Task } from "@switchboard/protocol";
import { item } from "./api-test-harness.ts";
import { leftLines } from "./server/backlog-next.ts";
import { keptOf, watchOf, type KeptInput } from "./conductor-watch.ts";

const ws = "ws_a";
const ready = (number: number, over: Partial<BacklogItem> = {}) => item({ workspaceId: ws, number, title: `PBI ${number}`, stage: "ready", ...over });
const queued = (numbers: number[], over: Partial<BacklogQueue> = {}): BacklogQueue => ({ enabled: true, concurrency: 1, items: numbers.map((number) => ({ workspaceId: ws, number })), limits: {}, ended: [], lastNote: null, lastNoteAt: null, stall: null, ...over });
const kept = (items: BacklogItem[], numbers: number[], over: Partial<KeptInput> = {}) =>
  keptOf({ queue: queued(numbers), items, asks: [], nameOf: () => "a", taskOf: () => null, flowLimit: 5, runningIn: () => 0, dueSoon: () => new Set(), held: () => false, leftLines: (left, slot) => leftLines(null, left, slot), ...over });
const only = (items: BacklogItem[], numbers: number[], over: Partial<KeptInput> = {}) => kept(items, numbers, over).queue.workspaces[0]!;
const ask = (id: string, over: Partial<Ask>): Ask => ({ id, kind: "stop", state: "open", needs: "person", changedAt: 1, at: 1, question: null, reason: null, task: null, workspace: { id: ws, name: "a" }, pbi: null, source: { label: "s" }, ...over }) as Ask;
const task = (id: string, over: Partial<Task> = {}): Task => ({ id, title: id, workspaceId: ws, status: "done", statusAt: 10, outcome: "unknown", origin: "user", archivedAt: null, updatedAt: 10, ...over }) as Task;

describe("the queue as the conductor sees it", () => {
  const prereq = { number: 9, kind: "issue" as const, need: "done" as const, state: "pending" as const };
  const items = [
    ready(1, { activeTaskId: "t_run" }),
    ready(2, { stage: "needs-decision" }),
    ready(3, { prereqs: [prereq] as BacklogItem["prereqs"] }),
    ready(4, { overlap: { hits: [{ ref: "PR #7", path: "a.ts" }], unknown: null, uncounted: [] } as unknown as BacklogItem["overlap"] }),
    ready(5, { autoHeld: { previousTaskId: "t_prev", action: "complete" } }),
    ready(6),
    ready(7),
  ];

  test("running, next, and each of the four reasons an item rests, in the words of the queue's record", () => {
    const got = only(items, [1, 2, 3, 4, 5, 6, 7], { taskOf: (id) => (id === "t_run" ? task(id, { stage: { issue: 1, action: "complete" } }) : null), asks: [ask("q1", {}), ask("q2", { state: "answered" }), ask("q3", { workspace: { id: "other", name: "b" } })] });
    expect(got.running).toEqual({ count: 1, tasks: [{ workspaceId: ws, number: 1, title: "PBI 1", action: "complete", taskId: "t_run" }] });
    expect(got.next).toEqual({ workspaceId: ws, number: 6, title: "PBI 6", action: "complete" });
    expect(got.stopped.items.map((r) => [r.number, r.why])).toEqual([
      [2, "まだ Ready でない: #2（判断待ち）"],
      [3, "前提: #3（#9 未完）"],
      [4, "重なり: #4（PR #7: a.ts）"],
      [5, "前回の開始から出来事が増えていない: #5（前回 t_prev）"],
    ]);
    expect(got.stopped.count).toBe(4);
    expect(got.asks).toBe(1);
  });

  test("an item the gate holds that the queue's record names on another line has that line's words", () => {
    const autoHeld = { previousTaskId: "t_prev", action: "complete" as const };
    const asked = ready(1, { autoHeld, lastTask: { id: "t_prev", action: "complete", status: "done", outcome: "needs_action", reviewedAt: null, started: true, updatedAt: 1 } as unknown as BacklogItem["lastTask"] });
    const plan = item({ workspaceId: ws, number: 2, title: "PBI 2", stage: "needs-tasks", autoHeld: { previousTaskId: "t_plan", action: "to-tasks" } });
    expect(leftLines(null, [asked], "implement")).toEqual(["返事待ち: #1"]);
    expect(only([asked, plan], [1, 2]).stopped.items.map((r) => r.why)).toEqual(["返事待ち: #1", "前回の開始から出来事が増えていない: #2（前回 t_plan）"]);
  });

  test("next follows the queue's order, its limit of the workspace, and the runners that may start", () => {
    const two = [ready(6), ready(7), item({ workspaceId: ws, number: 8, title: "PBI 8", stage: "needs-tasks" })];
    expect(only(two, [7, 6]).next?.number).toBe(7);
    // at the workspace's limit the implementation waits; the planning goes on
    expect(only(two, [6, 8], { queue: queued([6, 8], { limits: { [ws]: 1 } }), runningIn: () => 1 }).next?.number).toBe(8);
    expect(only(two, [6, 8], { queue: queued([6, 8], { limits: { [ws]: 0 } }) }).next).toBeNull();
    expect(only(two, [6, 8], { held: (action) => action === "complete" }).next?.number).toBe(8);
  });

  test("a section holds 20 rows and counts the rest", () => {
    const many = Array.from({ length: 25 }, (_, i) => ready(100 + i, { stage: "needs-decision" }));
    const got = only(many, many.map((i) => i.number));
    expect([got.stopped.count, got.stopped.items.length]).toEqual([25, 20]);
  });
});

test("a Task is stalled by the nudges' rule: a wait past its limit or stopped again after being woken, one row each", () => {
  const got = kept([], [], {
    asks: [
      ask("w", { kind: "wait", task: { id: "t1", title: "one" } as Ask["task"], reason: "待ちが長い" }),
      ask("w2", { kind: "wait", task: { id: "t1", title: "one" } as Ask["task"] }),
      ask("stop:t2|stalled-resume|x", { task: { id: "t2", title: "two" } as Ask["task"] }),
      ask("stop:t3|choose|x", { task: { id: "t3", title: "three" } as Ask["task"] }),
    ],
    taskOf: (id) => task(id),
  }).stalled;
  expect(got.count).toBe(2);
  expect(got.tasks.map((r) => r.taskId)).toEqual(["t1", "t2"]);
  expect(got.tasks[0]).toEqual({ taskId: "t1", title: "t1", workspaceId: ws, detail: "待ちが長い", at: 1 });
});

test("working leaves out the conductor and the archived; a schedule is listed only while enabled and failing or stuck", () => {
  const schedule = (id: string, over: Partial<Schedule> = {}) => ({ id, title: id, workspaceId: ws, enabled: true, ...over }) as Schedule;
  const got = watchOf({
    at: 1,
    kept: kept([], []),
    working: [task("a", { status: "running" }), task("c", { origin: "conductor" }), task("d", { archivedAt: 1 })],
    schedules: [
      { schedule: schedule("failed"), last: task("f", { status: "error" }), streak: 3, stuck: null },
      { schedule: schedule("outcome"), last: task("o", { outcome: "failed" }), streak: 1, stuck: null },
      { schedule: schedule("stuck"), last: task("s"), streak: 0, stuck: { count: 2, evidence: "同じ所で止まる" } },
      { schedule: schedule("fine"), last: task("g"), streak: 0, stuck: null },
      { schedule: schedule("off", { enabled: false }), last: task("x", { status: "error" }), streak: 1, stuck: null },
    ],
    asked: [{ task: task("r"), ended: true }],
  });
  expect(got.working.tasks.map((r) => r.taskId)).toEqual(["a"]);
  expect(got.schedules.failed.map((r) => [r.scheduleId, r.taskId, r.streak])).toEqual([["failed", "f", 3], ["outcome", "o", 1], ["stuck", "s", 2]]);
  expect(got.schedules.failed[2]!.why).toBe("同じ所で止まる");
  expect(got.asked.tasks).toEqual([{ taskId: "r", title: "r", workspaceId: ws, status: "done", ended: true, at: 10 }]);
});
