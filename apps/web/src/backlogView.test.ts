import { describe, expect, test } from "bun:test";
import type { Backlog, BacklogItem, Workspace } from "@switchboard/protocol";
import { createdRowButtons } from "./createdIssues.ts";
import { startButton } from "./inProgress.ts";
import { applyView, backlogInScope, DEFAULT_VIEW, itemMarks, loadView, resetView, saveView, VIEW_KEY, viewSummary, waitSummary, type BacklogView } from "./backlogView.ts";

const item = (number: number, over: Partial<BacklogItem> = {}): BacklogItem =>
  ({ number, title: `題 ${number}`, type: "pbi", stage: "ready", priority: null, storyPoints: null, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", ...over }) as BacklogItem;
const view = (over: Partial<BacklogView>): BacklogView => ({ ...DEFAULT_VIEW, ...over });
const numbers = (items: BacklogItem[]) => items.map((i) => i.number);

function memory(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

describe("sort", () => {
  const items = [
    item(1, { priority: "P2", storyPoints: 3, createdAt: "2026-10-03T00:00:00Z", updatedAt: "2026-10-05T00:00:00Z" }),
    item(2, { priority: null, storyPoints: null, createdAt: "", updatedAt: "" }),
    item(3, { priority: "P0", storyPoints: 8, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-09T00:00:00Z" }),
    item(4, { priority: "P2", storyPoints: 5, createdAt: "2026-10-07T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z" }),
  ];
  test("default keeps the order given", () => {
    expect(numbers(applyView(items, DEFAULT_VIEW))).toEqual([1, 2, 3, 4]);
  });
  test("priority P0 first, equal priorities keep their order, unset last", () => {
    expect(numbers(applyView(items, view({ sort: "priority" })))).toEqual([3, 1, 4, 2]);
  });
  test("updated and created newest first, no date last", () => {
    expect(numbers(applyView(items, view({ sort: "updated" })))).toEqual([3, 1, 4, 2]);
    expect(numbers(applyView(items, view({ sort: "created" })))).toEqual([4, 1, 3, 2]);
  });
  test("story points largest first, unset last", () => {
    expect(numbers(applyView(items, view({ sort: "points" })))).toEqual([3, 4, 1, 2]);
  });
  test("an unknown priority sorts with the unset ones", () => {
    expect(numbers(applyView([item(1, { priority: "高" }), item(2, { priority: "P3" })], view({ sort: "priority" })))).toEqual([2, 1]);
    expect(numbers(applyView([item(1), item(2, { priority: "P9" }), item(3, { priority: "P3" })], view({ sort: "priority" })))).toEqual([3, 1, 2]);
  });
});

describe("filter", () => {
  const items = [
    item(10, { stage: "ready", type: "pbi", priority: "P1", title: "Backlog を並べ替える" }),
    item(11, { stage: "request", type: "request", priority: null, title: "ソートしたい" }),
    item(12, { stage: "in-progress", type: "pbi", priority: "P2", title: "ボード表示" }),
    item(120, { stage: "ready", type: "pbi", priority: "P2", title: "別の話" }),
  ];
  test("stage, type and priority keep only the matching rows; a row without a priority never matches one", () => {
    expect(numbers(applyView(items, view({ stages: ["ready"] })))).toEqual([10, 120]);
    expect(numbers(applyView(items, view({ types: ["request"] })))).toEqual([11]);
    expect(numbers(applyView(items, view({ priorities: ["P1", "P2"] })))).toEqual([10, 12, 120]);
  });
  test("the query matches part of a title, case-insensitively", () => {
    expect(numbers(applyView(items, view({ query: "backlog" })))).toEqual([10]);
    expect(numbers(applyView(items, view({ query: "  " })))).toEqual([10, 11, 12, 120]);
  });
  test("a number matches that number exactly, with or without #", () => {
    expect(numbers(applyView(items, view({ query: "12" })))).toEqual([12]);
    expect(numbers(applyView(items, view({ query: "#120" })))).toEqual([120]);
  });
  test("conditions combine, then sort", () => {
    expect(numbers(applyView(items, view({ stages: ["ready", "in-progress"], priorities: ["P2"], sort: "priority" })))).toEqual([12, 120]);
    expect(numbers(applyView(items, view({ types: ["pbi"], query: "ソート" })))).toEqual([]);
  });
});

describe("summary", () => {
  test("the default has none", () => {
    expect(viewSummary(DEFAULT_VIEW)).toBeNull();
    expect(viewSummary(view({ query: " " }))).toBeNull();
  });
  test("only the conditions in effect, joined by ·", () => {
    expect(viewSummary(view({ priorities: ["P1", "P2"], types: ["pbi"], sort: "priority" }))).toBe("P1, P2 · PBI · Priority 順");
    expect(viewSummary(view({ stages: ["ready", "needs-decision"], query: " 並べ " }))).toBe("Ready, 判断待ち · 「並べ」");
    expect(viewSummary(view({ sort: "points" }))).toBe("Story Points 順");
  });
});

describe("load", () => {
  test("a saved view reads back", () => {
    const s = memory();
    const v = view({ sort: "updated", stages: ["ready"], types: ["pbi"], priorities: ["P1"], query: "x" });
    saveView(s, v);
    expect(loadView(s)).toEqual(v);
  });
  test("saving the default removes what was kept", () => {
    const s = memory({ [VIEW_KEY]: JSON.stringify(view({ sort: "priority" })) });
    saveView(s, DEFAULT_VIEW);
    expect(s.m.has(VIEW_KEY)).toBe(false);
    expect(loadView(s)).toEqual(DEFAULT_VIEW);
  });
  test("nothing, broken JSON or another shape reads as the default", () => {
    expect(loadView(memory())).toEqual(DEFAULT_VIEW);
    expect(loadView(memory({ [VIEW_KEY]: "{" }))).toEqual(DEFAULT_VIEW);
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify({ ...DEFAULT_VIEW, sort: "title" }) }))).toEqual(DEFAULT_VIEW);
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify({ ...DEFAULT_VIEW, stages: ["done"] }) }))).toEqual(DEFAULT_VIEW);
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify({ sort: "default" }) }))).toEqual(DEFAULT_VIEW);
  });
});

