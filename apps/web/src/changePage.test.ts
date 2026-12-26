import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Backlog, BacklogIssueDetail } from "@switchboard/protocol";
import { ChangeView, patchLineClasses, type ChangeRead } from "./components/ChangePage.tsx";
import { Changes } from "./components/Backlog.tsx";

const H = "a".repeat(40);
const B = "b".repeat(40);

type ChangeDetail = BacklogIssueDetail["changeTasks"];
const detail = (over: Partial<BacklogIssueDetail> = {}): BacklogIssueDetail => ({
  workspaceId: "ws_1",
  issue: {
    number: 12, title: "変更の題", url: "", state: "OPEN", stateReason: null, body: "## 何を\n\n変える", labels: [], milestone: null, parent: null, subIssues: [],
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", closedAt: null,
    change: { head: "sb/8000-x", base: "main", mergeCommit: null, mergedAt: null, pr: null, reportedAt: null },
  },
  bodyRevision: "r",
  comments: [],
  fields: null,
  projectFields: [],
  fetchedAt: null,
  fetchState: "synced",
  localId: null,
  pending: 0,
  held: [],
  sync: { state: "synced", lastSuccessfulSync: null, retryAt: null, pending: 0 },
  limits: "",
  changeRefs: { head: H, base: B },
  waitingSubIssues: [],
  changeTasks: [],
  diff: { files: [], error: null },
  page: null,
  ...over,
} as BacklogIssueDetail);

const html = (read: ChangeRead | null) => renderToStaticMarkup(createElement(ChangeView, { read, onBack: () => undefined }));

test("the change's page shows its number as L<n>, its title and the body as Markdown (a heading)", () => {
  const out = html({ kind: "change", detail: detail() });
  expect(out).toContain("L12");
  expect(out).toContain("変更の題");
  expect(out).toMatch(/<h\d[^>]*>何を<\/h\d>/);
});

test("comments show newest first", () => {
  const out = html({
    kind: "change",
    detail: detail({
      comments: [
        { id: 1, body: "old comment text", createdAt: "2026-12-01T00:00:00Z", author: "x" },
        { id: 2, body: "new comment text", createdAt: "2026-12-03T00:00:00Z", author: "x" },
      ] as BacklogIssueDetail["comments"],
    }),
  });
  // the bodies are English: the heading (コメント（新しい順）) carries the same Japanese word and must not count
  expect(out.indexOf("new comment text")).toBeGreaterThan(0);
  expect(out.indexOf("new comment text")).toBeLessThan(out.indexOf("old comment text"));
});

test("a change that names Tasks shows each Task and its PBI as a link; one that names none shows no Task section", () => {
  const out = html({ kind: "change", detail: detail({ changeTasks: [{ number: 8000, title: "画面", parent: 7992 }] }) });
  expect(out).toContain('href="/backlog/ws_1/8000"');
  expect(out).toContain('href="/backlog/ws_1/7992"');
  expect(out).toContain("画面");
  expect(html({ kind: "change", detail: detail({ changeTasks: [] as ChangeDetail }) })).not.toContain("change-task");
});

test("a changed file over the fold limit starts closed; a file under it starts open", () => {
  const file = (path: string, folded: boolean) => ({ path, oldPath: null, additions: 600, deletions: 0, patch: `diff --git a/${path} b/${path}\n+x`, folded });
  const out = html({ kind: "change", detail: detail({ diff: { files: [file("big.ts", true), file("small.ts", false)], error: null } }) });
  expect(out).toMatch(/<details class="change-file" data-folded="">(?:(?!<\/details>).)*big\.ts/s);
  expect(out).not.toMatch(/<details class="change-file" open="" data-folded="">/);
  expect(out).toMatch(/<details class="change-file" open="">(?:(?!<\/details>).)*small\.ts/s);
  expect(out).toContain("500 行を超える");
});

test("a diff that cannot be read says so with its reason; a diff with no files says there are none", () => {
  expect(html({ kind: "change", detail: detail({ diff: { files: [], error: "枝 sb/8000-x がありません" } }) })).toContain("差分を読めません（枝 sb/8000-x がありません）");
  expect(html({ kind: "change", detail: detail({ diff: { files: [], error: null } }) })).toContain("変わったファイルはありません");
});

test("a patch line is coloured by its kind; the +++ and --- headers are not, a --- or +++ line inside a hunk is", () => {
  const lines = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", " context", "-removed", "+added", "--- x", "+++i;"];
  expect(patchLineClasses(lines).map(([, c]) => c)).toEqual(["dl", "dl", "dl", "dl hunk", "dl", "dl del", "dl add", "dl del", "dl add"]);
});

test("a change page that cannot be read shows the reason and the way back", () => {
  expect(html({ kind: "missing" })).toContain("見つからない: この変更は");
  expect(html({ kind: "failed", error: "通信" })).toContain("通信");
  expect(html(null)).toContain("読み込み中");
});

const change = (over: Partial<Backlog["changes"][number]>): Backlog["changes"][number] => ({
  workspaceId: "ws_1", number: 12, title: "題", state: "OPEN", head: "sb/8000-x", base: "main", mergeCommit: null, mergedAt: null,
  updatedAt: "2026-12-01T00:00:00Z", pr: null, reportedAt: null, tasks: [], ...over,
});
const CLOSED_3 = [1, 2, 3].map((n) => change({ number: n, state: "CLOSED", mergeCommit: B }));

test("the Backlog's Changes section names each change L<n> and no #<n>", () => {
  const out = renderToStaticMarkup(createElement(Changes, { changes: [change({})], onOpen: () => undefined }));
  expect(out).toContain("L12");
  expect(out).not.toContain("#12");
});

test("with no change open and three closed, the section stays and lists the three closed changes", () => {
  const out = renderToStaticMarkup(createElement(Changes, { changes: CLOSED_3, onOpen: () => undefined }));
  expect(out).toContain("backlog-changes");
  // the three closed rows are inside the fold, which starts closed
  expect(out).toMatch(/<details>(?:(?!<\/details>).)*data-change="1"(?:(?!<\/details>).)*data-change="2"(?:(?!<\/details>).)*data-change="3"/s);
  expect(out).not.toContain("<details open");
});

test("with a change open, the closed ones stay folded", () => {
  const out = renderToStaticMarkup(createElement(Changes, { changes: [...CLOSED_3, { ...CLOSED_3[0]!, number: 4, state: "OPEN" }], onOpen: () => undefined }));
  expect(out).toMatch(/<details>/);
  expect(out).not.toMatch(/<details open="">/);
});

test("with no change at all, the Changes section is not shown", () => {
  expect(renderToStaticMarkup(createElement(Changes, { changes: [], onOpen: () => undefined }))).toBe("");
});
