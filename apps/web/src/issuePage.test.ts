import { expect, test } from "bun:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BacklogIssueDetail, BacklogIssuePage, BacklogItem, FlowOutlier } from "@switchboard/protocol";
import { issuePageSections, outlierOf } from "./issuePage.ts";
import { IssueView, type IssueRead } from "./components/IssuePage.tsx";
import { ChildTasks } from "./components/ChildTasks.tsx";

const SCRIPT = "<script>alert(1)</script>";
const IMG = "<img src=x onerror=alert(1)>";

const detail = (over: Partial<BacklogIssueDetail["issue"]> = {}, comments: BacklogIssueDetail["comments"] = []): BacklogIssueDetail => ({
  workspaceId: "ws_1",
  issue: { number: 7, title: "題", url: "https://github.com/o/r/issues/7", state: "OPEN", stateReason: null, body: "本文", labels: ["type:pbi", "P1"], milestone: null, parent: null, subIssues: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", closedAt: null, ...over },
  bodyRevision: "r",
  comments,
  fields: { Status: "In progress", Priority: "P1", "Story Points": 5 },
  projectFields: [],
  fetchedAt: Date.parse("2026-12-08T02:25:00Z"),
  fetchState: "synced",
  localId: null,
  pending: 0,
  held: [],
  sync: { state: "synced", lastSuccessfulSync: null, retryAt: null, pending: 0 },
  limits: "",
  changeRefs: null,
  waitingSubIssues: [],
  page: null,
}) as BacklogIssueDetail;

const html = (read: IssueRead | null) => renderToStaticMarkup(createElement(IssueView, { read, onBack: () => undefined }));
const comment = (id: string, body: string, createdAt: string) => ({ id, issue: 7, body, createdAt, seq: null });

test("HTML and scripts in the body and in comments are text: no script or img element is made, the characters stay", () => {
  const out = html({ kind: "issue", detail: detail({ body: `前\n\n${SCRIPT}\n\n${IMG}` }, [comment("1", `${SCRIPT} ${IMG}`, "2026-12-02T00:00:00Z")]) });
  expect(out).not.toMatch(/<(script|img)\b/i);
  expect(out).not.toMatch(/<[^>]*\sonerror=/i);
  expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
  // both the body's and the comment's copy are there
  expect(out.split("&lt;script&gt;").length - 1).toBe(2);
});

test("the head names the Issue: number, title, type, Status, Priority, points, the time read and a link out; the labels and the comments newest first", () => {
  const out = html({ kind: "issue", detail: detail({ labels: ["type:pbi", "flow-improvement"] }, [comment("a", "古い", "2026-12-01T00:00:00Z"), comment("b", "新しい", "2026-12-03T00:00:00Z")]) });
  expect(out).toContain("#7");
  expect(out).toContain("題");
  expect(out).toContain(">pbi<");
  expect(out).toContain("In progress");
  expect(out).toContain("P1");
  expect(out).toContain("5 SP");
  expect(out).toContain("最終取得 12/8 11:25");
  expect(out).toContain('href="https://github.com/o/r/issues/7"');
  expect(out).toContain('target="_blank"');
  expect(out).toContain(">flow-improvement<");
  expect(out.indexOf("新しい")).toBeLessThan(out.indexOf("古い"));
});

test("an Issue kept here (no URL) has no link out; a 404 says it is not found and keeps the way back", () => {
  expect(html({ kind: "issue", detail: detail({ url: "" }) })).not.toContain("GitHub で開く");
  expect(html({ kind: "issue", detail: detail() })).toContain("GitHub で開く");
  const missing = html({ kind: "missing" });
  expect(missing).toContain("見つからない");
  expect(missing).toContain("← Backlog");
  expect(missing).not.toContain("本文");
});

const withPage = (page: BacklogIssueDetail["page"]): BacklogIssueDetail => ({ ...detail(), page });
const PAGE: BacklogIssueDetail["page"] = {
  stageTasks: [
    { id: "task_a", title: "実装 #7", status: "done", action: "complete", createdAt: 2, runMs: 7 * 60_000, openSince: null },
    { id: "task_b", title: "確認 #7", status: "waiting", action: "check", createdAt: 1, runMs: 0, openSince: null },
  ],
  children: [
    { number: 11, title: "一つ目", state: "OPEN", status: "In progress", pulls: [], changes: [] },
    { number: 12, title: "二つ目", state: "OPEN", status: "Backlog", pulls: [], changes: [] },
    { number: 13, title: "三つ目", state: "CLOSED", status: "Done", pulls: [], changes: [] },
  ],
  pulls: [],
  judgement: null,
  changes: [],
};
// the fields of a list row that the state reads; the rest is not looked at
const row = (over: Partial<BacklogItem>): BacklogItem => ({ number: 7, workspaceId: "ws_1", stage: "in-progress", decision: null, waits: [], waitsAt: null, activeTaskId: null, lastTask: null, replyWaiting: false, tasks: { total: 3, done: 1, doneAt: null }, prereqs: [], ...over }) as unknown as BacklogItem;

test("sections: the stage Tasks and children of the page, and the state in the list row's words", () => {
  const s = issuePageSections(withPage(PAGE), row({ activeTaskId: "task_b" }));
  expect(s.stageTasks).toEqual([{ id: "task_a", label: "実装 #7", status: "完了", time: "7 分" }, { id: "task_b", label: "確認 #7", status: "承認待ち", time: "" }]);
  expect(s.children.map((c) => [c.number, c.status])).toEqual([[11, "In progress"], [12, "Backlog"], [13, "Done"]]);
  expect(s.state).toEqual(["実装中", "動いている"]);
  const waiting = issuePageSections(withPage(PAGE), row({ stage: "ready", waitsAt: "2026-12-01T00:00:00Z", waits: [{ kind: "pr", number: 9, state: "pending", reason: "overlap" }] as BacklogItem["waits"] }));
  expect(waiting.state[0]).toBe("Ready");
  expect(waiting.state[1]).toContain("待ち: PR #9（");
  const asks = issuePageSections(withPage(PAGE), row({ stage: "needs-decision", decision: { body: "## 判断待ち\n**問い**: どちらにするか\n**選択肢**:\n- A", at: "x", issue: 7 } }));
  expect(asks.state).toEqual(["判断待ち", "どちらにするか"]);
});

test("sections: no row yet is loading; a list that could not be read says so; no row in the list says closed or not listed; no page is empty tables", () => {
  expect(issuePageSections(withPage(PAGE), undefined).state).toEqual(["読み込み中…"]);
  expect(issuePageSections(withPage(PAGE), null).state).toEqual(["一覧に無い"]);
  expect(issuePageSections(withPage(PAGE), "failed").state).toEqual(["一覧を読めなかった"]);
  expect(issuePageSections({ ...withPage(PAGE), issue: { ...detail().issue, state: "CLOSED" } }, null).state).toEqual(["閉じている"]);
  const empty = issuePageSections(withPage({ stageTasks: [], children: [] }), null);
  expect([empty.stageTasks, empty.children]).toEqual([[], []]);
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: withPage({ stageTasks: [], children: [] }) }, row: null, onBack: () => undefined }));
  expect(out.split("なし").length - 1).toBe(2);
});