describe("layout", () => {
  test("a board view reads back as a board", () => {
    const s = memory();
    saveView(s, view({ layout: "board" }));
    expect(loadView(s)).toEqual(view({ layout: "board" }));
    saveView(s, view({ layout: "board", priorities: ["P1"] }));
    expect(loadView(s)).toEqual(view({ layout: "board", priorities: ["P1"] }));
    // the queue is kept and read back the same way
    saveView(s, view({ layout: "queue" }));
    expect(loadView(s)).toEqual(view({ layout: "queue" }));
  });
  test("a kept view without a layout, or with an unknown one, reads as the list", () => {
    const { layout: _, ...old } = view({ sort: "priority" });
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify(old) }))).toEqual(view({ sort: "priority", layout: "list" }));
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify({ ...view({ sort: "priority" }), layout: "grid" }) }))).toEqual(view({ sort: "priority", layout: "list" }));
  });
  test("the layout is not a condition: no summary line, and 元に戻す keeps it", () => {
    expect(viewSummary(view({ layout: "board" }))).toBeNull();
    expect(viewSummary(view({ layout: "board", sort: "points" }))).toBe("Story Points 順");
    expect(resetView(view({ layout: "board", sort: "points", priorities: ["P1"], query: "x" }))).toEqual(view({ layout: "board" }));
  });
  test("going back to the list removes what was kept", () => {
    const s = memory();
    saveView(s, view({ layout: "board" }));
    saveView(s, DEFAULT_VIEW);
    expect(s.m.has(VIEW_KEY)).toBe(false);
  });
});

