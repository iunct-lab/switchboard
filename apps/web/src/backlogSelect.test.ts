// test-reads: apps/web/src/backlogQueue.ts
import { describe, expect, test } from "bun:test";
import type { BacklogItem, BacklogQueue } from "@switchboard/protocol";
import { pickTop } from "./backlogQueue.ts";
import { allWaiting, keepOpen, queuePlaceInput, selectedAfterFailure, rowsOf, sameRows, selectable, selectedOf, toggleSelected } from "./backlogSelect.ts";

const item = (number: number, over: Partial<BacklogItem> = {}): BacklogItem =>
  ({ workspaceId: "ws_a", workspaceName: "A", number, title: `t${number}`, type: "pbi", stage: "ready", priority: null, storyPoints: null, createdAt: "2026-11-01T00:00:00Z", ...over }) as BacklogItem;
const queue = (...items: Array<[string, number]>): BacklogQueue => ({ items: items.map(([workspaceId, number]) => ({ workspaceId, number })), ended: [] }) as unknown as BacklogQueue;
const e = (workspaceId: string, number: number) => ({ workspaceId, number });

describe("backlog selection", () => {
  test("queuePlaceInput は選んだ待ちの行をキューの今の順で先頭へ送り、他の項目を含めない", () => {
    const q = queue(["ws_a", 1], ["ws_a", 2], ["ws_a", 3]);
    const input = queuePlaceInput(q, [e("ws_a", 3), e("ws_a", 1)], "first");
    expect(input).toEqual({ place: { entries: [e("ws_a", 1), e("ws_a", 3)], at: "first" } });
    expect(Object.keys(input)).toEqual(["place"]);
  });

  test("queuePlaceInput sends a queued row as the queue holds it: an auto row keeps its mark, a row waiting for its number its local id", () => {
    const q = { items: [{ workspaceId: "ws_a", number: 1 }, { workspaceId: "ws_a", number: null, localId: "loc", auto: true }], ended: [] } as unknown as BacklogQueue;
    expect(queuePlaceInput(q, [{ workspaceId: "ws_a", number: null, localId: "loc" }], "first")).toEqual({ place: { entries: [{ workspaceId: "ws_a", number: null, localId: "loc", auto: true }], at: "first" } });
  });

  test("queuePlaceInput はキューの外の組を選んだ順で後ろに並べ、末尾への指定を渡す", () => {
    const q = queue(["ws_a", 1], ["ws_a", 2]);
    expect(queuePlaceInput(q, [e("ws_b", 9), e("ws_a", 2), e("ws_a", 7)], "last")).toEqual({ place: { entries: [e("ws_a", 2), e("ws_b", 9), e("ws_a", 7)], at: "last" } });
  });

  test("queuePlaceInput は同じ番号で workspaceId の違う組を別の組として扱う", () => {
    const q = queue(["ws_a", 1]);
    expect(queuePlaceInput(q, [e("ws_b", 1), e("ws_a", 1)], "first")).toEqual({ place: { entries: [e("ws_a", 1), e("ws_b", 1)], at: "first" } });
  });

  test("allWaiting は選んだ全部がキューの待ちの行のときだけ真（外の行・実行中の行が混ざると偽）", () => {
    const items = [item(1), item(2, { activeTaskId: "tsk" }), item(3), item(4, { workspaceId: "ws_b" })];
    const q = queue(["ws_a", 1], ["ws_a", 2], ["ws_a", 3]);
    expect(allWaiting(q, items, [e("ws_a", 3), e("ws_a", 1)])).toBe(true);
    expect(allWaiting(q, items, [e("ws_a", 3), e("ws_b", 4)])).toBe(false);
    expect(allWaiting(q, items, [e("ws_a", 3), e("ws_a", 2)])).toBe(false);
    expect(allWaiting(q, items, [])).toBe(false);
  });

  test("selectedAfterFailure は送った組を選んだ順で先に、今の選択のうち送っていない組を後に並べ、workspaceId の違う同じ番号は別に数える", () => {
    expect(selectedAfterFailure([e("ws_a", 1), e("ws_a", 2)], [e("ws_a", 3), e("ws_a", 1)])).toEqual([e("ws_a", 1), e("ws_a", 2), e("ws_a", 3)]);
    expect(selectedAfterFailure([e("ws_a", 1)], [e("ws_b", 1)])).toEqual([e("ws_a", 1), e("ws_b", 1)]);
    expect(selectedAfterFailure([e("ws_a", 1)], [])).toEqual([e("ws_a", 1)]);
  });

  test("toggleSelected は選んだ順を保ち、もう一度で外す", () => {
    let s = toggleSelected([], e("ws_a", 3));
    s = toggleSelected(s, e("ws_b", 3));
    s = toggleSelected(s, e("ws_a", 1));
    expect(s).toEqual([e("ws_a", 3), e("ws_b", 3), e("ws_a", 1)]);
    expect(toggleSelected(s, e("ws_a", 3))).toEqual([e("ws_b", 3), e("ws_a", 1)]);
  });

  test("selectedOf(pickTop(…)) は pickTop と同じ PBI を同じ順で選ぶ", () => {
    const items = [item(1, { priority: "P2" }), item(2, { priority: "P0" }), item(3, { priority: "P1" }), item(4, { type: "request", stage: "request" } as Partial<BacklogItem>)];
    const q = queue(["ws_a", 1]);
    const top = pickTop(items, q, "priority", 5, true);
    expect(top.length).toBeGreaterThan(0);
    expect(selectedOf(top)).toEqual(top.map((i) => e(i.workspaceId, i.number)));
    expect(selectedOf(top).map((x) => x.number)).toEqual([2, 3, 4]);
  });

  test("keepOpen は一覧に無い組を外す", () => {
    const items = [item(1), item(2, { workspaceId: "ws_b" })];
    const s = [e("ws_a", 1), e("ws_a", 2), e("ws_b", 2), e("ws_b", 1)];
    expect(keepOpen(s, items)).toEqual([e("ws_a", 1), e("ws_b", 2)]);
    expect(keepOpen([e("ws_a", 1)], items)).toEqual([e("ws_a", 1)]);
  });

  test("keepOpen は判断待ちになった PBI を外す", () => {
    const items = [item(1, { stage: "needs-decision" }), item(2)];
    expect(keepOpen([e("ws_a", 1), e("ws_a", 2)], items)).toEqual([e("ws_a", 2)]);
  });

  test("sameRows は同じ組が同じ順のときだけ真", () => {
    expect(sameRows([e("ws_a", 1), e("ws_a", 2)], [e("ws_a", 1), e("ws_a", 2)])).toBe(true);
    expect(sameRows([e("ws_a", 1), e("ws_a", 2)], [e("ws_a", 1)])).toBe(false);
    expect(sameRows([e("ws_a", 1), e("ws_a", 2)], [e("ws_a", 2), e("ws_a", 1)])).toBe(false);
    expect(sameRows([e("ws_a", 1)], [e("ws_b", 1)])).toBe(false);
  });

  test("selectable は判断待ちを選ばせず、要望は段が request の物だけ選ばせる", () => {
    expect(selectable(item(1))).toBe(true);
    expect(selectable(item(1, { stage: "needs-decision" }))).toBe(false);
    expect(selectable(item(1, { type: "request", stage: "request" } as Partial<BacklogItem>))).toBe(true);
    expect(selectable(item(1, { type: "request", stage: "needs-decision" } as Partial<BacklogItem>))).toBe(false);
  });

  test("rowsOf は選んだ順の行を返す", () => {
    const items = [item(1), item(2), item(3)];
    expect(rowsOf([e("ws_a", 3), e("ws_a", 9), e("ws_a", 1)], items).map((i) => i.number)).toEqual([3, 1]);
  });
});
