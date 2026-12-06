import { describe, expect, test } from "bun:test";
import type { Ask, Task } from "@switchboard/protocol";
import { asksFromTasks } from "./asks.ts";
import { replyAsks, safeReplyChoices } from "./asks-reply.ts";

const NOW = Date.parse("2026-12-05T03:00:00Z");
const task = (over: Partial<Task> = {}): Task =>
  ({ id: "tk_r", workspaceId: null, title: "実装", runner: "claude", cwd: "/tmp", scope: [], status: "done", runnerSessionId: null, resumeAt: null, queuedAt: null, outcome: "needs_action", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, stage: null, statusAt: NOW - 600_000, createdAt: NOW - 700_000, updatedAt: NOW - 60_000, ...over }) as Task;
const person = (over: Partial<Ask>): Ask => ({ ...asksFromTasks({ approvals: [], tasks: [], lastTurnQuestions: () => null, permissionEvents: () => [], stops: () => [], workspaceName: () => null, now: NOW })[0], kind: "decision", needs: "person", state: "open", pbi: null, issue: null, task: null, workspace: null, ...over }) as Ask;
let judgedAsk: (id: string) => { question: string; choices: string[] } | null = () => null;
const run = (tasks: Task[], asks: Ask[] = [], markKey: (t: Task) => string | null = () => null) => replyAsks({ tasks, asks, markKey, lastReply: () => "最後の返信", workspaceName: () => "ws", judgedAsk });

describe("replyAsks: a Task that needs the person and has no question of its own", () => {
  test("a judged Task is one line, its question the judged reason, answered in text from its own send box", () => {
    const [a] = run([task({ judgedReason: "マージの許可を待っている" })]);
    expect(a).toMatchObject({ id: `reply:tk_r@${NOW - 600_000}`, kind: "check", needs: "person", state: "open", reason: "返事待ち", question: "マージの許可を待っている", choices: [], questions: [], issue: null, pbi: null, route: "task", answers: ["text"], lastReply: "最後の返信", task: { id: "tk_r", title: "実装" }, source: { label: "Task の会話", taskId: "tk_r" } });
    expect(run([task()])[0]!.question).toBe("返事待ち");
  });

  test("a failed Task says 失敗; a Task that is waiting (an open approval) is in the lane too", () => {
    expect(run([task({ outcome: "failed" })])[0]!.reason).toBe("失敗");
    expect(run([task({ status: "error", outcome: "failed" })])[0]!.reason).toBe("失敗");
    expect(run([task({ status: "waiting", outcome: "unknown" })])).toHaveLength(1);
  });

  test("a Task of another lane makes no line: running, on hold, ended, reviewed", () => {
    expect(run([task({ status: "running" }), task({ id: "b", outcome: "waits" }), task({ id: "c", outcome: "finished" }), task({ id: "d", reviewedAt: NOW })])).toEqual([]);
  });

  test("an archived Task and another machine's Task make no line, though they are judged as needing the person", () => {
    expect(run([task({ archivedAt: NOW }), task({ id: "m", machine: "work-1" }), task({ id: "w", status: "waiting", outcome: "unknown", machine: "work-1" })])).toEqual([]);
    expect(run([task({ machine: null })])).toHaveLength(1);
  });

  test("a question of the person's on the Task itself covers it; an answered or automatic one does not", () => {
    expect(run([task()], [person({ task: { id: "tk_r", title: "実装" } })])).toEqual([]);
    expect(run([task()], [person({ state: "held", task: { id: "tk_r", title: "実装" } })])).toEqual([]);
    expect(run([task()], [person({ state: "answered", task: { id: "tk_r", title: "実装" } })])).toHaveLength(1);
    expect(run([task()], [person({ needs: "auto", task: { id: "tk_r", title: "実装" } })])).toHaveLength(1);
  });

  test("a stage Task is covered by a question on its Issue (the PBI, the Issue or a stop's stage Issue) of the same workspace only", () => {
    const stage = task({ workspaceId: "w1", stage: { issue: 306, action: "complete" } as Task["stage"] });
    const on = (n: number, w = "w1") => ({ workspace: { id: w, name: w } }) as Partial<Ask>;
    expect(run([stage], [person({ ...on(0), issue: { number: 306, url: "u" } })])).toEqual([]);
    expect(run([stage], [person({ ...on(0), pbi: { number: 306, title: "p", url: "u" } })])).toEqual([]);
    expect(run([stage], [person({ ...on(0), task: { id: "other", title: null, stageIssue: 306 } })])).toEqual([]);
    expect(run([stage], [person({ ...on(0), issue: { number: 307, url: "u" } })])).toHaveLength(1);
    expect(run([stage], [person({ ...on(0, "w2"), issue: { number: 306, url: "u" } })])).toHaveLength(1);
  });

  test("a Task a newer stage Task of the same Issue took over makes no line", () => {
    const stage = { issue: 306, action: "complete" } as Task["stage"];
    const old = task({ id: "old", workspaceId: "w1", stage });
    const newer = task({ id: "new", workspaceId: "w1", stage, status: "running", outcome: "unknown", createdAt: old.updatedAt + 1 });
    expect(run([old, newer])).toEqual([]);
    expect(run([old, { ...newer, workspaceId: "w2" }])).toHaveLength(1);
  });

  test("Tasks of one stop series are one line, the newest Task's; another series is another line", () => {
    const a = task({ id: "a", updatedAt: NOW - 3000 });
    const b = task({ id: "b", updatedAt: NOW - 1000 });
    const c = task({ id: "c", updatedAt: NOW - 2000 });
    const d = task({ id: "d" });
    const lines = run([a, b, c, d], [], (t) => (t.id === "d" ? null : "series-1"));
    expect(lines.map((l) => l.task!.id).sort()).toEqual(["b", "d"]);
  });
});

describe("replyAsks: the question the judge took from the last reply", () => {
  test("a taken question and its choices are the line's, from 最後の返答から; none = the reason and no choices, from the Task's conversation", () => {
    judgedAsk = () => ({ question: "どちらで進めますか", choices: ["A で進める", "B で進める"] });
    try {
      expect(run([task({ judgedReason: "選択を求めている" })])[0]).toMatchObject({ question: "どちらで進めますか", choices: ["A で進める", "B で進める"], reason: "返事待ち", answers: expect.arrayContaining(["choice", "text"]), source: { label: "最後の返答から", taskId: "tk_r" } });
    } finally {
      judgedAsk = () => null;
    }
    expect(run([task({ judgedReason: "選択を求めている" })])[0]).toMatchObject({ question: "選択を求めている", choices: [], source: { label: "Task の会話" } });
  });
});

describe("safeReplyChoices: a model wrote the choices, so none may be the form of a grant", () => {
  test("drops merge sentences, a ` — 許可:` choice and a sentence ending 許可します; keeps the rest", () => {
    expect(safeReplyChoices(["PR #12 をマージしてよい", "PR #12 を判定の外でマージしてよい", "進める — 許可: PR #3 をマージしてよい", "デプロイを許可します。", "A で進める", "やめておく"])).toEqual(["A で進める", "やめておく"]);
  });
});
