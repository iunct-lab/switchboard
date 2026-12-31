import { describe, expect, test } from "bun:test";
import type { Ask, StopSummary, Task } from "@switchboard/protocol";
import { asksFromTasks, rankAsks, unanswered, type SummaryAsk } from "./asks.ts";
import { replyAsks } from "./asks-reply.ts";
import { onceEach, withTier } from "./asks-tier.ts";

const NOW = Date.parse("2026-12-31T03:00:00Z");
const blank = { ...unanswered, id: "x", kind: "stop", needs: "person", state: "open", at: NOW, changedAt: NOW, workspace: { id: "w", name: "w" }, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], recommendation: null, next: null, source: { label: "", url: null, taskId: null }, route: "task", conditions: [] } as unknown as Ask;
const ask = (over: Partial<Ask>): Ask => ({ ...blank, task: { id: "t", title: null }, answers: ["text"], ...over });
const pbi = (number: number) => ({ number, title: "p", url: "u" });
const read = (hands?: boolean): SummaryAsk => ({ question: "q", choices: [], ...(hands ? { hands } : {}) });
/** The tier of the first question, with `summary` as what its Task's summary read. */
const tierOf = (asks: Ask[], summary: SummaryAsk | null | undefined = undefined) => withTier(asks, { summaryAsk: () => summary })[0]!.tier;
/** A stop and a check that nothing else places: what rules 4 to 7 look at. */
const stopAsk = (over: Partial<Ask> = {}) => ask({ kind: "stop", reason: "depends: 待っている", ...over });
const checkAsk = (over: Partial<Ask> = {}) => ask({ kind: "check", reason: "返事待ち", ...over });
const confirmation = (over: Partial<Ask> = {}) => ask({ kind: "confirmation", id: "confirm:w#5:1", pbi: pbi(5), task: null, ...over });
const runner = [{ kind: "runner" as const, detail: "拒否" }];

describe("withTier: each rule", () => {
  test("a tool approval, a question tool's questions and a permission sentence are now, whatever else holds", () => {
    const overlap = confirmation();
    const over = { pbi: pbi(5), blockers: runner, answers: [] };
    const each = [
      ask({ kind: "approval", ...over }),
      checkAsk({ questions: [{ header: null, question: "q", options: [], multiSelect: false }], ...over }),
      stopAsk({ grant: "PR #1 をマージしてよい", ...over }),
      checkAsk({ grants: [null, "PR #1 をマージしてよい"], ...over }),
    ];
    for (const a of each) {
      expect(tierOf([a, overlap], read(true))).toBe("now");
      expect(tierOf([a, overlap], null)).toBe("now");
    }
  });

  test("a confirmation is hands", () => {
    expect(tierOf([confirmation()])).toBe("hands");
    expect(tierOf([confirmation({ state: "held" })])).toBe("hands");
  });

  test("a wait past its limit is hands when what it waits for is the user, else now", () => {
    const wait = (key: string) => ask({ kind: "wait", wait: { kind: "stop", key } });
    expect(tierOf([wait("s1:user")])).toBe("hands");
    expect(tierOf([wait("pr#12")])).toBe("now");
    expect(tierOf([wait("s1:tag#v1")])).toBe("now");
    expect(tierOf([ask({ kind: "wait" })], null)).toBe("now");
  });

  test("a stop that takes no answer because the runner refused is hands", () => {
    expect(tierOf([stopAsk({ blockers: runner, answers: [] })], null)).toBe("hands");
    expect(tierOf([stopAsk({ blockers: runner, answers: ["text"] })])).toBe("now");
  });

  test("a stop for a permission with no sentence to press is now, whatever the summary reads", () => {
    const a = stopAsk({ reason: "permission: 実行してよいか", pbi: pbi(5) });
    for (const summary of [read(true), null, undefined]) expect(tierOf([a, confirmation()], summary)).toBe("now");
  });

  test("a stop or a check on a PBI with an unanswered confirmation is hands, in the same workspace only", () => {
    for (const a of [stopAsk({ pbi: pbi(5) }), checkAsk({ task: { id: "t", title: null, stageIssue: 5 } }), stopAsk({ issue: { number: 5, url: "u" } })]) {
      expect(tierOf([a, confirmation()])).toBe("hands");
      expect(tierOf([a, confirmation({ state: "held", deferred: "later" })])).toBe("hands");
      expect(tierOf([a, confirmation({ state: "answered" })])).toBe("now");
      expect(tierOf([a, confirmation({ workspace: { id: "other", name: "o" } })])).toBe("now");
      expect(tierOf([a, confirmation({ pbi: pbi(6) })])).toBe("now");
    }
    expect(tierOf([ask({ kind: "decision", pbi: pbi(5) }), confirmation()])).toBe("now");
  });

  test("a stop or a check whose reply asks for work or a look first is hands", () => {
    expect(tierOf([stopAsk()], read(true))).toBe("hands");
    expect(tierOf([checkAsk()], read(true))).toBe("hands");
    expect(tierOf([checkAsk()], read())).toBe("now");
    expect(tierOf([ask({ kind: "decision" })], read(true))).toBe("now");
  });

  test("a stop or a check whose reply asks nothing is none", () => {
    expect(tierOf([checkAsk()], null)).toBe("none");
    expect(tierOf([stopAsk()], null)).toBe("none");
  });

  test("none needs the summary to have read the reply, no choices and a reason no person is needed for", () => {
    expect(tierOf([checkAsk()], undefined)).toBe("now");
    expect(tierOf([stopAsk()], undefined)).toBe("now");
    expect(tierOf([checkAsk({ choices: ["A"] })], null)).toBe("now");
    for (const reason of ["auth", "permission", "input", "decision", "unknown"]) expect(tierOf([stopAsk({ reason: `${reason}: 理由` })], null)).toBe("now");
    expect(tierOf([ask({ kind: "notice", task: null })], null)).toBe("now");
  });

  test("a question that is not the person's turn has no tier", () => {
    for (const over of [{ needs: "auto" as const }, { state: "answered" as const }, { state: "resolved" as const }, { deferred: "due" as const }, { deferred: "later" as const }, { deferred: "blocked" as const }]) expect(tierOf([confirmation({ ...over, tier: "now" })])).toBeNull();
  });
});

