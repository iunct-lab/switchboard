import { describe, expect, test } from "bun:test";
import type { Ask, BacklogItem, StopSummary } from "@switchboard/protocol";
import { answersOf, blockersOf, rankAsks, unanswered } from "./asks.ts";
import { setLater, withDeferred } from "./asks-deferred.ts";

const NOW = Date.parse("2026-12-05T03:00:00Z");
const blank = { ...unanswered, id: "x", kind: "stop", needs: "person", state: "open", at: NOW, changedAt: NOW, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], recommendation: null, next: null, source: { label: "", url: null, taskId: null }, route: "none", conditions: [], blockers: [] } as unknown as Ask;
/** A question of the person's built the way the list builds one: its blockers decide the answers (`answersOf`). */
const ask = (over: Partial<Ask>): Ask => {
  const a = { ...blank, kind: "stop", needs: "person", state: "open", pbi: null, issue: null, task: null, workspace: null, at: NOW, changedAt: NOW, ...over } as Ask;
  return { ...a, answers: over.answers ?? answersOf(a) };
};
const stopOf = (conditions: StopSummary["conditions"], reason: StopSummary["reason"] = "depends") => ({ state: "waiting", reason, conditions, grant: null, op: "ask", target: "", evidence: "" }) as unknown as StopSummary;
const blockedBy = (waits: BacklogItem["waits"], stops: StopSummary[] = []) => blockersOf({ waits, stops, approvalPending: false });
const issueWait = { kind: "issue", number: 7, open: true } as BacklogItem["waits"][number];

describe("withDeferred: the person's questions that cannot be answered now", () => {
  test("a confirmation before its 期日 keeps its mark, takes no answer and shows the date as a condition", () => {
    const due = ask({ kind: "confirmation", id: "confirm:w#1:1", deferred: "due", conditions: [{ key: "after", value: "2026-12-10T00:00:00Z", met: false }] });
    expect(due.answers).toEqual(["confirm", "hold"]);
    const [a] = withDeferred([due], {});
    expect(a).toMatchObject({ deferred: "due", needs: "person", state: "open", answers: [], conditions: [{ key: "after", value: "2026-12-10T00:00:00Z", met: false }] });
    // past its 期日 the reader sets no mark: it takes the confirm and the put-off
    expect(withDeferred([ask({ kind: "confirmation", id: "confirm:w#1:2" })], {})[0]).toMatchObject({ deferred: null, answers: ["confirm", "hold"] });
  });

  test("a stop or a check an answer cannot reach because a PR / Issue or a condition stands in the way is blocked; one only the runner refused is not", () => {
    const depends = ask({ kind: "stop", id: "s:1", blockers: blockedBy([issueWait]) });
    expect(depends.answers).toEqual([]);
    expect(withDeferred([depends], {})[0]).toMatchObject({ deferred: "blocked", needs: "person", state: "open" });
    expect(withDeferred([ask({ kind: "check", id: "c:1", state: "held", blockers: blockedBy([], [stopOf([{ key: "ci", value: "failure", met: false }], "decision")]) })], {})[0]!.deferred).toBe("blocked");
    expect(withDeferred([ask({ kind: "stop", id: "s:2", blockers: blockedBy([], [stopOf([], "permission")]) })], {})[0]).toMatchObject({ deferred: null });
    // one that takes an answer is never blocked, even with a blocker's twin elsewhere
    expect(withDeferred([ask({ kind: "stop", id: "s:3", blockers: [], answers: ["text"] })], {})[0]!.deferred).toBeNull();
  });

  test("a wait the app resumes at a date (needs auto) stays as it is; an after condition not met on a person's stop is blocked", () => {
    const auto = ask({ kind: "stop", id: "s:4", needs: "auto", blockers: blockedBy([], [stopOf([{ key: "after", value: "2026-12-10T00:00:00Z", met: false }])]) });
    expect(withDeferred([auto], {})[0]).toBe(auto);
    const person = ask({ kind: "stop", id: "s:5", blockers: blockedBy([], [stopOf([{ key: "after", value: "2026-12-10T00:00:00Z", met: false }], "decision")]) });
    expect(withDeferred([person], {})[0]!.deferred).toBe("blocked");
  });

  test("only a confirmation in `later` is held and marked; an approval, a stop and a decision put there are not", () => {
    const later = { "confirm:w#1:1": NOW, "approval:1": NOW, "stop:1": NOW, "decision:1": NOW };
    const [c, ap, st, de] = withDeferred([ask({ kind: "confirmation", id: "confirm:w#1:1" }), ask({ kind: "approval", id: "approval:1" }), ask({ kind: "stop", id: "stop:1" }), ask({ kind: "decision", id: "decision:1" })], later);
    expect(c).toMatchObject({ state: "held", deferred: "later", needs: "person", answers: ["confirm", "hold"] });
    for (const a of [ap, st, de]) expect(a).toMatchObject({ state: "open", deferred: null });
    // not in `later`: untouched
    expect(withDeferred([ask({ kind: "confirmation", id: "confirm:w#1:3" })], later)[0]).toMatchObject({ state: "open", deferred: null });
  });

  test("answered and automatic questions are left alone", () => {
    const done = ask({ kind: "confirmation", id: "confirm:w#1:1", state: "answered" });
    expect(withDeferred([done], { [done.id]: NOW })[0]).toBe(done);
  });
});

describe("rankAsks: a deferred question is not in the person's group", () => {
  test("it goes after the open ones of the person, the rest ordered as before (unblocks, then newest)", () => {
    const open1 = ask({ kind: "decision", id: "d:1", at: NOW - 3000, changedAt: NOW - 3000 });
    const open2 = ask({ kind: "decision", id: "d:2", at: NOW - 1000, changedAt: NOW - 1000 });
    const later = ask({ kind: "confirmation", id: "confirm:w#1:1", at: NOW });
    const blocked = ask({ kind: "stop", id: "s:1", at: NOW - 500, blockers: blockedBy([issueWait]) });
    const auto = ask({ kind: "wait", id: "w:1", needs: "auto", at: NOW - 100 });
    const ranked = rankAsks(withDeferred([later, open1, blocked, auto, open2], { [later.id]: NOW }), []);
    expect(ranked.map((a) => a.id)).toEqual(["d:2", "d:1", "confirm:w#1:1", "s:1", "w:1"]);
    expect(ranked.slice(0, 2).map((a) => a.id)).toEqual(["d:2", "d:1"]);
    expect(new Set(ranked.slice(2).map((a) => a.id))).toEqual(new Set(["confirm:w#1:1", "s:1", "w:1"]));
  });
});

describe("setLater", () => {
  test("puts a question off at the time, takes it back, and drops ids that are no longer there", () => {
    const present = new Set(["a", "b"]);
    expect(setLater({ a: 1, gone: 2 }, { id: "b" }, false, 9, present)).toEqual({ a: 1, b: 9 });
    expect(setLater({ a: 1, b: 2 }, { id: "b" }, true, 9, present)).toEqual({ a: 1 });
  });
});
