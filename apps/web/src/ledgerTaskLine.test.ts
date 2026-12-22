import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UNNAMED_TASK_ID, type LedgerTaskRow } from "@switchboard/protocol";
import { LedgerTaskLine } from "./components/Ledger.tsx";

const line = (over: Partial<LedgerTaskRow>) =>
  renderToStaticMarkup(
    createElement(LedgerTaskLine, {
      row: { taskId: "t1", title: "a task", runner: "claude", origin: "switchboard", model: null, costUsd: 1, billedUsd: 0, tokens: 1000, unpriced: false, estimated: false, lastTs: 1, ...over },
      onOpenTask: () => undefined,
    }),
  );

test("a Task's row is a button that opens it", () => {
  const h = line({});
  expect(h).toContain("<button");
  expect(h).toContain("a task");
});

test("the unnamed row is the same line without a button, so it cannot be pressed to open a Task", () => {
  const h = line({ taskId: UNNAMED_TASK_ID, title: "アプリが名指せない起動" });
  expect(h).not.toContain("<button");
  expect(h).toContain("アプリが名指せない起動");
});