describe("itemMarks", () => {
  // the shape inProgress.test.ts builds a row with: nothing to mark
  const row = (over: Partial<BacklogItem> = {}): BacklogItem =>
    item(1, { url: "https://github.com/o/r/issues/1", tasks: null, decision: null, activeTaskId: null, projectStatus: null, lastTask: null, autoHeld: null, replyWaiting: false, report: null, waits: [], waitsAt: null, waitsUntil: null, confirmations: [], overlap: null, prereqs: [], stopSummary: [], ...over });
  const wait = (state: BacklogItem["waits"][number]["state"]) => ({ kind: "pr", number: 9, state, reason: "overlap", open: state !== "met", pbi: null }) as unknown as BacklogItem["waits"][number];
  const prereq = (state: BacklogItem["prereqs"][number]["state"]) => ({ number: 7, kind: "issue", need: "done", state, via: [], confirming: false }) as BacklogItem["prereqs"][number];
  const stop = (next: "decide" | "wait", state: "waiting" | "resolved" = "waiting", count = 1) =>
    ({ key: `k${next}${state}${count}`, op: "op", target: "", reason: "depends", evidence: "", count, state, lastAt: 1, lastAnswer: null, changes: [], actions: [], next }) as unknown as BacklogItem["stopSummary"][number];
  const keys = (i: BacklogItem, auto = false) => itemMarks(i, auto).map((x) => x.key);

  test("a row with nothing to mark has none", () => {
    expect(itemMarks(row(), false)).toEqual([]);
  });
  test("待ち while a wait is open; none once every wait is met", () => {
    expect(itemMarks(row({ waitsAt: "2026-11-01T00:00:00Z", waits: [wait("pending")] }), true)).toEqual([{ key: "waits", label: "待ち", warn: false }]);
    expect(keys(row({ waitsAt: "2026-11-01T00:00:00Z", waits: [wait("met")] }))).toEqual([]);
    expect(keys(row({ waitsAt: null, waitsUntil: null, waits: [wait("pending")] }))).toEqual([]);
  });
  const NOW = Date.parse("2026-11-12T00:00:00+09:00");
  const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
  const ahead = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
  const marks = (i: BacklogItem) => itemMarks(i, false, NOW).filter((x) => x.key === "until" || x.key === "confirm");
  test("期日 · あと: before the date (hours, then days); none once it has passed", () => {
    expect(marks(row({ waitsAt: "x", waitsUntil: { at: ahead(6), met: false } }))).toEqual([{ key: "until", label: "期日 11/12 06:00 · あと 6 時間", warn: false }]);
    expect(marks(row({ waitsAt: "x", waitsUntil: { at: ahead(60), met: false } }))[0]!.label).toBe("期日 11/14 12:00 · あと 2 日");
    expect(marks(row({ waitsAt: "x", waitsUntil: { at: ago(1), met: true } }))).toEqual([]);
    expect(marks(row({ waitsUntil: null }))).toEqual([]);
  });
  test("確認待ち N 日 counts from the later of the 期日 and tasks.doneAt once every Task is closed; a future 期日, an open Task and no start give none", () => {
    const conf = (after: string | null) => [{ n: 1, text: "x", after }];
    const tasks = (doneAt: string | null) => ({ total: 1, done: 1, doneAt });
    const days = (h: number) => ago(24 * h);
    // 期日 only, doneAt only, both (the later one), neither
    expect(marks(row({ confirmations: conf(days(3)), tasks: tasks(null) }))[0]!.label).toBe("確認待ち 3 日");
    expect(marks(row({ confirmations: conf(null), tasks: tasks(days(9)) }))).toEqual([{ key: "confirm", label: "確認待ち 9 日", warn: true }]);
    expect(marks(row({ confirmations: conf(days(2)), tasks: tasks(days(5)) }))[0]!.label).toBe("確認待ち 2 日");
    expect(marks(row({ confirmations: conf(days(5)), tasks: tasks(days(1)) }))[0]!.label).toBe("確認待ち 1 日");
    expect(marks(row({ confirmations: conf(null), tasks: tasks(null) }))).toEqual([]);
    expect(marks(row({ confirmations: conf(ahead(5)), tasks: tasks(days(9)) }))).toEqual([]);
    expect(marks(row({ confirmations: [], tasks: tasks(days(9)) }))).toEqual([]);
    // a Task still open: the daemon gives the row no confirmation (not answerable yet), so nothing is counted here; no Tasks at all: the 期日 alone
    expect(marks(row({ confirmations: [], tasks: { total: 3, done: 1, doneAt: days(9) } }))).toEqual([]);
    expect(marks(row({ confirmations: conf(days(3)), tasks: { total: 0, done: 0, doneAt: null } }))[0]!.label).toBe("確認待ち 3 日");
  });
  test("確認待ち warns from 7 days, not at 6", () => {
    const one = (d: number) => marks(row({ confirmations: [{ n: 1, text: "x", after: null }], tasks: { total: 1, done: 1, doneAt: ago(24 * d) } }))[0]!;
    expect(one(6).warn).toBe(false);
    expect(one(7).warn).toBe(true);
  });
  test("waitSummary: none, 期日 only, 確認待ち only, both; the longest wait (ties to the smaller number); PBIs only", () => {
    const until = (n: number, h: number, over: Partial<BacklogItem> = {}) => row({ number: n, url: `u/${n}`, waitsAt: "x", waitsUntil: { at: ahead(h), met: false }, ...over });
    const confirm = (n: number, d: number, over: Partial<BacklogItem> = {}) =>
      row({ number: n, url: `u/${n}`, confirmations: [{ n: 1, text: "x", after: null }], tasks: { total: 1, done: 1, doneAt: ago(24 * d) }, ...over });
    expect(waitSummary([row()], NOW)).toEqual({ until: { count: 0, next: null }, confirm: { count: 0, longest: null } });
    expect(waitSummary([until(1, 60), until(2, 6)], NOW)).toEqual({ until: { count: 2, next: NOW + 6 * 3_600_000 }, confirm: { count: 0, longest: null } });
    expect(waitSummary([confirm(5, 3), confirm(3, 9), confirm(2, 9), confirm(4, 1)], NOW)).toEqual({ until: { count: 0, next: null }, confirm: { count: 4, longest: { number: 2, url: "u/2", days: 9 } } });
    const both = waitSummary([until(1, 6), confirm(2, 2)], NOW);
    expect([both.until.count, both.confirm.count, both.confirm.longest?.number]).toEqual([1, 1, 2]);
    expect(waitSummary([until(1, 6, { type: "request" }), confirm(2, 9, { type: "request" }), confirm(3, 9, { stage: "needs-decision" })], NOW).confirm.count).toBe(0);
  });
  test("前提待ち for a pending prerequisite, 進められない (warn) for one a person fixes, none for a met one", () => {
    expect(itemMarks(row({ prereqs: [prereq("pending")] }), false)).toEqual([{ key: "prereq", label: "前提待ち", warn: false }]);
    expect(itemMarks(row({ prereqs: [prereq("withdrawn")] }), false)).toEqual([{ key: "stuck", label: "進められない", warn: true }]);
    expect(keys(row({ prereqs: [prereq("pending"), prereq("missing")] }))).toEqual(["prereq", "stuck"]);
    expect(keys(row({ prereqs: [prereq("met")] }))).toEqual([]);
  });
  test("重なり (warn) for a hit or an unknown overlap, none for an empty one", () => {
    expect(itemMarks(row({ overlap: { hits: [{ ref: "PR #5", path: "a.ts" }], unknown: null } as BacklogItem["overlap"] }), false)).toEqual([{ key: "overlap", label: "重なり", warn: true }]);
    expect(keys(row({ overlap: { hits: [], unknown: "読めない" } as BacklogItem["overlap"] }))).toEqual(["overlap"]);
    expect(keys(row({ overlap: { hits: [], unknown: null } as BacklogItem["overlap"] }))).toEqual([]);
  });
  test("uncounted: a 重なり mark is not set for an uncounted side alone; hits still set it", () => {
    expect(keys(row({ overlap: { hits: [], unknown: null, uncounted: [{ ref: "PR #5", path: "a.ts", pbi: null }] } as BacklogItem["overlap"] }))).toEqual([]);
    expect(keys(row({ overlap: { hits: [{ ref: "PR #6", path: "b.ts" }], unknown: null, uncounted: [{ ref: "PR #5", path: "a.ts", pbi: null }] } as BacklogItem["overlap"] }))).toEqual(["overlap"]);
  });
  test("停止 N counts the shown stops; warn when one needs a person; a resolved one-off is not shown", () => {
    expect(itemMarks(row({ stopSummary: [stop("wait"), stop("wait", "resolved", 2)] }), false)).toEqual([{ key: "stops", label: "停止 2", warn: false }]);
    expect(itemMarks(row({ stopSummary: [stop("wait"), stop("decide")] }), false)).toEqual([{ key: "stops", label: "停止 2", warn: true }]);
    expect(keys(row({ stopSummary: [stop("wait", "resolved", 1)] }))).toEqual([]);
  });
  test("返事待ち where the row's last Task line says so: a last Task not running; not on a needs-decision row", () => {
    const last = { id: "task_1", status: "done", updatedAt: 0 } as BacklogItem["lastTask"];
    expect(itemMarks(row({ replyWaiting: true, lastTask: last }), false)).toEqual([{ key: "reply", label: "返事待ち", warn: false }]);
    expect(keys(row({ stage: "in-progress", replyWaiting: true, lastTask: last }))).toEqual(["reply"]);
    expect(keys(row({ replyWaiting: true, lastTask: null }))).toEqual([]);
    expect(keys(row({ replyWaiting: true, lastTask: last, activeTaskId: "task_1" }))).toEqual([]);
    expect(keys(row({ replyWaiting: false, lastTask: last }))).toEqual([]);
  });
  test("a needs-decision row has none (its list card shows only the question, the sync line and 編集)", () => {
    expect(keys(row({ stage: "needs-decision", prereqs: [prereq("pending")], stopSummary: [stop("decide")] }))).toEqual([]);
  });
  test("the marks keep the order of the row's sections", () => {
    const i = row({
      waitsAt: "2026-11-01T00:00:00Z", waits: [wait("pending")], prereqs: [prereq("pending"), prereq("withdrawn")],
      overlap: { hits: [{ ref: "Task #4", path: "b.ts" }], unknown: null } as BacklogItem["overlap"], stopSummary: [stop("wait")],
      replyWaiting: true, lastTask: { id: "task_1", status: "done", updatedAt: 0 } as BacklogItem["lastTask"],
    });
    expect(keys(i)).toEqual(["waits", "prereq", "stuck", "overlap", "stops", "reply"]);
  });
});