/** The elements of a rendered tree that have an onClick and the text under them (IssueView has no hooks, so calling it gives its tree). */
function clickables(node: ReactNode, found: Array<{ text: string; click: () => void }> = []) {
  const text = (n: ReactNode): string => (Array.isArray(n) ? n.map(text).join("") : isValidElement(n) ? text((n.props as { children?: ReactNode }).children) : typeof n === "string" || typeof n === "number" ? String(n) : "");
  const walk = (n: ReactNode): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const p = n.props as { onClick?: () => void; children?: ReactNode };
    if (p.onClick) found.push({ text: text(p.children), click: p.onClick });
    walk(p.children);
  };
  walk(node);
  return found;
}

test("sections: a stage Task row opens that Task, a child's number opens that Issue in the same workspace", () => {
  const calls: string[] = [];
  const tree = (IssueView as unknown as (p: Parameters<typeof IssueView>[0]) => ReactElement)({
    read: { kind: "issue", detail: withPage(PAGE) },
    row: null,
    onBack: () => undefined,
    onOpenTask: (id) => calls.push(`task:${id}`),
    onOpenIssue: (ws, n) => calls.push(`issue:${ws}:${n}`),
  });
  const buttons = clickables(tree);
  buttons.find((b) => b.text.startsWith("確認 #7"))!.click();
  expect(calls).toEqual(["task:task_b"]);
  // a child's number is a link to its page in the app (IssueLink; the App's OpenIssue handles a plain click)
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: withPage(PAGE) }, row: null, onBack: () => undefined }));
  expect(out).toContain('<a class="issue-num-link" href="/backlog/ws_1/12">#12</a>');
});

