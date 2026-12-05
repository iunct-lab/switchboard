import { expect, test } from "bun:test";
import type { TaskStopMark } from "@switchboard/protocol";
import type { Ask } from "@switchboard/protocol";
import { hasChoices } from "./asks.ts";
import { repliesFor, shortReply } from "./presetReplies.ts";

const mark = (over: Partial<TaskStopMark> = {}): TaskStopMark => ({ key: "k", reason: "decision", state: "waiting", conditions: [], count: 1, answered: false, replies: [{ id: "p1", name: "再開して", text: "再開して" }], ...over });

test("repliesFor shows the replies only while the Task waits on the person's reply", () => {
  expect(repliesFor("done", mark(), false).map((r) => r.id)).toEqual(["p1"]);
  expect(repliesFor("done", null, false)).toEqual([]);
  // a write approval (許可 / 拒否) or work in progress: no buttons
  expect(repliesFor("waiting", mark(), false)).toEqual([]);
  expect(repliesFor("running", mark(), false)).toEqual([]);
  // the stop already answered
  expect(repliesFor("done", mark({ answered: true }), false)).toEqual([]);
});

const q = (over: Partial<Ask>): Ask => ({ id: "q", kind: "check", needs: "person", state: "open", task: { id: "tk", title: "T" }, source: { label: "", url: null, taskId: "tk" }, choices: [], questions: [], grant: null, grants: [], answers: [], ...over }) as unknown as Ask;

test("repliesFor shows nothing while the Task has a question with choices to press; a reply-box-only question or none leaves them", () => {
  const withChoice = [q({ answers: ["choice", "text"], choices: ["A"] })];
  expect(hasChoices(withChoice, "tk")).toBe(true);
  expect(repliesFor("done", mark(), hasChoices(withChoice, "tk"))).toEqual([]);
  // a question tool's options, and a grant, count; another Task's question and an answered one do not
  expect(hasChoices([q({ answers: ["questions"], questions: [{ question: "?", options: ["x"] }] as Ask["questions"] })], "tk")).toBe(true);
  expect(hasChoices([q({ answers: ["grant", "text"], grant: "git push だけ" })], "tk")).toBe(true);
  expect(hasChoices(withChoice, "other")).toBe(false);
  expect(hasChoices([q({ answers: ["choice"], state: "answered" })], "tk")).toBe(false);
  // a box-only question and no question: the replies stay
  const boxOnly = [q({ answers: ["text"] })];
  expect(hasChoices(boxOnly, "tk")).toBe(false);
  expect(repliesFor("done", mark(), hasChoices(boxOnly, "tk")).map((r) => r.id)).toEqual(["p1"]);
});

test("shortReply keeps a short text and folds whitespace", () => {
  expect(shortReply("再開して")).toBe("再開して");
  expect(shortReply("a\n  b")).toBe("a b");
});

test("shortReply cuts a long text to max characters with an ellipsis", () => {
  const s = shortReply("あ".repeat(40), 10);
  expect(Array.from(s).length).toBe(10);
  expect(s.endsWith("…")).toBe(true);
});

test("hasChoices reads the whole list: a wait past its limit, and a stage Task's question written on its Issue (## 判断待ち) when its stage is given", () => {
  const wait = q({ id: "waitover:tk:k@1", kind: "wait", choices: ["止める", "待ち続ける"], answers: ["choice"] });
  expect(hasChoices([wait], "tk")).toBe(true);
  // the stage Task's own check was folded into its Issue's decision: the decision has no Task on it
  const decision = q({ id: "decision:w#9@x", kind: "decision", workspace: { id: "w", name: "w" }, issue: { number: 9, url: "u" }, task: null, source: { label: "r", url: null, taskId: null }, choices: ["A", "B"], answers: ["choice", "text", "hold"] });
  expect(hasChoices([decision], "tk")).toBe(false);
  expect(hasChoices([decision], "tk", { workspaceId: "w", issue: 9 })).toBe(true);
  expect(hasChoices([decision], "tk", { workspaceId: "other", issue: 9 })).toBe(false);
  expect(hasChoices([decision], "tk", { workspaceId: "w", issue: 10 })).toBe(false);
  // a child Task's ## 判断待ち counts for its PBI's stage Task (dedupeAsks folds the stage Task's own question into it), as one asked on the PBI itself does
  const child = q({ ...decision, id: "decision:w#12@x", issue: { number: 12, url: "u" }, pbi: { number: 9, title: "p", url: "u" } });
  expect(hasChoices([child], "tk", { workspaceId: "w", issue: 9 })).toBe(true);
  expect(hasChoices([q({ ...decision, issue: null, pbi: { number: 9, title: "p", url: "u" } })], "tk", { workspaceId: "w", issue: 9 })).toBe(true);
});