describe("the header's scope", () => {
  const data = {
    items: [item(1, { workspaceId: "ws_a" }), item(2, { workspaceId: "ws_b" }), item(3, { workspaceId: "ws_a" })],
    syncs: [{ workspaceId: "ws_a" }, { workspaceId: "ws_b" }],
    errors: [{ workspaceId: "ws_b" }],
    changes: [{ workspaceId: "ws_a" }, { workspaceId: "ws_b" }],
  } as unknown as Backlog;
  const ids = (rows: Array<{ workspaceId: string }>) => rows.map((r) => r.workspaceId);

  test("one Workspace leaves only its items, sync lines, errors and changes", () => {
    const cut = backlogInScope(data, "ws_a");
    expect(numbers(cut.items)).toEqual([1, 3]);
    expect(ids(cut.syncs)).toEqual(["ws_a"]);
    expect(ids(cut.errors)).toEqual([]);
    expect(ids(cut.changes)).toEqual(["ws_a"]);
  });
  test("all leaves every row", () => {
    const cut = backlogInScope(data, null);
    expect(numbers(cut.items)).toEqual([1, 2, 3]);
    expect(ids(cut.syncs)).toEqual(["ws_a", "ws_b"]);
    expect(ids(cut.errors)).toEqual(["ws_b"]);
  });
});

