import { expect, test } from "bun:test";
import { changeTasksOf, linkedIssues, LOCAL_MERGE, localMergeMark } from "./change-tasks.ts";

test("changeTasksOf: Closes #n, Backlog-Task: n and the branch sb/<n>-, once each, not the change itself", () => {
  expect(changeTasksOf(9, "Closes #4\nBacklog-Task: 5\nBacklog-Task: 9", "sb/4-x")).toEqual([4, 5]);
  expect(changeTasksOf(9, "", "feature")).toEqual([]);
});

test("changeTasksOf: a body that names no Task, and a Backlog-Task line inside a sentence, name none", () => {
  expect(changeTasksOf(2, "本文に書いただけ。Backlog-Task: 7 と続く", "feature")).toEqual([]);
  expect(changeTasksOf(2, "## 概要\nBacklog-Task: 12\n本文", "feature")).toEqual([12]);
});

test("linkedIssues reads the same three forms the merge gate reads", () => {
  expect(linkedIssues({ body: "Backlog-Task: 12", headRefName: "sb/12-x" })).toEqual([12, 12]);
  expect(linkedIssues({ body: "Closes #3", headRefName: null })).toEqual([3]);
});

test("the mark a local merge leaves names its tip and base, and reads back", () => {
  const tip = "a".repeat(40);
  const base = "b".repeat(40);
  const m = LOCAL_MERGE.exec(localMergeMark(tip, base));
  expect(m?.[1]).toBe(tip);
  expect(m?.[2]).toBe(base);
});
