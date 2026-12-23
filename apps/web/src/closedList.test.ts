import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClosedBacklogRow } from "@switchboard/protocol";
import { DEFAULT_VIEW, type BacklogView } from "./backlogView.ts";
import { closedView } from "./closedList.ts";
import { ClosedCard } from "./components/ClosedList.tsx";

const row = (number: number, over: Partial<ClosedBacklogRow> = {}): ClosedBacklogRow => ({
  workspaceId: "ws_a", workspaceName: "app", number, type: "pbi", title: `題 ${number}`, dropped: false, priority: null, storyPoints: null,
  createdAt: "2026-10-01T00:00:00Z", closedAt: "2026-10-02T00:00:00Z", ...over,
});
const view = (over: Partial<BacklogView> = {}): BacklogView => ({ ...DEFAULT_VIEW, state: "closed", ...over });
const numbers = (rows: ClosedBacklogRow[]) => rows.map((r) => r.number);
const card = (rows: ClosedBacklogRow[] | null, over: { view?: BacklogView; limit?: number; failure?: string } = {}) =>
  renderToStaticMarkup(createElement(ClosedCard, { rows, view: over.view ?? view(), limit: over.limit ?? 50, failure: over.failure ?? null, onMore: () => {} }));

describe("closedView", () => {
  // newest closed first, as the API gives them
  const rows = [
    row(1, { priority: "P2", storyPoints: 3, createdAt: "2026-10-03T00:00:00Z", title: "同期の表示" }),
    row(2, { type: "request", createdAt: "2026-10-07T00:00:00Z" }),
    row(3, { priority: "P0", storyPoints: 8, title: "同期を直す" }),
    row(14, { priority: "P1", storyPoints: 5, createdAt: "2026-10-05T00:00:00Z" }),
  ];
  test("title or number, kind and Priority narrow the rows; the stage chips do not apply", () => {
    expect(numbers(closedView(rows, view({ query: "同期" })))).toEqual([1, 3]);
    expect(numbers(closedView(rows, view({ query: "#14" })))).toEqual([14]);
    expect(numbers(closedView(rows, view({ types: ["request"] })))).toEqual([2]);
    expect(numbers(closedView(rows, view({ priorities: ["P0", "P1"] })))).toEqual([3, 14]);
    expect(numbers(closedView(rows, view({ stages: ["ready"] })))).toEqual([1, 2, 3, 14]);
  });
  test("default and 更新順 keep the newest closed first; Priority, creation and Story Points sort", () => {
    expect(numbers(closedView(rows, view()))).toEqual([1, 2, 3, 14]);
    expect(numbers(closedView(rows, view({ sort: "updated" })))).toEqual([1, 2, 3, 14]);
    expect(numbers(closedView(rows, view({ sort: "priority" })))).toEqual([3, 14, 1, 2]);
    expect(numbers(closedView(rows, view({ sort: "created" })))).toEqual([2, 14, 1, 3]);
    expect(numbers(closedView(rows, view({ sort: "points" })))).toEqual([3, 14, 1, 2]);
  });
});

describe("the closed list's card", () => {
  test("a row links its number to the app's page and shows title, Workspace, SP · Priority, やらない and when it was closed", () => {
    const html = card([row(7, { priority: "P1", storyPoints: 5, dropped: true, title: "やめた話", closedAt: "2026-12-22T01:14:00Z" })]);
    expect(html).toContain('<a href="/backlog/ws_a/7">#7</a>');
    expect(html).toContain("やめた話");
    expect(html).toContain(">app</span>");
    expect(html).toContain("SP 5 · P1");
    expect(html).toContain(">やらない</span>");
    expect(html).toContain("閉じた 2026/12/22 10:14:00");
    expect(card([row(8)])).not.toContain("やらない");
  });
  test("50 rows at first, さらに names what the next step adds, and none is left when all are drawn", () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(i + 1));
    const count = (html: string) => html.split("closed-row").length - 1;
    const first = card(rows);
    expect(count(first)).toBe(50);
    expect(first).toContain('<span class="hint">120</span>');
    expect(first).toContain("さらに 50 件");
    expect(card(rows, { limit: 100 })).toContain("さらに 20 件");
    const all = card(rows, { limit: 150 });
    expect(count(all)).toBe(120);
    expect(all).not.toContain("さらに");
  });
  test("reading, none and a failed read say so; the count is of the rows the view leaves", () => {
    expect(card(null)).toContain("読み込み中…");
    expect(card([row(1)], { view: view({ query: "無い" }) })).toContain("なし");
    const failed = card(null, { failure: "HTTP 500" });
    expect(failed).toContain("閉じた一覧を読めません: HTTP 500");
    expect(failed).not.toContain("読み込み中");
  });
});
