import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BacklogIssuePage } from "@switchboard/protocol";
import { childStatus, childTaskRows } from "./childTasks.ts";
import { ChildTasks } from "./components/ChildTasks.tsx";

const PBI = "https://github.com/o/r/issues/7967";
const CHILDREN: BacklogIssuePage["children"] = [
  { number: 11, title: "一つ目", state: "OPEN", status: "In progress", pulls: [{ number: 40, state: "OPEN" }], changes: [] },
  { number: 12, title: "二つ目", state: "CLOSED", status: null, pulls: [{ number: 41, state: "MERGED" }, { number: 42, state: "CLOSED" }], changes: [] },
  { number: 13, title: "三つ目", state: "OPEN", status: "Backlog", pulls: [], changes: [] },
];

test("childTaskRows: one row per child, its state word, the PR's state word and its GitHub link", () => {
  const rows = childTaskRows(CHILDREN, PBI);
  expect(rows.map((r) => [r.number, r.title, r.status])).toEqual([
    [11, "一つ目", "In progress"],
    [12, "二つ目", "CLOSED"],
    [13, "三つ目", "Backlog"],
  ]);
  expect(rows[0].pulls).toEqual([{ number: 40, state: "開いている", href: "https://github.com/o/r/pull/40" }]);
  expect(rows[1].pulls.map((p) => [p.state, p.href])).toEqual([
    ["マージ済み", "https://github.com/o/r/pull/41"],
    ["閉じた", "https://github.com/o/r/pull/42"],
  ]);
  expect(rows[2].pulls).toEqual([]);
});

test("childStatus: open / closed decides whether a child is done, the Status only how far an open one is", () => {
  expect([
    childStatus({ state: "CLOSED", status: "In progress" }),
    childStatus({ state: "CLOSED", status: "Done" }),
    childStatus({ state: "CLOSED", status: null }),
    childStatus({ state: "OPEN", status: "Done" }),
    childStatus({ state: "OPEN", status: "In progress" }),
  ]).toEqual(["CLOSED", "Done", "CLOSED", "OPEN", "In progress"]);
});

test("childTaskRows: a PBI with no URL gives the PRs no link, only the number and the state's word", () => {
  const rows = childTaskRows(CHILDREN, "");
  expect(rows[0].pulls).toEqual([{ number: 40, state: "開いている", href: null }]);
});

test("ChildTasks: a child with a PR renders its number as the app's page, the PR as a GitHub link in a new tab", () => {
  const html = renderToStaticMarkup(createElement(ChildTasks, { workspaceId: "ws_a", pbiUrl: PBI, children: CHILDREN }));
  expect(html.split('class="issue-row child-task"').length - 1).toBe(3);
  expect(html).toContain('<a class="issue-num-link" href="/backlog/ws_a/11">#11</a>');
  expect(html).toContain('href="https://github.com/o/r/pull/40"');
  expect(html).toContain("PR #41 · マージ済み");
  expect(html).toContain("一つ目");
});

test("ChildTasks: no child renders nothing (the section is not shown)", () => {
  expect(renderToStaticMarkup(createElement(ChildTasks, { workspaceId: "ws_a", pbiUrl: PBI, children: [] }))).toBe("");
});