const MIN = 60_000;
const est = (over: Partial<Extract<NonNullable<BacklogItem["estimate"]>, { kind: "range" }>>): NonNullable<BacklogItem["estimate"]> => ({ kind: "range", p25: 55 * MIN, p50: 85 * MIN, p75: 126 * MIN, basis: "tasks", taskCount: 3, perTaskP50: 28 * MIN, count: 215, days: 45, elapsed: null, ...over }) as NonNullable<BacklogItem["estimate"]>;

test("PBI page with an estimate: the fact line has 見込み, the state has the basis line, a stage Task has its run time", () => {
  const withEstimate = row({ stage: "ready", storyPoints: 5, estimate: est({}) });
  const s = issuePageSections(withPage(PAGE), withEstimate, 0);
  expect(s.estimate).toBe("見込み 約 85 分");
  expect(s.state.at(-1)).toBe("実装の見込み: 約 85 分（55 分〜2.1 時間） — Task 3 件 × 1 件あたり約 28 分。直近 45 日の 215 件から");
  expect(s.stageTasks[0]?.time).toBe("7 分");
});

test("PBI page with no estimate (fewer closed PBIs than the minimum): no fact, the state says 見込みなし and the count", () => {
  const few = row({ stage: "ready", storyPoints: 5, estimate: { kind: "none", reason: "few", count: 4, days: 45, elapsed: null } as NonNullable<BacklogItem["estimate"]> });
  const s = issuePageSections(withPage(PAGE), few, 0);
  expect(s.estimate).toBeNull();
  expect(s.state.at(-1)).toBe("実装の見込みなし — SP 5 の実績が 4 件");
});

test("PBI page before the Task split (no child Issues): the basis is the SP's own actuals", () => {
  const noTasks = row({ stage: "ready", storyPoints: 5, estimate: est({ basis: "points", taskCount: 0, perTaskP50: null }) });
  const s = issuePageSections(withPage({ stageTasks: [], children: [] }), noTasks, 0);
  expect(s.estimate).toBe("見込み 約 85 分");
  expect(s.state.at(-1)).toBe("実装の見込み: 約 85 分（55 分〜2.1 時間） — SP 5 の実績から。直近 45 日の 215 件から");
});

// the judgement of a closed PBI (the page's 状態 line): the same judgement as the flow's outliers, read from the page
const JUDGED = (over: Partial<Extract<NonNullable<BacklogIssuePage["judgement"]>, { kind: "judged" }>>): NonNullable<BacklogIssuePage["judgement"]> => ({ kind: "judged", implementMs: 48 * MIN, p25: 28 * MIN, p50: 44 * MIN, p75: 68 * MIN, ratio: 1.1, outlier: false, count: 163, days: 45, ...over }) as NonNullable<BacklogIssuePage["judgement"]>;
const closedWith = (judgement: BacklogIssuePage["judgement"]) => withPage({ stageTasks: [], children: [], judgement });
const OUTLIER: FlowOutlier = {
  repo: "o/r", workspaceId: "ws_1", number: 7, title: "題", storyPoints: 5, closedAt: "2026-12-05T00:00:00Z",
  judgement: JUDGED({ implementMs: 144 * MIN, ratio: 3.3, outlier: true }),
  diffs: [
    { key: "taskIssues", value: 4, median: 2 },
    { key: "prs", value: 4, median: 2 },
    { key: "reviews", value: 11, median: 4 },
    { key: "implementLaunches", value: 2, median: 1 },
    { key: "userWaits", value: 1, median: 0 },
  ],
};

test("PBI page of a closed PBI inside the range: the judgement line has the implementation time, the estimate's range and the ratio, no outlier mark", () => {
  const s = issuePageSections(closedWith(JUDGED({})), row({ stage: "in-progress" }), 0, null);
  expect(s.judgement).toEqual({ outlier: false, line: "実装 48 分 · 見込み 約 44 分（28 分〜68 分） · 1.1 倍", diffs: null });
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: closedWith(JUDGED({})) }, row: null, onBack: () => undefined }));
  expect(out).toContain("1.1 倍");
  expect(out).not.toContain('class="warn"');
});

