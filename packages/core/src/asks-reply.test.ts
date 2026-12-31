import { describe, expect, test } from "bun:test";
import type { Ask, Task } from "@switchboard/protocol";
import { asksFromTasks } from "./asks.ts";
import { parseSummary } from "./task-summary.ts";
import { replyAsks } from "./asks-reply.ts";

const NOW = Date.parse("2026-12-05T03:00:00Z");
const task = (over: Partial<Task> = {}): Task =>
  ({ id: "tk_r", workspaceId: null, title: "実装", runner: "claude", cwd: "/tmp", scope: [], status: "done", runnerSessionId: null, resumeAt: null, queuedAt: null, outcome: "needs_action", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, stage: null, statusAt: NOW - 600_000, createdAt: NOW - 700_000, updatedAt: NOW - 60_000, ...over }) as Task;
const person = (over: Partial<Ask>): Ask => ({ ...asksFromTasks({ approvals: [], tasks: [], lastTurnQuestions: () => null, permissionEvents: () => [], stops: () => [], workspaceName: () => null, now: NOW })[0], kind: "decision", needs: "person", state: "open", pbi: null, issue: null, task: null, workspace: null, ...over }) as Ask;
const run = (tasks: Task[], asks: Ask[] = [], markKey: (t: Task) => string | null = () => null) => replyAsks({ tasks, asks, markKey, lastReply: () => "最後の返信", workspaceName: () => "ws", summaryAsk: () => null });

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

describe("the background and recommendation read from the last reply", () => {
  // what the summary's model answered, read as the daemon reads it
  const read = (choices: string[], choice: string) => parseSummary(JSON.stringify({ now: "待ち", ask: { question: "どうするか", choices, background: "配布の形を決めると次に進む", recommendation: { choice, why: "手戻りが少ない" } } })).ask!;
  const line = (ask: ReturnType<typeof read>) => replyAsks({ tasks: [task()], asks: [], markKey: () => null, lastReply: () => null, workspaceName: () => "ws", summaryAsk: () => ask })[0]!;
  const stopped = (ask: ReturnType<typeof read>) => asksFromTasks({ approvals: [], tasks: [task()], lastTurnQuestions: () => null, permissionEvents: () => [], workspaceName: () => "ws", now: NOW, summaryAsk: () => ask, stops: () => [{ id: "s1", key: "k", work: { workspaceId: null, issue: null, taskId: "tk_r" }, op: "o", target: "t", reason: "input", evidence: "e", safety: "unknown", count: 1, state: "waiting", firstAt: NOW, lastAt: NOW, contentAt: NOW, lastAnswer: null, answered: false, grant: null, conditions: [], actions: [], changes: [], unchanged: false, next: "decide" }] }).find((a) => a.kind === "stop")!;

  test("a recommendation among the choices is on the reply line and on a stop, with the background", () => {
    const want = { background: "配布の形を決めると次に進む", recommendation: { choice: "A: まとめる", why: "手戻りが少ない" } };
    expect(line(read(["A: まとめる", "B: 分ける"], "A: まとめる"))).toMatchObject(want);
    expect(stopped(read(["A: まとめる", "B: 分ける"], "A"))).toMatchObject(want);
  });

  test("a choice in the form of a grant is no recommendation either", () => {
    for (const grant of ["A: 登録する — 許可: 定期実行 x の登録だけ許可します", "デプロイすることを許可します"]) {
      const ask = read([grant, "B: やめる"], grant);
      expect(line(ask)).toMatchObject({ choices: ["B: やめる"], recommendation: null, background: "配布の形を決めると次に進む" });
      expect(stopped(ask)).toMatchObject({ choices: ["B: やめる"], recommendation: null });
    }
  });

  test("without them the line has no background and no recommendation", () => {
    expect(line({ question: "どうするか", choices: ["はい"] })).toMatchObject({ background: null, recommendation: null });
  });
});
