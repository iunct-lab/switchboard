import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { taskSummary, type Ask, type Task, type TaskStopMark, type TaskSummary } from "@switchboard/protocol";
import { Rail } from "./components/Rail.tsx";
import { RAIL_FACETS, type RailFacet } from "./railFilter.ts";
import { attentionGroups, waitText } from "./attention.ts";
import { needsTotal } from "./asks.ts";
import { approvalsInScope, asksInScope, scopeOptions, tasksInScope } from "./scope.ts";

const needy = (id: string): TaskSummary => taskSummary({ id, workspaceId: null, title: `title-${id}`, runner: "claude", cwd: "/w", scope: ["/w"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "needs_action", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 0, createdAt: 0, updatedAt: 0, queuedAt: null } as Task);

const draw = (tasks: TaskSummary[], needs: number, stopMarks: Record<string, TaskStopMark> | null = null) =>
  renderToStaticMarkup(createElement(Rail, { workspaces: [], scope: null, tasks, approvalsOpen: false, needs, asks: null, onApprovals: () => undefined, listOpen: true, onToggleList: () => undefined, onOpenTask: () => undefined, onHome: () => undefined, onFeedback: () => undefined, onShowArchived: () => undefined, terminals: {}, stall: null, batches: [], stopMarks }));

test("rail: 19 Tasks needing the person are one 要対応 line with Home's count, not a row each", () => {
  const tasks = Array.from({ length: 19 }, (_, i) => needy(`n${i}`));
  // the count is Home's (`needsTotal`: the question list and the approvals it lacks, not the Tasks): the list read empty, 3 live approvals
  const approvals = [1, 2, 3].map((n) => ({ taskId: "x", id: `p${n}` })) as never;
  const total = needsTotal([], approvals, attentionGroups(tasks, null, Date.now()).needs.length);
  expect(total).toBe(3);
  // the "needs" lane's Tasks are listed by the Tasks group (status filter 全部) only, so count the rows above it
  const html = draw(tasks, total);
  expect(html.match(/rail-approvals/g)?.length).toBe(1);
  expect(html).toMatch(new RegExp(`rail-approvals[^>]*>.*?要対応</span><span class="badge">${total}</span>`));
  const head = html.slice(0, html.indexOf(">Tasks<"));
  expect(head).not.toContain("title-n0");
  expect(head).not.toContain("×");
});

test("rail: no badge at 0", () => {
  expect(draw([], 0)).not.toContain('class="badge"');
});

// a Task of 待機中: its outcome is waits and its stop says what it waits on; `at` is the unmet PR
const waiter = (id: string, pr: number): [TaskSummary, TaskStopMark] => [{ ...needy(id), outcome: "waits" }, { key: `k${id}`, reason: "depends", state: "waiting", conditions: [{ key: `pr#${pr}`, value: "open", met: false }], count: 1, answered: false, replies: [] }];

test("rail: 9 Tasks of 待機中 are 5 rows with 「ほか 4 件」, each with what it waits on as Home says it, between Running and Tasks", () => {
  const rows = Array.from({ length: 9 }, (_, i) => waiter(`w${i}`, 100 + i));
  const marks = Object.fromEntries(rows.map(([x, m]) => [x.id, m]));
  const html = draw(rows.map(([x]) => x), 0, marks);
  const section = html.slice(html.indexOf(">待機中 · 9<"), html.indexOf(">Tasks<"));
  expect(section.match(/class="sub"/g)?.length).toBe(5);
  expect(section).toContain("ほか 4 件");
  // the second line is waitText's, the waits joined in one line
  const first = rows[0]![0];
  expect(section).toContain(`<span class="sub">${waitText(first, marks[first.id], Date.now())}</span>`);
  expect(waitText(first, marks[first.id], Date.now())).toContain("PR #100");
  // order: 要対応 → 待機中 → Tasks (no Workspace section: the header's scope list holds the Workspaces)
  const at = (s: string) => html.indexOf(s);
  expect(at("rail-approvals")).toBeLessThan(at(">待機中 · 9<"));
  expect(at(">待機中 · 9<")).toBeLessThan(at(">Tasks<"));
  expect(html).not.toContain('"grp">Workspace');
});

test("rail: a PBI's wait row with its last stage Task is a button, not a link to GitHub; one without a Task is a link to the PBI's page in the app", () => {
  const pbi = { number: 6, title: "待つ PBI", url: "https://github.com/o/r/issues/6" };
  const wait = (id: string, taskId: string | null): Ask => ({ id, kind: "wait", needs: "auto", state: "open", at: 1, changedAt: 1, workspace: { id: "ws_a", name: "a" }, pbi, issue: null, task: null, reason: "PR #5 の完了待ち", question: null, choices: [], questions: [], grants: [], grant: null, recommendation: null, next: null, source: { label: "#6 の /pbi-complete の release", url: null, taskId }, route: "none", conditions: [], answers: [], place: null, blockers: [], resume: null, subject: null, policy: { scopes: [], note: null, defaults: null, applied: null, previous: null }, unblocks: [], waiting: [], priority: null } as Ask);
  const drawAsks = (asks: Ask[]) => renderToStaticMarkup(createElement(Rail, { workspaces: [], scope: null, tasks: [needy("x")], approvalsOpen: false, needs: 0, asks, onApprovals: () => undefined, listOpen: true, onToggleList: () => undefined, onOpenTask: () => undefined, onHome: () => undefined, onFeedback: () => undefined, onShowArchived: () => undefined, terminals: {}, stall: null, batches: [], stopMarks: null }));
  const section = (html: string) => html.slice(html.indexOf(">待機中 · "), html.indexOf(">Tasks<"));
  const withTask = section(drawAsks([wait("w1", "t_last")]));
  expect(withTask).toContain('title="#6 待つ PBI"');
  expect(withTask).not.toContain("github.com");
  const without = section(drawAsks([wait("w2", null)]));
  expect(without).toContain('href="/backlog/ws_a/6"');
  expect(without).not.toContain("github.com");
  expect(without).not.toContain("_blank");
});

test("rail: a wait past its limit is 要対応, not a row of 待機中", () => {
  const [x, m] = waiter("late", 7);
  const late = { ...x, waits: [{ key: "pr#7", since: 0, until: 1 }] } as TaskSummary;
  const html = draw([late], 0, { late: m });
  expect(html).not.toContain(">待機中 ·");
});

test("rail: no 待機中 section when nothing waits", () => {
  expect(draw([needy("n")], 0)).not.toContain(">待機中 ·");
});

test("rail: with one Workspace as the scope, Running, 待機中 and Tasks hold only its Tasks while the 要対応 line keeps the whole count", () => {
  const inWs = (id: string, workspaceId: string, over: Partial<TaskSummary> = {}): TaskSummary => ({ ...needy(id), workspaceId, outcome: "finished", ...over });
  const all = [
    inWs("a1", "ws_a", { status: "running" }), inWs("a2", "ws_a"), { ...inWs("a3", "ws_a"), outcome: "waits" as const },
    inWs("b1", "ws_b", { status: "running" }), inWs("b2", "ws_b"), { ...inWs("b3", "ws_b"), outcome: "waits" as const },
  ];
  const workspaces = [{ id: "ws_a", name: "A", path: "/a", kind: "repo" }, { id: "ws_b", name: "B", path: "/b", kind: "repo" }] as never;
  const approvals = [{ taskId: "a1", id: "p1" }, { taskId: "b1", id: "p2" }, { taskId: "b2", id: "p3" }] as never;
  const scope = "ws_a";
  // as App does: one pass of the scope's functions for the rows, the whole count from the choices' "all"
  const total = scopeOptions(workspaces, [], approvals, 0)[0]!.count;
  expect(total).toBe(3);
  expect(approvalsInScope(approvals, all, scope).length).toBe(1);
  const html = renderToStaticMarkup(createElement(Rail, { workspaces, scope, tasks: tasksInScope(all, scope), needs: total, asks: asksInScope([], scope), approvalsOpen: false, onApprovals: () => undefined, listOpen: true, onToggleList: () => undefined, onOpenTask: () => undefined, onHome: () => undefined, onFeedback: () => undefined, onShowArchived: () => undefined, terminals: {}, stall: null, batches: [], stopMarks: null }));
  for (const id of ["a1", "a2", "a3"]) expect(html).toContain(`title-${id}`);
  for (const id of ["b1", "b2", "b3"]) expect(html).not.toContain(`title-${id}`);
  expect(html).toMatch(/rail-approvals[^>]*>.*?要対応<\/span><span class="badge">3<\/span>/);
  // the rail draws no Workspace section, with two Workspaces as well
  expect(html).not.toContain('"grp">Workspace');
  expect(html).not.toContain("rail-term");
});

test("rail: 60 Tasks are 10 rows under Tasks by default, with no 「さらに表示」", () => {
  const tasks = Array.from({ length: 60 }, (_, i) => ({ ...needy(`r${i}`), outcome: "unknown" as const, updatedAt: i }));
  const html = draw(tasks, 0);
  const list = html.slice(html.indexOf(">Tasks<"));
  expect(new Set(list.match(/title-r\d+/g)).size).toBe(10);
  expect(list).toContain("title-r59");
  expect(list).not.toContain("title-r49");
  expect(list).not.toContain("さらに表示");
});

test("rail: a facet added to the table is drawn in the 絞り込み panel with no change to the rail", () => {
  const trial: RailFacet = { key: "trial", label: "試しの面", options: [{ value: "x", label: "試しの値" }], match: () => true };
  RAIL_FACETS.push(trial);
  try {
    const html = draw([needy("a")], 0);
    const panel = html.slice(html.indexOf("rail-filter-body"));
    expect(panel).toContain(">試しの面<");
    expect(panel).toContain(">試しの値<");
  } finally {
    RAIL_FACETS.splice(RAIL_FACETS.indexOf(trial), 1);
  }
});
