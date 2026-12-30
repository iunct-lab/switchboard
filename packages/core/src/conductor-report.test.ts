import { describe, expect, test } from "bun:test";
import { endedBefore, leftOf, reportOf, reportsDue, workedByOf, type EndedBefore, type ReportInput, type ReportIssue } from "./conductor-report.ts";

const body = (criteria: string, result = "") => `## ユーザーストーリー\n\n話\n\n## 到達点 / 受け入れ条件\n\n${criteria}\n\n## スコープ外\n\n- なし\n${result}`;
const CHECKED = "- [x] 1. 一覧に出る（検証: API テスト） — 確認: job#12";
const input = (over: Partial<ReportInput> & { body?: string } = {}): ReportInput => ({
  workspace: { id: "ws_1", name: "app" }, id: "I_7",
  issue: { number: 7, title: "PBI: 一覧に出る", url: "https://example.com/7", body: over.body ?? body(CHECKED, "\n## 結果\n\n- 条件 1: 済み\n- 残したもの: なし\n") },
  state: "closed", endedAt: 100, closedTasks: ["I_8"],
  children: [{ title: "Task: core — 作る", pulls: [{ number: 9, state: "MERGED" }, { number: 10, state: "CLOSED" }], changes: [{ number: 2, state: "CLOSED", merged: true }, { number: 3, state: "CLOSED", merged: false }] }],
  artifacts: [], jobs: [], stageTasks: [], ...over,
});

describe("reportOf", () => {
  test("the four parts come from the records: merged pull requests alone, the criteria without how they are checked", () => {
    expect(reportOf(input())).toEqual({
      t: "conduct.report", workspaceId: "ws_1", workspaceName: "app", pbi: { id: "I_7", number: 7, title: "一覧に出る", url: "https://example.com/7" }, state: "closed", endedAt: 100, tasks: ["I_8"], workedBy: [],
      changed: [{ title: "core — 作る", pulls: [9], changes: [2] }],
      checked: { done: 1, total: 1, items: [{ text: "1. 一覧に出る", ok: true }] },
      look: [], artifacts: [], hasResult: true,
    });
  });

  test("no result section, and no pull request: said as empty, the rest stays", () => {
    const r = reportOf(input({ body: body(CHECKED), children: [{ title: "Task: 文書", pulls: [], changes: [] }] }));
    expect(r).toMatchObject({ hasResult: false, look: [], changed: [{ title: "文書", pulls: [], changes: [] }], checked: { done: 1, total: 1 } });
  });

  test("an unchecked criterion is something to look at, by who checks it", () => {
    const r = reportOf(input({ body: body(`${CHECKED}\n- [ ] 2. 続く（検証: テスト）\n- [ ] 3. 画面で読める（マージの後: 画面）\n- [ ] 4. 足りる（利用者確認: 3 日使う）`, "\n## 結果\n\n- 残したもの: #30（狭い幅）\n") }));
    expect(r.checked).toMatchObject({ done: 1, total: 4 });
    expect(r.look).toEqual([{ kind: "unchecked", text: "2. 続く" }, { kind: "after-merge", text: "3. 画面で読める" }, { kind: "confirm", text: "4. 足りる" }, { kind: "left", text: "#30（狭い幅）" }]);
  });

  test("a long PBI is cut, and says so", () => {
    const r = reportOf(input({
      body: body(Array.from({ length: 25 }, (_, i) => `- [ ] ${i + 1}. ${"長".repeat(300)}`).join("\n")),
      children: Array.from({ length: 23 }, (_, i) => ({ title: `Task: ${i}`, pulls: [{ number: 100 + i, state: "MERGED" as const }], changes: [] })),
      artifacts: Array.from({ length: 7 }, (_, i) => ({ id: `a${i}`, taskId: "t", title: `${i}`, kind: i === 6 ? ("url" as const) : ("file" as const), source: `https://example.com/${i}`, createdAt: i })),
    }));
    expect(r.checked.total).toBe(25);
    expect(r.checked.items).toHaveLength(21);
    expect(r.checked.items[20]).toEqual({ text: "ほか 5 件", ok: false });
    expect([...r.checked.items[0]!.text]).toHaveLength(201);
    expect(r.look.at(-1)).toEqual({ kind: "unchecked", text: "ほか 5 件" });
    expect(r.changed.at(-1)).toEqual({ title: "ほか 3 件", pulls: [120, 121, 122], changes: [] });
    expect(r.artifacts.map((a) => a.id)).toEqual(["a6", "a5", "a4", "a3", "a2"]);
    expect(r.artifacts.slice(0, 2).map((a) => a.url)).toEqual(["https://example.com/6", null]);
  });
});