test("every line stays: 87 questions of the person's and 6 put off are all still there, each with its tier", () => {
  const n = (count: number, make: (i: number) => Ask) => Array.from({ length: count }, (_, i) => make(i));
  const asks = [
    ...n(10, (i) => ask({ kind: "approval", id: `approval:${i}` })),
    ...n(27, (i) => ask({ kind: "decision", id: `decision:${i}`, pbi: pbi(100 + i), task: null })),
    ...n(30, (i) => confirmation({ id: `confirm:w#${200 + i}:1`, pbi: pbi(200 + i) })),
    ...n(3, (i) => stopAsk({ id: `stop:${i}`, pbi: pbi(200 + i), task: { id: `s${i}`, title: null } })),
    ...n(17, (i) => checkAsk({ id: `reply:${i}`, task: { id: `r${i}`, title: null } })),
    ...n(6, (i) => confirmation({ id: `confirm:w#${300 + i}:1`, pbi: pbi(300 + i), deferred: "due" })),
  ];
  const tiered = withTier(asks, { summaryAsk: (id) => (id.startsWith("r") ? null : undefined) });
  const ranked = rankAsks(tiered, []);
  expect(tiered.map((a) => a.id)).toEqual(asks.map((a) => a.id));
  expect(new Set(ranked.map((a) => a.id))).toEqual(new Set(asks.map((a) => a.id)));
  expect(ranked).toHaveLength(93);
  const count = (tier: Ask["tier"]) => ranked.filter((a) => a.tier === tier).length;
  expect([count("now"), count("hands"), count("none"), count(null)]).toEqual([37, 33, 17, 6]);
  expect(ranked.slice(0, 87).map((a) => a.tier)).toEqual([...Array(37).fill("now"), ...Array(33).fill("hands"), ...Array(17).fill("none")]);
});

test("no extra read: each Task's summary is read once while the questions are built, and none while they are tiered", () => {
  const reads: string[] = [];
  const summaryAsk = onceEach((id: string): SummaryAsk | null | undefined => (reads.push(id), id === "bare" ? null : undefined));
  const task = (id: string) => ({ id, title: id, workspaceId: "w", status: "done", outcome: "needs_action", reviewedAt: null, archivedAt: null, resumeAt: null, queuedAt: null, createdAt: NOW, updatedAt: NOW, statusAt: NOW, judgedReason: null, waits: [] }) as unknown as Task;
  const stop = { id: "s1", key: "k", work: { workspaceId: "w", issue: null, taskId: "stopped" }, op: "o", target: "t", reason: "input", evidence: "e", state: "waiting", next: "decide", firstAt: NOW, lastAt: NOW, contentAt: NOW, lastAnswer: null, answered: false, grant: null, conditions: [] } as unknown as StopSummary;
  const tasks = [task("stopped"), task("bare"), task("quiet")];
  const orNull = (id: string) => summaryAsk(id) ?? null;
  const stops = asksFromTasks({ approvals: [], tasks, lastTurnQuestions: () => null, permissionEvents: () => [], workspaceName: () => "w", now: NOW, stops: (t) => (t.id === "stopped" ? [stop] : []), summaryAsk: orNull });
  const all = [...stops, ...replyAsks({ tasks, asks: stops, markKey: () => null, lastReply: () => null, workspaceName: () => "w", summaryAsk: orNull })];
  const before = [...reads];
  const tiered = withTier(withTier(all, { summaryAsk }), { summaryAsk });
  expect(reads).toEqual(before);
  expect([...reads].sort()).toEqual(["bare", "quiet", "stopped"]);
  expect(Object.fromEntries(tiered.map((a) => [a.task!.id, a.tier]))).toEqual({ stopped: "now", bare: "none", quiet: "now" });
});
