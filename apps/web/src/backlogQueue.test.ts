import { describe, expect, test } from "bun:test";
import type { BacklogAction, BacklogItem, BacklogQueue } from "@switchboard/protocol";
import { dropIndex, filteredMove, holderNote, queueRowHolders, limitHeld, madeOnGithub, moveEntry, noteParts, noteSummary, noteUrlOf, outsideOf, pickTop, heldWhilePlacing, queueChips, queueFacts, queueMarks, queueNext, queueSaver, queueSections, queueSlotsInput, queueSlotsOver, rowHeld, withoutEntries, withWaiting } from "./backlogQueue.ts";

const item = (number: number, over: Partial<BacklogItem> = {}): BacklogItem =>
  ({ number, title: `題 ${number}`, type: "pbi", stage: "ready", priority: null, storyPoints: null, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", activeTaskId: null, workspaceId: "w1", workspaceName: "one", ...over }) as BacklogItem;
const queue = (over: Partial<BacklogQueue> = {}): BacklogQueue => ({ enabled: false, concurrency: 1, items: [], ended: [], lastNote: null, lastNoteAt: null, stall: null, limits: {}, ...over });
const e = (number: number, workspaceId = "w1") => ({ workspaceId, number });

describe("queueSections", () => {
  test("running = queued with a stage Task, waiting = the rest in the queue's order, an entry not read stays with no row", () => {
    const items = [item(1), item(2, { activeTaskId: "tsk" }), item(3), item(3, { workspaceId: "w2" })];
    const s = queueSections(queue({ items: [e(3), e(9), e(2), e(1)] }), items);
    expect(s.running.map((r) => r.entry.number)).toEqual([2]);
    expect(s.waiting.map((r) => [r.entry.number, r.item?.workspaceId ?? null])).toEqual([[3, "w1"], [9, null], [1, "w1"]]);
  });

  test("outside = the PBIs not queued that are Ready or not yet split, and the requests at their stage, by Priority (none last); other stages are not", () => {
    const items = [
      item(1, { priority: "P2" }),
      item(2, { stage: "needs-tasks", priority: "P0" }),
      item(3, { stage: "in-progress", priority: "P0" }),
      item(4, { type: "request", stage: "request", priority: "P0" }),
      item(5, { stage: "needs-decision", priority: "P0" }),
      item(6),
      item(7, { priority: "P1" }),
      item(7, { workspaceId: "w2", priority: "P3" }),
    ];
    const s = queueSections(queue({ items: [e(7)] }), items);
    expect(s.outside.map((i) => `${i.workspaceId}#${i.number}`)).toEqual(["w1#2", "w1#4", "w1#1", "w2#7", "w1#6"]);
  });

  test("a request at its stage is outside; a request at another stage and a queued one are not", () => {
    const items = [item(4, { type: "request", stage: "request" }), item(5, { type: "request", stage: "in-progress" }), item(6, { type: "request", stage: "request" })];
    expect(outsideOf(items, queue({ items: [e(6)] })).map((i) => i.number)).toEqual([4]);
  });

  test("ended is the queue's", () => {
    const ended = [{ workspaceId: "w1", number: 4, title: "t", at: 1, reason: "closed" as const }];
    expect(queueSections(queue({ ended }), []).ended).toEqual(ended);
  });
});

describe("withoutEntries", () => {
  test("removes only the entries named, keeps the others in order; the same number of another workspace is another entry", () => {
    const q = queue({ items: [e(1), e(2), e(3), e(1, "w2")] });
    expect(withoutEntries(q, [e(1), e(3)])).toEqual([e(2), e(1, "w2")]);
    expect(withoutEntries(q, [e(1, "w2")])).toEqual([e(1), e(2), e(3)]);
    expect(withoutEntries(q, [])).toEqual([e(1), e(2), e(3), e(1, "w2")]);
  });

  test("two rows waiting for their numbers are two rows: each is taken out on its own, and an auto row stays as it is", () => {
    const waiting = (localId: string, over: object = {}) => ({ workspaceId: "w1", number: null, localId, ...over });
    const q = queue({ items: [waiting("a", { auto: true }), e(1), waiting("b")] });
    expect(withoutEntries(q, [waiting("a")])).toEqual([e(1), waiting("b")]);
    expect(withoutEntries(q, [waiting("b")])).toEqual([waiting("a", { auto: true }), e(1)]);
  });
});

describe("heldWhilePlacing", () => {
  test("holds from a place until every save sent is settled (a later save too, a failure too); items saves alone do not hold", async () => {
    const states: boolean[] = [];
    const ends: Array<(ok: boolean) => void> = [];
    const save = heldWhilePlacing<{ place?: unknown; items?: unknown; enabled?: boolean }>(
      () => new Promise<void>((res, rej) => ends.push((ok) => (ok ? res() : rej(new Error("503"))))),
      (on) => states.push(on),
    );
    const items = save({ items: [] });
    ends.shift()!(true);
    await items;
    expect(states).toEqual([]);
    // a place, then a switch save behind it: the place's answer is not the one shown, so the hold lasts until the switch's
    const placed = save({ place: {} });
    const toggled = save({ enabled: true });
    expect(states).toEqual([true]);
    ends.shift()!(true);
    await placed;
    expect(states).toEqual([true]);
    ends.shift()!(true);
    await toggled;
    expect(states).toEqual([true, false]);
    const failed = save({ place: {} }).catch(() => undefined);
    ends.shift()!(false);
    await failed;
    expect(states).toEqual([true, false, true, false]);
  });
});

describe("queueSaver", () => {
  type Q = { items: number[] };
  /** A daemon whose answers the test gives one by one; what the screen shows. */
  function rig() {
    const sent: Array<{ items: number[]; answer: (ok: boolean) => void }> = [];
    let stored: Q = { items: [] };
    let shown: Q | null = { items: [] };
    const failures: unknown[] = [];
    let slowReread = false;
    let failReread = false;
    let rereadLater = () => {};
    const save = queueSaver<Q, Q>({
      send: (input) =>
        new Promise((resolve, reject) => sent.push({ items: input.items, answer: (ok) => (ok ? ((stored = input), resolve(input)) : reject(new Error("refused"))) })),
      show: (f) => void (shown = f(shown)),
      apply: (_q, input) => input,
      reread: () => (failReread ? Promise.reject(new Error("unreachable")) : slowReread ? new Promise<Q>((resolve) => (rereadLater = () => resolve(stored))) : Promise.resolve(stored)),
      failed: (e, input) => void failures.push([e, input]),
    });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    return { sent, save, shown: () => shown, stored: () => stored, failures, tick, slow: () => void (slowReread = true), unreachable: () => void (failReread = true), answerReread: () => rereadLater() };
  }

  test("two quick changes: shown at once, the second sent only after the first is answered, both kept", async () => {
    const r = rig();
    const a = r.save({ items: [1] });
    const b = r.save({ items: [1, 2] });
    expect(r.shown()).toEqual({ items: [1, 2] });
    await r.tick();
    expect(r.sent.map((s) => s.items)).toEqual([[1]]);
    r.sent[0]!.answer(true);
    await a;
    // the first answer is not shown over the newer change
    expect(r.shown()).toEqual({ items: [1, 2] });
    await r.tick();
    expect(r.sent.map((s) => s.items)).toEqual([[1], [1, 2]]);
    r.sent[1]!.answer(true);
    await b;
    expect(r.stored()).toEqual({ items: [1, 2] });
    expect(r.shown()).toEqual({ items: [1, 2] });
  });

  test("a failed send gives `failed` the input it sent, so what was sent can be put back", async () => {
    const r = rig();
    const a = r.save({ items: [1, 2] });
    await r.tick();
    r.sent[0]!.answer(false);
    await a;
    expect(r.failures.map(([, input]) => input)).toEqual([{ items: [1, 2] }]);
  });

  test("a failed save with a later one waiting does not read back over it; the later answer takes the place", async () => {
    const r = rig();
    const a = r.save({ items: [1] });
    const b = r.save({ items: [1, 2] });
    await r.tick();
    r.sent[0]!.answer(false);
    await a;
    expect(r.failures).toHaveLength(1);
    expect(r.shown()).toEqual({ items: [1, 2] });
    const c = r.save({ items: [1, 2, 3] });
    await r.tick();
    r.sent[1]!.answer(true);
    await b;
    await r.tick();
    r.sent[2]!.answer(true);
    await c;
    expect(r.stored()).toEqual({ items: [1, 2, 3] });
    expect(r.shown()).toEqual({ items: [1, 2, 3] });
  });

  test("a failed save that cannot be read back either shows no queue (the unsaved rows are not shown as saved)", async () => {
    const r = rig();
    r.unreachable();
    const a = r.save({ items: [1] });
    expect(r.shown()).toEqual({ items: [1] });
    await r.tick();
    r.sent[0]!.answer(false);
    await a;
    expect(r.failures.length).toBe(1);
    expect(r.shown()).toBeNull();
    expect(r.stored()).toEqual({ items: [] });
  });

  test("a change made while a failed save reads back is not overwritten by that read", async () => {
    const r = rig();
    r.slow();
    const a = r.save({ items: [1] });
    await r.tick();
    r.sent[0]!.answer(false);
    await r.tick();
    const b = r.save({ items: [2] });
    r.answerReread();
    await a;
    expect(r.shown()).toEqual({ items: [2] });
    await r.tick();
    r.sent[1]!.answer(true);
    await b;
    expect(r.shown()).toEqual({ items: [2] });
    expect(r.stored()).toEqual({ items: [2] });
  });

  test("the last save failing reads the stored queue back", async () => {
    const r = rig();
    const a = r.save({ items: [1] });
    await r.tick();
    r.sent[0]!.answer(true);
    await a;
    const b = r.save({ items: [1, 2] });
    await r.tick();
    r.sent[1]!.answer(false);
    await b;
    expect(r.shown()).toEqual({ items: [1] });
  });
});

describe("moveEntry / dropIndex / withWaiting", () => {
  test("moveEntry: up, down, the same place, out of range", () => {
    const xs = ["a", "b", "c", "d"];
    expect(moveEntry(xs, 2, 0)).toEqual(["c", "a", "b", "d"]);
    expect(moveEntry(xs, 0, 3)).toEqual(["b", "c", "d", "a"]);
    expect(moveEntry(xs, 1, 2)).toEqual(["a", "c", "b", "d"]);
    expect(moveEntry(xs, 1, 1)).toBe(xs);
    expect(moveEntry(xs, 4, 0)).toBe(xs);
    expect(moveEntry(xs, 0, -1)).toBe(xs);
  });

  test("dropIndex: between rows, above the first, below the last", () => {
    const mids = [10, 30, 50];
    expect(dropIndex(mids, 20)).toBe(1);
    expect(dropIndex(mids, 40)).toBe(2);
    expect(dropIndex(mids, -5)).toBe(0);
    expect(dropIndex(mids, 99)).toBe(3);
    expect(dropIndex([], 5)).toBe(0);
  });

  test("withWaiting: the waiting ones in the new order, the running ones where they were", () => {
    const q = queue({ items: [e(1), e(2), e(3), e(4)] });
    expect(withWaiting(q, [e(2)], [e(4), e(1), e(3)])).toEqual([e(4), e(2), e(1), e(3)]);
    expect(withWaiting(q, [], [e(3), e(1), e(2), e(4)])).toEqual([e(3), e(1), e(2), e(4)]);
  });
});

describe("queueChips / limitHeld / filteredMove", () => {
  test("queueChips: one chip per workspace with a row, in the queue's order; the running count is the implement Tasks; the limit is its own or none", () => {
    const items = [
      item(1, { activeTaskId: "t1" }),
      item(2),
      item(3, { workspaceId: "w2", workspaceName: "two" }),
      item(4, { workspaceId: "w2", workspaceName: "two", stage: "needs-tasks", activeTaskId: "t2" }),
      item(9, { workspaceId: "w3", workspaceName: "three" }),
    ];
    const q = queue({ items: [e(1), e(3, "w2"), e(2), e(4, "w2")], limits: { w1: 1 } });
    expect(queueChips(q, queueSections(q, items))).toEqual([
      { workspaceId: "w1", name: "one", running: 1, waiting: 1, limit: 1 },
      { workspaceId: "w2", name: "two", running: 0, waiting: 1, limit: null },
    ]);
  });

  test("limitHeld: a limit of 0 holds, a limit reached holds, below it or no limit does not", () => {
    expect(limitHeld({ running: 0, limit: 0 })).toBe(true);
    expect(limitHeld({ running: 1, limit: 1 })).toBe(true);
    expect(limitHeld({ running: 0, limit: 1 })).toBe(false);
    expect(limitHeld({ running: 5, limit: null })).toBe(false);
  });

  test("queueChips: a running Task is counted by its action — a check (a 計画 Task) is not, a complete is — as the server's limit counts", () => {
    const task = (id: string, action: BacklogAction) => ({ id, status: "running", statusAt: 0, createdAt: 0, updatedAt: 0, action, outcome: null, reviewedAt: null, resumeAt: null, started: true }) as BacklogItem["lastTask"];
    const items = [item(1, { stage: "in-progress", activeTaskId: "t1", lastTask: task("t1", "check") }), item(2, { stage: "in-progress", activeTaskId: "t2", lastTask: task("t2", "complete") }), item(3)];
    const q = queue({ items: [e(1), e(2), e(3)], limits: { w1: 2 } });
    const [chip] = queueChips(q, queueSections(q, items));
    expect(chip!.running).toBe(1);
    expect(limitHeld(chip!)).toBe(false);
  });

  test("rowHeld: a limit reached holds the rows that implement next, not a request or a PBI to split; a limit of 0 holds every row", () => {
    const reached = { running: 1, limit: 1 };
    expect(rowHeld(reached, item(2))).toBe(true);
    expect(rowHeld(reached, item(3, { stage: "needs-tasks" }))).toBe(false);
    expect(rowHeld(reached, item(4, { type: "request", stage: "request" }))).toBe(false);
    expect(rowHeld({ running: 0, limit: 0 }, item(3, { stage: "needs-tasks" }))).toBe(true);
    expect(rowHeld({ running: 0, limit: 1 }, item(2))).toBe(false);
  });

  test("filteredMove: [A1, B1, A2, B2] narrowed to A, A2 to the head → [A2, B1, A1, B2] (the B rows keep their places)", () => {
    const q = queue({ items: [e(1, "A"), e(1, "B"), e(2, "A"), e(2, "B")] });
    expect(filteredMove(q, [], q.items, "A", 1, 0)).toEqual([e(2, "A"), e(1, "B"), e(1, "A"), e(2, "B")]);
  });

  test("filteredMove: a running row keeps its place; the narrowed rows reorder among their own slots", () => {
    const q = queue({ items: [e(1, "A"), e(1, "B"), e(2, "A"), e(3, "A")] });
    expect(filteredMove(q, [e(1, "B")], [e(1, "A"), e(2, "A"), e(3, "A")], "A", 0, 2)).toEqual([e(2, "A"), e(1, "B"), e(3, "A"), e(1, "A")]);
  });
});

describe("pickTop", () => {
  const items = [
    item(1, { priority: "P2", storyPoints: 5, tasks: { total: 4, done: 1, doneAt: null }, createdAt: "2026-10-03T00:00:00Z" }),
    item(2, { stage: "needs-tasks", priority: "P0", storyPoints: null, tasks: null, createdAt: "2026-10-05T00:00:00Z" }),
    item(3, { priority: null, storyPoints: 2, tasks: { total: 2, done: 2, doneAt: null }, createdAt: "2026-10-01T00:00:00Z" }),
    item(4, { priority: "P1", storyPoints: 3, tasks: { total: 3, done: 0, doneAt: null }, createdAt: "2026-10-02T00:00:00Z", overlap: { hits: [{ ref: "PR #9", path: "a.ts", pbi: null }], unknown: null } }),
    item(5, { stage: "in-progress", priority: "P0" }),
    item(6, { type: "request", stage: "request", priority: "P0" }),
    item(7, { priority: "P0", storyPoints: 1 }),
  ].map((i) => ({ url: `https://github.com/acme/app/issues/${i.number}`, waits: [], waitsAt: null, waitsUntil: null, confirmations: [], prereqs: [], stopSummary: [], replyWaiting: false, lastTask: null, overlap: null, ...i }) as BacklogItem);
  const nums = (xs: BacklogItem[]) => xs.map((i) => i.number);
  const q = queue({ items: [e(7)] });

  test("the four axes, over the Ready and not yet split PBIs not in the queue", () => {
    expect(nums(pickTop(items, q, "priority", 12, true))).toEqual([2, 6, 4, 1, 3]);
    expect(nums(pickTop(items, q, "progress", 12, true))).toEqual([3, 1, 4, 2, 6]);
    expect(nums(pickTop(items, q, "small", 12, true))).toEqual([3, 4, 1, 2, 6]);
    expect(nums(pickTop(items, q, "old", 12, true))).toEqual([3, 6, 4, 1, 2]);
  });

  test("the number cuts the top, and the queued PBI is not taken again", () => {
    expect(nums(pickTop(items, q, "priority", 3, true))).toEqual([2, 6, 4]);
    expect(nums(pickTop(items, queue(), "priority", 3, true))).toEqual([2, 6, 7]);
  });

  test("without the waiting ones, a PBI with an overlap, a wait or a prerequisite is left out", () => {
    expect(nums(pickTop(items, q, "priority", 12, false))).toEqual([2, 6, 1, 3]);
    const waiting = items.map((i) => (i.number === 1 ? ({ ...i, waits: [{ number: 9, kind: "pr", open: true, state: "pending", reason: "overlap", pbi: null }], waitsAt: "2026-10-04T00:00:00Z" } as BacklogItem) : i));
    expect(nums(pickTop(waiting, q, "priority", 12, false))).toEqual([2, 6, 3]);
    // a prerequisite not done yet (前提) and one a person has to look at (進められない) leave it out too
    const prereq = (state: "pending" | "withdrawn") => [{ number: 77, kind: "issue" as const, need: "done" as const, state, via: [], confirming: false }];
    const held = items.map((i) => (i.number === 3 ? ({ ...i, prereqs: prereq("pending") } as BacklogItem) : i.number === 1 ? ({ ...i, prereqs: prereq("withdrawn") } as BacklogItem) : i));
    expect(nums(pickTop(held, q, "priority", 12, false))).toEqual([2, 6]);
    expect(nums(pickTop(held, q, "priority", 12, true))).toEqual([2, 6, 4, 1, 3]);
  });
});

describe("queueFacts / noteSummary", () => {
  test("queueFacts: workspace · Task n/m · SP · P · stage, the values it has only", () => {
    expect(queueFacts(item(1, { tasks: { total: 4, done: 1, doneAt: null }, storyPoints: 5, priority: "P2" }))).toBe("one · Task 1/4 · SP 5 · P2 · Ready · 次: 実装");
    expect(queueFacts(item(2, { stage: "needs-tasks", tasks: null }))).toMatch(/^one · \S/);
    expect(queueFacts(item(2, { stage: "needs-tasks", tasks: null }))).not.toContain("Task 0");
    expect(queueFacts(item(2, { stage: "needs-tasks", tasks: null })).split(" · ")).toHaveLength(3);
    expect(queueFacts(item(2, { stage: "needs-tasks", tasks: null })).endsWith("· 次: Task に分解")).toBe(true);
  });

  test("queueNext: the next stage by the saved stage — a request, a PBI to split, one to implement, one to close", () => {
    expect(queueNext(item(1, { type: "request", stage: "request" }))).toBe("次: PBI にする・直行");
    expect(queueNext(item(1, { type: "request", stage: "needs-decision" }))).toBe("次: PBI にする・直行");
    expect(queueNext(item(1, { stage: "needs-tasks" }))).toBe("次: Task に分解");
    expect(queueNext(item(1, { stage: "ready" }))).toBe("次: 実装");
    expect(queueNext(item(1, { stage: "in-progress", closable: true }))).toBe("次: 閉じる");
    expect(queueNext(item(1, { stage: "in-progress", closable: false }))).toBe("次: 実装");
  });

  test("noteSummary: what started and how many reasons, one line alone as it is", () => {
    expect(noteSummary("キューが空")).toEqual({ line: "キューが空", rest: 0 });
    expect(noteSummary("app: 前提: #1（PR #2 マージ待ち）\napp: 重なり: #3（PR #4: a.ts・PR #5: b.ts）\napp #6 を complete で開始 task_x")).toEqual({ line: "app #6 を complete で開始 task_x", rest: 2 });
    expect(noteSummary("app: 前提: #1（PR #2 マージ待ち）\napp: 保留: #7\n進められる項目が無い")).toEqual({ line: "進められる項目が無い", rest: 2 });
  });
});

describe("noteParts", () => {
  const urlOf = (w: string) => (w === "one" ? "https://github.com/o/r/issues/12" : null);
  test("links the holder, the planned resume and the checks-only numbers to the workspace's Issues and PRs", () => {
    expect(noteParts("one: Task #3007 が 3 件を止めている（#3000 の Task: 要対応）", urlOf)).toEqual(["one: ", { text: "Task #3007", number: 3007, url: "https://github.com/o/r/issues/3007" }, " が 3 件を止めている（", { text: "#3000", number: 3000, url: "https://github.com/o/r/issues/3000" }, " の Task: 要対応）"]);
    expect(noteParts("one: 再開の予約: #2999（11/17 12:41 に再開）", urlOf)).toEqual(["one: 再開の予約: ", { text: "#2999", number: 2999, url: "https://github.com/o/r/issues/2999" }, "（11/17 12:41 に再開）"]);
    expect(noteParts("one: 利用者確認だけ: #3467 #2799", urlOf)).toEqual(["one: 利用者確認だけ: ", { text: "#3467", number: 3467, url: "https://github.com/o/r/issues/3467" }, " ", { text: "#2799", number: 2799, url: "https://github.com/o/r/issues/2799" }]);
    expect(noteParts("one: 重なり: PR #5170", urlOf)).toEqual(["one: 重なり: ", { text: "PR #5170", number: 5170, url: "https://github.com/o/r/pull/5170" }]);
  });
  test("a workspace that is not known, or a line with no workspace, stays a sentence", () => {
    expect(noteParts("two: Task #1 が 3 件を止めている", urlOf)).toEqual(["two: Task #1 が 3 件を止めている"]);
    expect(noteParts("進められる項目が無い", urlOf)).toEqual(["進められる項目が無い"]);
  });
  test("a known workspace whose URL is not an Issue / PR URL stays a sentence", () => {
    expect(noteParts("one: Task #1 が 3 件を止めている", () => "")).toEqual(["one: Task #1 が 3 件を止めている"]);
    expect(noteParts("one: Task #1 が 3 件を止めている", () => "https://example.com/board")).toEqual(["one: Task #1 が 3 件を止めている"]);
  });
  test("a holder line opens the owner's Task: the PBI the line names, else the one a hit with the same ref names in that workspace", () => {
    const u = (n: number) => `https://github.com/o/r/issues/${n}`;
    const hit = (ref: string, pbi: number | null) => ({ ref, path: "src/a.ts", pbi });
    const last = (id: string, lane: "needs" | "active") => ({ id, lane, statusAt: 5 }) as BacklogItem["lastTask"];
    const items = [
      item(1, { url: u(1), overlap: { hits: [hit("PR #50", null), hit("Task #60", null)], unknown: null, uncounted: [] } }),
      item(2, { url: u(2), overlap: { hits: [hit("PR #50", 20), hit("Task #60", 30)], unknown: null, uncounted: [] } }),
      item(20, { url: u(20), title: "PBI 20", lastTask: last("task_20", "needs") }),
      item(30, { url: u(30), title: "PBI 30", lastTask: null }),
      item(40, { url: u(40), title: "PBI 40", lastTask: last("task_40", "active") }),
      // another workspace's hit on the same ref names another PBI
      item(5, { workspaceId: "w2", workspaceName: "two", url: "https://github.com/x/y/issues/5", overlap: { hits: [hit("PR #50", 99)], unknown: null, uncounted: [] } }),
    ] as BacklogItem[];
    const of = (line: string) => holderNote(line, items, (ws) => noteUrlOf(items, ws));
    expect(of("one: PR #77・PR #50 が 2 件を止めている（#20 の Task: 要対応）")).toEqual({ text: "one: PR #77・PR #50 が 2 件を止めている", owner: { taskId: "task_20", title: "#20 PBI 20", state: "needs", since: 5, pbi: { workspaceId: "w1", number: 20, url: u(20) } } });
    // a PR held only by a wait, or a place waited for, has no hit: the line's own PBI leads to it
    expect(of("one: Issue #9 が 1 件を止めている（#40 の Task: 実行中）")?.owner.taskId).toBe("task_40");
    expect(of("one: #40 の順番 が 1 件を止めている（#40 の Task: 実行中）")?.owner.taskId).toBe("task_40");
    // a line with no PBI in it: the hits'
    expect(of("one: PR #50 が 1 件を止めている（Task: 要対応）")?.owner.taskId).toBe("task_20");
    // the PBI has no stage Task or is not in the list, no hit names a PBI, not a holder line, or a workspace not known
    expect(of("one: Task #60 が 1 件を止めている")).toBeNull();
    expect(of("two: PR #50 が 1 件を止めている（#99 の Task: 実行中）")).toBeNull();
    expect(of("one: PR #77 が 1 件を止めている")).toBeNull();
    expect(of("one: 重なり: PR #50")).toBeNull();
    expect(of("three: PR #50 が 2 件を止めている")).toBeNull();
  });
  test("a waiting row's holders lead to the owning Task: what it waits for, then what it overlaps, never its own", () => {
    const last = (id: string) => ({ id, lane: "needs", statusAt: 5 }) as BacklogItem["lastTask"];
    const wait = (number: number, pbi: number | null, over: object = {}) => ({ number, kind: "pr", open: true, pbi: pbi === null ? null : { number: pbi, title: null }, ...over }) as BacklogItem["waits"][number];
    const row = item(1, {
      lastTask: last("task_1"),
      waits: [wait(70, 20), wait(71, null), wait(72, 1), wait(73, 30, { open: false }), wait(9, 30, { kind: "issue" })],
      overlap: { hits: [{ ref: "PR #70", path: "a.ts", pbi: 20 }, { ref: "PR #80", path: "a.ts", pbi: 30 }, { ref: "PR #80", path: "b.ts", pbi: 30 }, { ref: "Task #61", path: "c.ts", pbi: null, turn: 30 }], unknown: null, uncounted: [] },
    });
    const items = [row, item(20, { title: "PBI 20", lastTask: last("task_20") }), item(30, { title: "PBI 30", lastTask: last("task_30") }), item(20, { workspaceId: "w2", lastTask: last("task_other") })];
    expect(queueRowHolders(row, items).map((h) => [h.what, h.owner?.taskId ?? null])).toEqual([
      ["PR #70 のマージ", "task_20"],
      ["PR #71 のマージ", null],
      ["PR #72 のマージ", null],
      ["Issue #9", "task_30"],
      ["重なり 2 ファイル（PR #80）", "task_30"],
      ["#30 の順番", "task_30"],
    ]);
  });
  test("noteUrlOf: the workspace's Issue URL, none when two workspaces share the name", () => {
    const u = (n: number) => `https://github.com/o/r/issues/${n}`;
    expect(noteUrlOf([item(1, { url: u(1) }), item(2, { workspaceId: "w2", workspaceName: "two" })], "one")).toBe(u(1));
    expect(noteUrlOf([item(1, { url: u(1) }), item(2, { workspaceId: "w2", url: "https://github.com/x/y/issues/2" })], "one")).toBeNull();
    expect(noteUrlOf([item(1, { url: u(1) })], "three")).toBeNull();
    expect(noteUrlOf([item(1, { url: "https://example.com/kept" }), item(2, { url: u(2) })], "one")).toBe(u(2));
  });
});

describe("queueSlotsOver", () => {
  test("the run slots' limit when the queue's concurrency is above it, else null", () => {
    expect(queueSlotsOver(5, 3)).toBe(3);
    expect(queueSlotsOver(3, 3)).toBeNull();
    expect(queueSlotsOver(2, 3)).toBeNull();
  });

  test("null when the limit could not be read", () => {
    expect(queueSlotsOver(5, null)).toBeNull();
  });
});

describe("queueSlotsInput", () => {
  test("a whole number in the run slots' range is saved; empty, out of range and a fraction are not", () => {
    expect(queueSlotsInput("5")).toBe(5);
    expect(queueSlotsInput("1")).toBe(1);
    expect(queueSlotsInput("8")).toBe(8);
    for (const text of ["", " ", "0", "9", "2.5", "x"]) expect(queueSlotsInput(text)).toBeNull();
  });
});

describe("queueMarks / madeOnGithub", () => {
  test("marks: an entry the queue put in by itself shows 自動, an entry a person added shows none", () => {
    expect(queueMarks({ workspaceId: "w1", number: 1, auto: true }).map((x) => x.label)).toEqual(["自動"]);
    expect(queueMarks({ workspaceId: "w1", number: 1 })).toEqual([]);
    expect(queueMarks({ workspaceId: "w1", number: null, localId: "L1", auto: true }).map((x) => x.key)).toEqual(["auto"]);
  });

  test("marks: an item made on GitHub in a Workspace that syncs with GitHub is madeOnGithub; one made in this app, or in a Workspace not synced, is not", () => {
    const syncs = [
      { workspaceId: "w1", backlog: "github" as const },
      { workspaceId: "w2", backlog: "switchboard" as const },
    ];
    expect(madeOnGithub(item(1, { createdInApp: false }), syncs)).toBe(true);
    expect(madeOnGithub(item(1, { createdInApp: true }), syncs)).toBe(false);
    expect(madeOnGithub(item(1, { workspaceId: "w2", createdInApp: false }), syncs)).toBe(false);
    expect(madeOnGithub(item(1, { workspaceId: "w3", createdInApp: false }), syncs)).toBe(false);
  });
});