test("PBI page of an outlier: the mark is the warn colour, and the line tells the counts against the same SP's median", () => {
  const s = issuePageSections(closedWith(OUTLIER.judgement), row({ stage: "in-progress" }), 0, OUTLIER);
  expect(s.judgement).toEqual({
    outlier: true,
    line: "実装 2.4 時間 · 見込み 約 44 分（28 分〜68 分） · 3.3 倍",
    diffs: "同じ SP の中央値と比べて: Task 4（2） · PR 4（2） · レビュー 11（4） · 実装の起動 2（1） · 返事待ち 1（0）",
  });
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: closedWith(OUTLIER.judgement) }, row: null, outlier: OUTLIER, onBack: () => undefined }));
  expect(out).toContain('<span class="warn">外れ</span>');
  expect(out).toContain("同じ SP の中央値と比べて");
});

test("PBI page of an outlier the flow does not hold (unread or not listed): the mark and the line stay, the difference line is left out", () => {
  const s = issuePageSections(closedWith(OUTLIER.judgement), row({ stage: "in-progress" }), 0, null);
  expect(s.judgement).toMatchObject({ outlier: true, diffs: null });
});

test("PBI page of a closed PBI with no judgement: each reason is one line; none of the four is judged", () => {
  const line = (judgement: BacklogIssuePage["judgement"]) => issuePageSections(closedWith(judgement), row({ stage: "in-progress" }), 0, null).judgement;
  expect(line({ kind: "none", reason: "bundle", count: 9, days: 45 })).toEqual({ outlier: false, line: "実装の判定なし — 束の工程で進んだので判定しない", diffs: null });
  expect(line({ kind: "none", reason: "no-points", count: 0, days: 45 })).toEqual({ outlier: false, line: "実装の判定なし — SP が無い", diffs: null });
  expect(line({ kind: "none", reason: "no-actual", count: 3, days: 45 })).toEqual({ outlier: false, line: "実装の判定なし — 実装の工程の Task が無い", diffs: null });
  expect(line({ kind: "none", reason: "few", count: 4, days: 45 })).toEqual({ outlier: false, line: "実装の判定なし — SP 5 の実績が 4 件", diffs: null });
  // a PBI that is not closed has no judgement: no line
  expect(issuePageSections(withPage(PAGE), row({ stage: "in-progress" }), 0, OUTLIER).judgement).toBeNull();
});

test("the flow's record of an outlier's page: found through any workspace of the repository (the flow names the first one), not another repository's same number", () => {
  const of = (repo: string, workspaceId: string, number: number) => ({ ...OUTLIER, repo, workspaceId, number });
  const view = { outliers: [of("acme/other", "ws_other", 12), of("Acme/App", "ws_first", 12)] };
  // the page's own workspace is the one the flow names
  expect(outlierOf(view, "ws_first", 12, "https://github.com/acme/app/issues/12")?.repo).toBe("Acme/App");
  // a second workspace of the same repository: the Issue's URL names the repository
  expect(outlierOf(view, "ws_second", 12, "https://github.com/acme/app/issues/12")?.repo).toBe("Acme/App");
  expect(outlierOf(view, "ws_second", 12, "https://github.com/acme/app-two/issues/12")).toBeNull();
  expect(outlierOf(view, "ws_second", 13, "https://github.com/acme/app/issues/13")).toBeNull();
});

test("a Task's page links up to its parent PBI in the app and lists its own PRs on GitHub; a PBI with no parent has no such line", () => {
  const task = { ...detail({ number: 12, url: "https://github.com/o/r/issues/12", labels: ["type:task"], parent: 7 }), page: { ...PAGE!, children: [], pulls: [{ number: 40, state: "MERGED" as const }] } };
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: task }, row: null, onBack: () => undefined }));
  expect(out).toContain('<a class="issue-parent" href="/backlog/ws_1/7">親: #7</a>');
  expect(out).toContain('href="https://github.com/o/r/pull/40"');
  expect(out).toContain("PR #40 · マージ済み");
  const pbi = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: withPage(PAGE) }, row: null, onBack: () => undefined }));
  expect(pbi).not.toContain("issue-up");
  expect(pbi).not.toContain("親: #");
});

// a Task's or a PBI's page with local changes (`page.changes`, and a child's `changes`): the rows `L<n>` and their state
const CHANGE = (number: number, state: "OPEN" | "CLOSED", merged: boolean) => ({ number, state, merged });
const withChanges = (changes: BacklogIssuePage["changes"], children: BacklogIssuePage["children"] = PAGE!.children) =>
  withPage({ stageTasks: [], children, pulls: [], judgement: null, changes });

test("sections: a Task's changes are the page's rows, `L<n>` with the state's word; none when there are none", () => {
  const s = issuePageSections(withChanges([CHANGE(12, "OPEN", false), CHANGE(9, "CLOSED", true), CHANGE(8, "CLOSED", false)]), null);
  expect(s.changes).toEqual([
    { number: 12, state: "開いている" },
    { number: 9, state: "マージ済み" },
    { number: 8, state: "閉じた" },
  ]);
  expect(issuePageSections(withPage(PAGE), null).changes).toEqual([]);
});

