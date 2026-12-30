import { beforeAll, expect, test } from "bun:test";
import type { Ask, Nudge, TaskSummary } from "@switchboard/protocol";
import { unanswered } from "../../../packages/core/src/asks.ts";
import { answerable, buttonsOf, foldRows, nextRows, quietFor } from "./nudges.ts";

beforeAll(() => {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
});

const nudge = (id: string, over: Partial<Nudge> = {}): Nudge => ({ id, kind: "done", taskId: `tk_${id}`, askId: null, scheduleId: null, workspaceId: null, title: id, detail: "", auto: false, at: 1, raisedAt: 1, raises: 1, readAt: null, doneAt: null, ...over });
const mk = (id: string, over: Partial<Ask> = {}): Ask =>
  ({ ...unanswered, id, kind: "decision", needs: "person", state: "open", at: 1, changedAt: 1, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], recommendation: null, next: null, source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], ...over }) as Ask;
const task = (status: TaskSummary["status"]) => ({ id: "tk_x", status }) as TaskSummary;
const keys = (nudges: Nudge[], asks: Ask[] = []) => nextRows(nudges, asks).rows.map((r) => r.key);

test("the rows go: raised again, stalled and queue, failed, turn, done, the newest first in each", () => {
  const list = [
    nudge("done-old", { at: 1 }),
    nudge("done-new", { at: 2 }),
    nudge("turn", { kind: "turn", askId: "a", at: 9 }),
    nudge("failed", { kind: "failed", at: 3 }),
    nudge("queue", { kind: "queue", askId: "q", taskId: null, at: 4 }),
    nudge("stalled", { kind: "stalled", askId: "s", at: 5 }),
    nudge("again", { kind: "failed", at: 0, raises: 2 }),
  ];
  expect(keys(list)).toEqual(["again", "stalled", "queue", "failed", "turn", "done-new", "done-old"]);
});

test("the ends of Tasks that ran by themselves are one row, at the newest of them; the person's own stay one each", () => {
  const list = [nudge("s1", { auto: true, at: 1 }), nudge("mine", { at: 2 }), nudge("s2", { auto: true, at: 3 }), nudge("lost", { kind: "failed", auto: true })];
  const rows = nextRows(list, []).rows;
  expect(rows.map((r) => r.key)).toEqual(["lost", "auto", "mine"]);
  expect(rows[1]!.nudges.map((n) => n.id)).toEqual(["s2", "s1"]);
});

test("a turn whose question is among the first ten makes no row, and marks that card instead", () => {
  const asks = Array.from({ length: 12 }, (_, i) => mk(`a${i}`));
  const list = [nudge("in", { kind: "turn", askId: "a9" }), nudge("out", { kind: "turn", askId: "a10" }), nudge("stuck", { kind: "stalled", askId: "a0" })];
  const next = nextRows(list, asks);
  expect(next.rows.map((r) => r.key)).toEqual(["stuck", "out"]);
  expect([...next.cards.keys()]).toEqual(["a9"]);
  expect(next.cards.get("a9")!.id).toBe("in");
});

test("a turn that was opened and whose question is gone is no row; an unread one stays, as it is counted", () => {
  const list = [nudge("read", { kind: "turn", askId: "gone", readAt: 2 }), nudge("unread", { kind: "turn", askId: "gone2" })];
  expect(keys(list)).toEqual(["unread"]);
});

test("five rows show and the rest fold, but a turn on an approval or a grant never folds", () => {
  const asks = [...Array.from({ length: 10 }, (_, i) => mk(`a${i}`)), mk("ok", { kind: "approval" }), mk("grant", { grant: "PR #1 をマージしてよい" })];
  const list = [...Array.from({ length: 6 }, (_, i) => nudge(`f${i}`, { kind: "failed", at: 10 - i })), nudge("ok", { kind: "turn", askId: "ok" }), nudge("grant", { kind: "turn", askId: "grant" }), nudge("end")];
  const { shown, folded } = foldRows(nextRows(list, asks).rows, asks);
  expect(shown.map((r) => r.key)).toEqual(["f0", "f1", "f2", "f3", "f4", "ok", "grant"]);
  expect(folded.map((r) => r.key)).toEqual(["f5", "end"]);
});

test("each kind of row has its own buttons", () => {
  const of = (n: Partial<Nudge>, t?: TaskSummary, ask?: Ask) => buttonsOf(nudge("n", n), t, ask).map((b) => b.kind);
  expect(of({})).toEqual(["result", "done"]);
  expect(of({ auto: true })).toEqual(["list", "doneAll"]);
  expect(of({ kind: "turn", askId: "a" }, undefined, mk("a"))).toEqual(["answer", "open"]);
  expect(of({ kind: "turn", askId: "a", taskId: null }, undefined, mk("a"))).toEqual(["answer"]);
  expect(of({ kind: "turn", askId: "a" })).toEqual(["open"]);
  // answered or put off elsewhere: there is no card to open
  for (const over of [{ state: "answered" }, { deferred: "person" }] as Array<Partial<Ask>>) {
    expect(answerable(mk("a", over))).toBeUndefined();
    expect(of({ kind: "turn", askId: "a" }, undefined, mk("a", over))).toEqual(["open"]);
  }
  expect(of({ kind: "failed" }, task("error"))).toEqual(["open", "ask", "done"]);
  expect(of({ kind: "queue", taskId: null, askId: "q" })).toEqual(["backlog", "done"]);
});

test("stop is there for a running Task (a stop of it) and for a waiting question (its own stop choice), else not", () => {
  const wait = mk("w", { kind: "wait", answers: ["choice"], choices: ["待ち続ける", "止める"], wait: { kind: "job" } as Ask["wait"] });
  const stops = (t?: TaskSummary, ask?: Ask) => buttonsOf(nudge("n", { kind: "stalled", askId: "w" }), t, ask).find((b) => b.kind === "stop");
  expect(buttonsOf(nudge("n", { kind: "stalled", askId: "w" }), task("running"), wait).map((b) => b.kind)).toEqual(["ask", "stop", "open", "done"]);
  expect(stops(task("running"), wait)).toEqual({ kind: "stop", answer: null });
  expect(stops(task("done"), wait)).toEqual({ kind: "stop", answer: { kind: "choice", choice: "止める" } });
  expect(stops(task("done"), mk("w", { kind: "stop", answers: ["text"] }))).toBeUndefined();
  expect(stops(task("done"))).toBeUndefined();
});

test("a row raised again says how long nothing moved and how many times it was told", () => {
  const day = 86_400_000;
  expect(quietFor(nudge("n"))).toBeNull();
  expect(quietFor(nudge("n", { raises: 2, at: 0, raisedAt: day + 5 }))).toEqual({ days: 1, times: 2 });
  expect(quietFor(nudge("n", { raises: 3, at: 0, raisedAt: 2 * 3_600_000 }))).toEqual({ hours: 2, times: 3 });
});