describe("workedByOf", () => {
  const job = (id: number, taskId: string, pr: number, kind: "local-ci" | "gate" | "review" = "gate") => ({ id, taskId, pr, kind });

  test("the Tasks of the merged pull requests come first, the newest pull request first, then the newest Task of each stage, each once", () => {
    const worked = workedByOf({
      pulls: [9, 11],
      jobs: [job(1, "made-9", 9, "local-ci"), job(2, "both", 9), job(3, "both", 11, "local-ci"), job(4, "reviewer", 11, "review"), job(5, "open-pr", 12), job(6, "made-9", 9)],
      // newest first
      stageTasks: [{ id: "close-new", action: "close" }, { id: "both", action: "complete" }, { id: "close-old", action: "close" }, { id: "complete-old", action: "complete" }, { id: "split", action: "to-tasks" }, { id: "none", action: null }],
    });
    expect(worked).toEqual([
      { taskId: "both", pull: 11, action: null },
      { taskId: "made-9", pull: 9, action: null },
      { taskId: "close-new", pull: null, action: "close" },
      { taskId: "split", pull: null, action: "to-tasks" },
    ]);
  });

  test("six at most, and none when nothing is recorded", () => {
    const many = workedByOf({ pulls: [1, 2, 3, 4, 5], jobs: [1, 2, 3, 4, 5].map((n) => job(n, `t${n}`, n)), stageTasks: [{ id: "a", action: "complete" }, { id: "b", action: "close" }] });
    expect(many.map((w) => w.taskId)).toEqual(["t5", "t4", "t3", "t2", "t1", "a"]);
    expect(workedByOf({ pulls: [], jobs: [], stageTasks: [] })).toEqual([]);
  });
});

describe("leftOf", () => {
  const left = (lines: string) => leftOf(`## 結果\n\n${lines}\n`);
  test.each([
    ["- 残したもの: なし", null],
    ["- 残したもの: なし。", null],
    ["- **残したもの**: なし", null],
    ["- 残したもの: なし。点は次の週報で見る", "なし。点は次の週報で見る"],
    ["- 残したもの（Issue にはしていない）: 狭い幅", "（Issue にはしていない）: 狭い幅"],
    ["- 残したもの / 未確認: 実ランナーでの確認", "/ 未確認: 実ランナーでの確認"],
    ["- レビュー・残したものは 2 日前の `## 結果` のコメント: 済み", null],
    ["- 残したもの:\n  - #1\n  - #2\n- 次の行", "- #1 - #2"],
    ["### 残したもの\n\n- #1\n\n### ほか\n- x", "- #1"],
    ["- 検証: 済み", null],
  ])("%s", (lines, want) => expect(left(lines)).toBe(want));

  test("only the result section is read, and not a quoted one", () => {
    expect(leftOf("## 背景\n\n- 残したもの: 前の PBI の話\n")).toBeNull();
    expect(leftOf("```\n## 結果\n- 残したもの: 例\n```\n\n## 結果\n\n- 残したもの: #5\n")).toBe("#5");
  });
});