describe("開いている / 閉じた", () => {
  test("open by default; 閉じた leads the summary without the stage chips, and 元に戻す goes back to open", () => {
    expect(DEFAULT_VIEW.state).toBe("open");
    const closed = view({ state: "closed", stages: ["ready"], types: ["pbi"], query: "同期", layout: "board" });
    expect(viewSummary(closed)).toBe("閉じた · PBI · 「同期」");
    expect(viewSummary(view({ state: "closed", sort: "updated" }))).toBe("閉じた");
    expect(resetView(closed)).toEqual({ ...DEFAULT_VIEW, layout: "board" });
  });
  test("閉じた alone is kept; a kept view without a state (or with an unknown one) is open and keeps its other conditions", () => {
    const kept = memory();
    saveView(kept, view({ state: "closed" }));
    expect(loadView(kept).state).toBe("closed");
    const { state: _, ...old } = view({ priorities: ["P1"], query: "同期", layout: "queue" });
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify(old) }))).toEqual({ ...old, state: "open" });
    expect(loadView(memory({ [VIEW_KEY]: JSON.stringify({ ...old, state: "?" }) }))).toEqual({ ...old, state: "open" });
  });
});

describe("a request with its PBIs", () => {
  const row = (total: number, done: number, answerLeft: boolean) => item(1, { type: "request", stage: "derived", tasks: null, waits: [], stopSummary: [], confirmations: [], prereqs: [], overlap: null, lastTask: null, pbis: { total, done, answerLeft } });
  const marks = (i: BacklogItem) => itemMarks(i, false).map((x) => [x.key, x.label, x.warn]);
  const created = (i: BacklogItem) => createdRowButtons({ workspaceId: "w1", number: 1, title: "t", kind: "request", item: i } as Parameters<typeof createdRowButtons>[0]);

  test("回答が未反映 and 回答を反映 only while an answer is left", () => {
    expect(marks(row(3, 1, true))).toEqual([["answer-left", "回答が未反映", true]]);
    expect(startButton(row(3, 1, true))).toEqual(["to-pbi", "回答を反映"]);
    expect(created(row(3, 1, true))).toEqual([["to-pbi", "回答を反映"]]);
    expect(marks(row(3, 1, false))).toEqual([]);
    expect(startButton(row(3, 1, false))).toBeNull();
    expect(created(row(3, 1, false))).toEqual([]);
  });

  test("PBI は全部終わり when every derived PBI here is closed, not when there is none", () => {
    expect(marks(row(2, 2, false))).toEqual([["pbis-done", "PBI は全部終わり", false]]);
    expect(marks(row(0, 0, false))).toEqual([]);
    expect(marks(row(1, 1, true)).map(([k]) => k)).toEqual(["answer-left", "pbis-done"]);
  });
});