test("a Task's page lists its change under the state as `L<n>` and the state; a click opens that change in the same workspace; no change, no row", () => {
  const calls: string[] = [];
  const tree = (IssueView as unknown as (p: Parameters<typeof IssueView>[0]) => ReactElement)({
    read: { kind: "issue", detail: withChanges([CHANGE(12, "OPEN", false)]) },
    row: null,
    onBack: () => undefined,
    onOpenChange: (ws, n) => calls.push(`change:${ws}:${n}`),
  });
  clickables(tree).find((b) => b.text.startsWith("L12"))!.click();
  expect(calls).toEqual(["change:ws_1:12"]);
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: withChanges([CHANGE(12, "OPEN", false)]) }, row: null, onBack: () => undefined, onOpenChange: () => undefined }));
  expect(out).toContain('data-change="12"');
  expect(out).toContain("L12");
  expect(out).toContain("開いている");
  const none = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: withChanges([]) }, row: null, onBack: () => undefined, onOpenChange: () => undefined }));
  expect(none).not.toContain("data-change");
});

test("a PBI's child row lists the child's changes as `L<n>` and the state, and a click opens the change; a child with no change has no such row", () => {
  const children = [{ ...PAGE!.children[0]!, changes: [CHANGE(12, "CLOSED", true)] }, PAGE!.children[1]!];
  const calls: string[] = [];
  const tree = (ChildTasks as unknown as (p: Parameters<typeof ChildTasks>[0]) => ReactElement)({ workspaceId: "ws_1", pbiUrl: "https://github.com/o/r/issues/7", children, onOpenChange: (ws, n) => calls.push(`change:${ws}:${n}`) });
  clickables(tree).find((b) => b.text.startsWith("L12"))!.click();
  expect(calls).toEqual(["change:ws_1:12"]);
  const out = renderToStaticMarkup(createElement(ChildTasks, { workspaceId: "ws_1", pbiUrl: "https://github.com/o/r/issues/7", children, onOpenChange: () => undefined }));
  expect(out.split('data-change="').length - 1).toBe(1);
  expect(out).toContain("マージ済み");
  // the Backlog's opened row has no change link: without a handler the child's changes are not shown
  const plain = renderToStaticMarkup(createElement(ChildTasks, { workspaceId: "ws_1", pbiUrl: "https://github.com/o/r/issues/7", children }));
  expect(plain).not.toContain("data-change");
});

test("a PBI's page passes its change handler to the child rows: a child's change shows as `L<n>` on the page", () => {
  const children = [{ ...PAGE!.children[0]!, changes: [CHANGE(12, "OPEN", false)] }];
  const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: withChanges([], children) }, row: null, onBack: () => undefined, onOpenChange: () => undefined }));
  expect(out).toContain('class="ghost link child-task-change" data-change="12"');
});

test("a request's, a Task's and a closed PBI's page have the folded 編集, and the comment field under the comments heading", () => {
  const issues: Array<Partial<BacklogIssueDetail["issue"]>> = [{ labels: ["type:request"] }, { labels: ["type:task"], parent: 6 }, { labels: ["type:pbi"], state: "CLOSED" }];
  for (const issue of issues) {
    const out = renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: detail(issue) }, row: null, onBack: () => undefined }));
    expect(out).toContain("<summary>編集</summary>");
    expect(out.slice(out.indexOf(">コメント（新しい順）</h3>"))).toContain("<textarea");
  }
});

test("the answer field is on the page only while the row has a question: the whole question, not folded", () => {
  const page = (r: BacklogItem | null) => renderToStaticMarkup(createElement(IssueView, { read: { kind: "issue", detail: detail() }, row: r, onBack: () => undefined }));
  const asked = page(row({ stage: "needs-decision", url: "https://github.com/o/r/issues/7", decision: { body: "## 判断待ち\n**問い**: どちらにするか\n**選択肢**:\n- 一つ目の案", at: "2026-12-01T00:00:00Z", issue: 7 } }));
  expect(asked).toContain("一つ目の案");
  expect(asked).toContain(">回答する</button>");
  expect(asked).not.toContain('<details class="decision');
  for (const r of [row({ stage: "ready" }), null]) expect(page(r)).not.toContain(">回答する</button>");
});
