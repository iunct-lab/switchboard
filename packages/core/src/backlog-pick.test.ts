import { describe, expect, test } from "bun:test";
import type { BacklogItem } from "@switchboard/protocol";
import { autoActionsOf, awaitingReply, claimedLine, creatorHeldLine, flowCounted, heldByQuestion, isUnblocked, notResumed, onHoldIn, pickNext, unconfirmedLine } from "./backlog-pick.ts";
import { turnWorks } from "./backlog-overlap.ts";
import { item } from "./api-test-harness.ts";

// The "nothing since the last Task" judgments read the written time of the Issue's comments, never the Issue's updatedAt.

const T0 = Date.parse("2026-11-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
/** The last stage Task started at T0 and ended at T0 + 60 s. */
const task = (over: Partial<NonNullable<BacklogItem["lastTask"]>>): NonNullable<BacklogItem["lastTask"]> =>
  ({ id: "tk", status: "done", statusAt: T0 + 60_000, createdAt: T0, updatedAt: T0 + 60_000, action: "complete", outcome: "unknown", reviewedAt: null, resumeAt: null, started: true, lane: "ended" as const, ...over });
/** `commentedAt` is when the newest comment was written; the Issue's updatedAt is later than the Task in both cases (GitHub received the Task's own comment after it ended). */
const at = (over: Partial<BacklogItem>, commentedMs: number | null): BacklogItem => item({ updatedAt: iso(T0 + 300_000), commentedAt: commentedMs === null ? null : iso(commentedMs), ...over });
const BEFORE_END = T0 + 30_000;
const AFTER_END = T0 + 90_000;

describe("awaitingReply", () => {
  // a request: its answers are not read, so any comment since lets it go
  const base: Partial<BacklogItem> = { type: "request", stage: "request", lastTask: task({ action: "to-pbi", outcome: "needs_action" }) };
  test("own comments arriving later do not release it", () => expect(awaitingReply(at(base, BEFORE_END))).toBe(true));
  test("a comment written after the Task releases it", () => expect(awaitingReply(at(base, AFTER_END))).toBe(false));
});

describe("a PBI a session holds", () => {
  // an in-progress PBI is picked when it was answered since its last stage Task ended (a Ready or needs-tasks one is picked as it is)
  const held = (over: Partial<BacklogItem>) => item({ number: 7, ...(over.stage === "in-progress" ? { answeredAt: iso(T0 + 100_000), lastTask: task({ updatedAt: T0 }) } : {}), ...over });
  test("a PBI a session holds is picked for no stage until it is released", () => {
    for (const [stage, slot] of [["needs-tasks", "plan"], ["ready", "implement"], ["in-progress", "implement"]] as const) {
      const claim = { taskId: "t_holder" };
      expect(pickNext([held({ stage, claim })], slot)).toBeNull();
      expect(pickNext([held({ stage, claim: null })], slot)).toMatchObject({ item: { number: 7 } });
      // a stage Task of its own running on it is its own work, not a claim to wait for: the item is left for that reason
      expect(pickNext([held({ stage, claim, activeTaskId: "t_stage" })], slot)).toBeNull();
    }
    expect(claimedLine([held({ claim: { taskId: "t_holder" } }), held({ number: 8, claim: { taskId: null } }), held({ number: 9 })], "implement")).toBe("占有中: #7（Task t_holder） #8");
    expect(claimedLine([held({ stage: "request", claim: { taskId: "t_holder" } })], "implement")).toBeNull();
  });
});

describe("a PBI the gate holds is neither counted nor keeps a turn", () => {
  const hold = { previousTaskId: "tk", action: "complete" as const };
  const flowing = (over: Partial<BacklogItem>) => item({ number: 7, flow: true, stage: "in-progress", tasks: { total: 3, done: 1, doneAt: null }, lastTask: task({ status: "error" }), ...over });
  test("an in-progress flow PBI the gate holds is not in the flow count, and one it does not hold is, whatever way its last Task ended", () => {
    for (const status of ["error", "aborted", "done"] as const) {
      expect(flowCounted([flowing({ lastTask: task({ status }), autoHeld: hold })]).map((i) => i.number)).toEqual([]);
      expect(flowCounted([flowing({ lastTask: task({ status }) })]).map((i) => i.number)).toEqual([7]);
    }
  });
  test("it is picked for no stage while held, and again once the gate lets go", () => {
    expect(pickNext([flowing({ autoHeld: hold })], "implement")).toBeNull();
    expect(pickNext([flowing({ autoHeld: null })], "implement")).toMatchObject({ item: { number: 7 }, action: "complete", resume: true });
    // a closable one the gate holds for 閉じる is held in the same way
    expect(pickNext([flowing({ closable: true, tasks: { total: 3, done: 3, doneAt: null }, autoHeld: { previousTaskId: "tk", action: "close" } })], "implement")).toBeNull();
  });
  test("it keeps no place in an overlap turn, and keeps its place once the gate lets go", () => {
    // PBI 7 yielded to PR 90 (a.ts) and has one open Task naming a.ts
    const issues = new Map([[7, { subIssues: [71] }], [71, { state: "OPEN", parent: 7 }]]) as never;
    const pulls = [{ number: 90, state: "OPEN", closes: [], files: ["a.ts"] }] as never;
    const comments = () => [{ body: "<!-- pbi-complete:release overlap=90 -->", createdAt: iso(T0) }] as never;
    const turns = (i: BacklogItem) => turnWorks([i], issues, pulls, new Map(), comments, (n) => (n === 71 ? ["a.ts"] : []), T0 + 1000, () => false, notResumed);
    expect(turns(flowing({ autoHeld: hold }))).toEqual([]);
    expect(turns(flowing({ autoHeld: null })).map((t) => t.task)).toEqual([71]);
  });
  test("an unblocked PBI the gate holds is not picked, not counted and keeps no place; once the gate lets go it goes on", () => {
    const wait = { waitsAt: iso(T0), waits: [{ number: 5, kind: "issue" as const, open: false, state: "met" as const, reason: "overlap" as const, pbi: null }] };
    const unblocked = flowing({ autoHeld: hold, ...wait });
    expect(isUnblocked(unblocked)).toBe(false);
    expect(pickNext([unblocked], "implement")).toBeNull();
    expect(flowCounted([unblocked]).map((i) => i.number)).toEqual([]);
    const free = flowing({ autoHeld: null, ...wait });
    expect(isUnblocked(free)).toBe(true);
    expect(pickNext([free], "implement")).toMatchObject({ item: { number: 7 } });
    expect(flowCounted([free]).map((i) => i.number)).toEqual([7]);
  });
});

describe("an item its creating Task still works on", () => {
  test("creator: a PBI whose creating Task works is picked for no slot, and is picked once that Task is over", () => {
    for (const [stage, slot] of [["needs-tasks", "plan"], ["ready", "implement"]] as const) {
      expect(pickNext([item({ number: 7, stage, createdInApp: true, createdBy: "t_maker", creatorTaskId: "t_maker" })], slot)).toBeNull();
      expect(pickNext([item({ number: 7, stage, createdInApp: true, createdBy: "t_maker", creatorTaskId: null })], slot)).toMatchObject({ item: { number: 7 } });
    }
    expect(creatorHeldLine([item({ number: 7, stage: "ready", creatorTaskId: "t_maker" }), item({ number: 8, stage: "ready" })], "implement")).toBe("起票した Task が動いている: #7（t_maker）");
    expect(creatorHeldLine([item({ number: 8, stage: "ready" })], "implement")).toBeNull();
  });
});

describe("a 推奨で進める question not yet confirmed keeps the 実装 from starting on its own; the 計画 goes on", () => {
  test("pickNext: implement leaves a Ready PBI with an unconfirmed question and takes it once the list is empty; plan takes a PBI in needs-tasks with it", () => {
    expect(pickNext([item({ number: 9, stage: "ready", unconfirmed: [9] })], "implement")).toBeNull();
    expect(pickNext([item({ number: 9, stage: "ready", unconfirmed: [] })], "implement")).toMatchObject({ item: { number: 9 }, action: "complete" });
    const planning = item({ number: 10, stage: "needs-tasks", unconfirmed: [9] });
    expect(pickNext([planning], "implement")).toBeNull();
    expect(pickNext([planning], "plan")).toMatchObject({ item: { number: 10 }, action: "to-tasks" });
  });
  test("pickNext: an in-progress PBI with an unconfirmed question is not resumed or checked by the 実装 slot", () => {
    expect(pickNext([item({ number: 11, stage: "in-progress", unconfirmed: [11], lastTask: task({ status: "done" }), answeredAt: iso(AFTER_END) })], "implement")).toBeNull();
  });
  test("pickNext: an unconfirmed question holds only the 実装 — a PBI that can be closed is still closed, and not named as held", () => {
    const closable = item({ number: 11, stage: "in-progress", tasks: { total: 2, done: 2, doneAt: null }, closable: true, unconfirmed: [11] });
    expect(pickNext([closable], "implement")).toMatchObject({ item: { number: 11 }, action: "close" });
    expect(unconfirmedLine([closable], "implement")).toBeNull();
  });
  test("heldByQuestion: each unconfirmed question names the PBIs the 実装 slot holds for it, the ones unconfirmedLine names — not a planning item, a closable PBI or one whose stage Task runs", () => {
    const items = [
      item({ number: 9, stage: "ready", unconfirmed: [12, 13] }),
      item({ number: 10, stage: "ready", unconfirmed: [12] }),
      item({ number: 14, stage: "needs-tasks", unconfirmed: [12] }),
      item({ number: 15, stage: "in-progress", tasks: { total: 2, done: 2, doneAt: null }, closable: true, unconfirmed: [12] }),
      item({ number: 16, stage: "ready", unconfirmed: [12], activeTaskId: "task_running" }),
      item({ number: 17, stage: "ready", unconfirmed: [] }),
    ];
    const ws = items[0]!.workspaceId;
    expect([...heldByQuestion(items)]).toEqual([[`${ws}#12`, [9, 10]], [`${ws}#13`, [9]]]);
    expect(unconfirmedLine(items, "implement")).toBe("推奨の確定待ち: #9（問い #12 #13） #10（問い #12）");
    expect(heldByQuestion([items[2]!, items[3]!, items[4]!, items[5]!]).size).toBe(0);
  });
  test("unconfirmedLine: names the held 実装 items with their questions; null when none", () => {
    expect(unconfirmedLine([item({ number: 9, stage: "ready", unconfirmed: [12, 13] }), item({ number: 10, stage: "ready", unconfirmed: [] })], "implement")).toBe("推奨の確定待ち: #9（問い #12 #13）");
    expect(unconfirmedLine([item({ number: 10, stage: "needs-tasks", unconfirmed: [12] })], "implement")).toBeNull();
    expect(unconfirmedLine([item({ number: 9, stage: "ready", unconfirmed: [12] })], "plan")).toBeNull();
  });
});

describe("a request with PBIs (stage derived)", () => {
  const derived = (over: Partial<BacklogItem> = {}, answerLeft = true) => item({ number: 7, type: "request", stage: "derived", pbis: { total: 1, done: 0, answerLeft }, ...over });
  test("the 計画 slot takes one with an answer left to carry out, as to-pbi", () => {
    expect(pickNext([derived()], "plan")).toMatchObject({ item: { number: 7 }, action: "to-pbi" });
    expect(pickNext([derived()], "implement")).toBeNull();
  });
  test("the gate judges to-pbi for one with an answer left, and no stage for one without", () => {
    expect(autoActionsOf(derived())).toEqual(["to-pbi"]);
    expect(autoActionsOf(derived({}, false))).toEqual([]);
  });
  test("none without an answer left, on hold, claimed or with a stage Task running", () => {
    for (const i of [derived({}, false), derived({ onHold: true }), derived({ claim: { taskId: "t" } }), derived({ activeTaskId: "t" })]) {
      expect(pickNext([i], "plan")).toBeNull();
      expect(pickNext([i], "implement")).toBeNull();
    }
  });
  test("one held is named on the 計画 slot's lines", () => {
    expect(onHoldIn([derived({ onHold: true })], "plan")).toHaveLength(1);
    expect(onHoldIn([derived({ onHold: true }, false)], "plan")).toHaveLength(0);
  });
});