describe("reportsDue", () => {
  const pbi = (over: Partial<ReportIssue> & { state?: "OPEN" | "CLOSED"; stateReason?: "NOT_PLANNED" | "DUPLICATE" | null; labels?: string[]; text?: string } = {}): ReportIssue => ({
    id: "I_7", madeHere: false,
    issue: { number: 7, state: over.state ?? "CLOSED", stateReason: over.stateReason ?? null, labels: over.labels ?? ["type:pbi"], body: over.text ?? body(CHECKED) },
    tasks: { total: 1, done: 1 }, closedTasks: ["t8"], closedAt: (over.state ?? "CLOSED") === "CLOSED" ? 100 : null, doneAt: 90, status: () => "In review", ...over,
  });
  const due = (issues: ReportIssue[], over: { reported?: Array<[string, string[]]>; ended?: EndedBefore[]; since?: number } = {}) =>
    reportsDue({ issues, reported: new Map(over.reported), ended: over.ended ?? [], since: over.since ?? 50 }).map((d) => [d.pbi.issue.number, d.state, d.endedAt]);
  const AFTER = body(`${CHECKED}\n- [ ] 2. 読める（マージの後: 画面）`);

  test("closed as done, or being checked with its result written", () => {
    expect(due([pbi()])).toEqual([[7, "closed", 100]]);
    expect(due([pbi({ state: "OPEN", text: AFTER })])).toEqual([[7, "checking", 90]]);
    expect(due([pbi({ state: "OPEN", text: AFTER, status: () => "In progress" })])).toEqual([]);
    expect(due([pbi({ state: "OPEN", text: AFTER, tasks: { total: 2, done: 1 } })])).toEqual([]);
    expect(due([pbi({ state: "OPEN", text: body(`${CHECKED}\n- [ ] 2. 足りる（利用者確認: 使う）`) })])).toEqual([]);
    expect(due([pbi({ stateReason: "NOT_PLANNED" }), pbi({ stateReason: "DUPLICATE" }), pbi({ labels: ["type:request"] })])).toEqual([]);
  });

  test("not one that had ended before the first look: GitHub's by its closing time, one made here and one being checked by what was noted then", () => {
    expect(due([pbi()], { since: 101 })).toEqual([]);
    const here = pbi({ madeHere: true });
    const checking = pbi({ id: "I_9", state: "OPEN", text: AFTER });
    const ended = endedBefore([pbi({ id: "I_1" }), here, checking]);
    expect(ended).toEqual([{ id: "I_7", state: "closed", tasks: ["t8"] }, { id: "I_9", state: "checking", tasks: ["t8"] }]);
    // GitHub dates the close at the time it was given the Issue
    expect(due([pbi({ madeHere: true, closedAt: 9_000 }), checking], { ended })).toEqual([]);
    expect(due([here], { since: 101 })).toEqual([[7, "closed", 100]]);
    // its Tasks closed long before, its result written now
    expect(due([checking], { since: 101 })).toEqual([[7, "checking", 90]]);
    expect(due([pbi({ madeHere: true, closedTasks: ["t8", "t11"] })], { ended })).toEqual([[7, "closed", 100]]);
    // one being checked then that closes now
    expect(due([pbi({ id: "I_9" })], { ended })).toEqual([[7, "closed", 100]]);
  });

  test("once: again only after another Task is closed, whatever its times became", () => {
    expect(due([pbi({ closedAt: 9_000, doneAt: 8_000 })], { reported: [["I_7", ["t8"]]] })).toEqual([]);
    expect(due([pbi({ closedTasks: ["t8", "t11"] })], { reported: [["I_7", ["t8"]]] })).toEqual([[7, "closed", 100]]);
  });

  test("in the order they ended", () => {
    const at = (number: number, closedAt: number) => { const p = pbi({ id: `I_${number}`, closedAt }); return { ...p, issue: { ...p.issue, number } }; };
    expect(due([at(3, 300), at(1, 100), at(2, 200)]).map((d) => d[0])).toEqual([1, 2, 3]);
  });
});
