import { describe, expect, test } from "bun:test";
import type { Ask, Job, Task } from "@switchboard/protocol";
import { asksFromTasks } from "./asks.ts";
import { gateAsks } from "./asks-gate.ts";
import { replyAsks } from "./asks-reply.ts";

const NOW = Date.parse("2026-12-06T03:00:00Z");
const HEAD = "95010f61d99d64e66db00df140f7809e9079d458";
const task = (over: Partial<Task> = {}): Task =>
  ({ id: "tk_g", workspaceId: "w1", title: "実装", runner: "claude", cwd: "/tmp", scope: [], status: "done", runnerSessionId: null, resumeAt: null, queuedAt: null, outcome: "needs_action", reviewedAt: null, archivedAt: null, judgedResult: "needs_action", judgedReason: "マージ許可を求めている", stage: null, statusAt: NOW - 600_000, createdAt: NOW - 700_000, updatedAt: NOW - 60_000, ...over }) as Task;
// the shape of job 8699 (2026-12-06, Task task_aab5305a6de2): a verdict that stopped to ask about the host
const gate = (gateResult: object = {}, over: Partial<Job> = {}): Job =>
  ({ id: 8699, kind: "gate", taskId: "tk_g", pr: 7335, repo: "acme/app", status: "fail", startedAt: NOW - 300_000, endedAt: NOW - 290_000, result: { gate: { head: HEAD, verdict: "stop", ask: ["security:host"], recheck: [], reasons: ["[聞く] セキュリティ（security:host）: aws/host/archive.sh"], ...gateResult } }, ...over }) as Job;
const person = (over: Partial<Ask>): Ask => ({ ...asksFromTasks({ approvals: [], tasks: [], lastTurnQuestions: () => null, permissionEvents: () => [], stops: () => [], workspaceName: () => null, now: NOW })[0], grants: [], grant: null, place: null, kind: "decision", needs: "person", state: "open", pbi: null, issue: null, task: null, workspace: null, ...over }) as Ask;

let stored: Record<number, string | null> = { 7335: HEAD };
const run = (job: Job | null, asks: Ask[] = [], tasks: Task[] = [task()]) =>
  gateAsks({ tasks, asks, lastGate: () => new Map(job ? [[job.taskId, job]] : []), prHead: (_w, _repo, pr) => stored[pr] ?? null, workspaceName: () => "ws", lastReply: () => "最後の返信" });

describe("gateAsks: a Task whose merge verdict stopped to ask", () => {
  test("a [聞く] verdict makes the question with the merge grant, and the Task's 返事待ち line is not made", () => {
    stored = { 7335: HEAD };
    const [a, ...rest] = run(gate());
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ id: "gate:tk_g@8699", kind: "check", needs: "person", choices: ["マージしてよい — 許可: PR #7335 をマージしてよい"], grants: ["PR #7335 をマージしてよい"], place: { pr: 7335 }, route: "task", answers: ["choice", "text"], source: { label: "マージ判定の記録", taskId: "tk_g" } });
    expect(a!.question).toContain("[聞く] セキュリティ（security:host）");
    const replies = replyAsks({ tasks: [task()], asks: [a!], markKey: () => null, lastReply: () => null, workspaceName: () => "ws", summaryAsk: () => null });
    expect(replies).toEqual([]);
  });

  test("a head that moved since the verdict, or one the app has not stored, makes no question; a stack needs every PR's head as judged", () => {
    stored = { 7335: "f".repeat(40) };
    expect(run(gate())).toEqual([]);
    stored = {};
    expect(run(gate())).toEqual([]);
    const stack = gate({ stack: [{ pr: 7334, head: "a".repeat(40), ask: [], recheck: [] }, { pr: 7335, head: HEAD, ask: ["security:host"], recheck: [] }] });
    stored = { 7335: HEAD, 7334: "a".repeat(40) };
    expect(run(stack)).toHaveLength(1);
    stored = { 7335: HEAD, 7334: "b".repeat(40) };
    expect(run(stack)).toEqual([]);
  });

  test("an open question of the Task about the same PR (a stop's grant, or a place) makes none; one about another PR does not", () => {
    stored = { 7335: HEAD };
    const mine = { task: { id: "tk_g", title: "実装" } } as Partial<Ask>;
    expect(run(gate(), [person({ ...mine, kind: "stop", grant: "PR #7335 をマージしてよい" })])).toEqual([]);
    expect(run(gate(), [person({ ...mine, place: { text: "PR #7335", pr: 7335, reasons: [], diff: null } })])).toEqual([]);
    expect(run(gate(), [person({ ...mine, place: { text: "PR #1", pr: 1, reasons: [], diff: null } })])).toHaveLength(1);
    expect(run(gate(), [person({ ...mine, state: "answered", place: { text: "PR #7335", pr: 7335, reasons: [], diff: null } })])).toHaveLength(1);
  });

  test("a stop that asked nothing (ask empty, a recheck only), a pass, or a Task that does not need the person makes none", () => {
    stored = { 7335: HEAD };
    expect(run(gate({ ask: [], recheck: ["x"] }))).toEqual([]);
    expect(run(gate({ verdict: "merge", ask: [] }))).toEqual([]);
    expect(run(null)).toEqual([]);
    expect(run(gate(), [], [task({ status: "running", outcome: "unknown" })])).toEqual([]);
  });
});
