import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskSummary, TerminalStatus } from "@switchboard/protocol";
import { HomeCards } from "./components/HomeCards.tsx";

// Home's Task card (behind the band), drawn once: which heading a row is under, its dot and its words.
const task = (id: string, over: Partial<TaskSummary>): TaskSummary =>
  ({ id, workspaceId: null, title: id, runner: "claude", status: "done", outcome: "finished", reviewedAt: null, queuedAt: null, resumeAt: null, resumeReason: null, resumePlannedAt: null, shadowOf: null, shadowStopped: false, origin: "switchboard", executionMode: "local", updatedAt: 1, createdAt: 1, statusAt: 1, archivedAt: null, ...over }) as TaskSummary;
const noop = () => undefined;
function rows(tasks: TaskSummary[], stopMarks: unknown = null, queue: TaskSummary[] = tasks, terminals: Record<string, TerminalStatus> = {}): Record<string, { heading: string; html: string }> {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: noop, removeItem: noop } });
  const html = renderToStaticMarkup(createElement(HomeCards as never, { workspaces: [], tasks, queue, ledger: null, onOpenTask: noop, onOpenAsks: noop, onError: noop, approvals: [], onApprovalAnswered: noop, asks: null, stall: null, batches: [], terminals, stopMarks, onOpenReport: noop, onOpenArtifacts: noop, stuck: [], onAnswer: async () => undefined } as never));
  const out: Record<string, { heading: string; html: string }> = {};
  let heading = "";
  for (const part of html.split(/(?=<h5|<button|<summary)/)) {
    const h = part.match(/^<(?:h5|summary)[^>]*>([^<]*)/);
    if (h) heading = h[1]!;
    const id = tasks.find((x) => part.startsWith("<button") && part.includes(`<span class="t">${x.id}</span>`))?.id;
    // the first row of a Task: one whose terminal waits is under 実行中 and also under its lane further down
    if (id && !out[id]) out[id] = { heading, html: part };
  }
  return out;
}

test("Home: each Task is under its lane's heading — an approval only under 要対応, a queued or resume-planned Task under 実行中", () => {
  const r = rows([
    task("run", { status: "running", outcome: "unknown" }),
    task("ask", { status: "waiting", outcome: "needs_action" }),
    task("queued", { status: "idle", outcome: "unknown", queuedAt: 5 }),
    task("limit", { status: "error", outcome: "failed", resumeAt: Date.now() + 3_600_000, resumeReason: "limit" }),
    task("hold", { outcome: "waits" }),
    task("fin", {}),
  ]);
  expect(Object.fromEntries(Object.entries(r).map(([id, x]) => [id, x.heading.split(" · ")[0]!.split("（")[0]]))).toEqual({ ask: "要対応", run: "実行中", queued: "実行中", limit: "実行中", hold: "待機中", fin: "終了" });
  expect(r.ask!.html).toContain("承認");
  expect(r.queued!.html).toContain("開始前（1 番目）");
});

test("Home under a scope: a queued Task's place counts the other Workspaces' Tasks ahead of it, since the run-slot queue is one", () => {
  const b1 = task("b1", { workspaceId: "ws_b", status: "idle", outcome: "unknown", queuedAt: 1, createdAt: 1 });
  const b2 = task("b2", { workspaceId: "ws_b", status: "idle", outcome: "unknown", queuedAt: 2, createdAt: 2 });
  const a1 = task("a1", { workspaceId: "ws_a", status: "idle", outcome: "unknown", queuedAt: 3, createdAt: 3 });
  expect(rows([a1], null, [b1, b2, a1]).a1!.html).toContain("開始前（3 番目）");
});

test("Home: a Task whose terminal waits for the person is under 実行中, as on the rail", () => {
  const tasks = [task("asks", {})];
  expect(rows(tasks, null, tasks, { asks: "waiting" }).asks!.heading).toStartWith("実行中 · 1");
});

test("Home: a stopped Task with a planned resume is under 実行中 with its own dot and state word, not the running dot", () => {
  const { limit, run } = rows([task("limit", { status: "error", outcome: "failed", resumeAt: Date.now() + 3_600_000, resumeReason: "limit" }), task("run", { status: "running", outcome: "unknown" })]);
  expect(run!.html).toContain("dot run");
  expect(limit!.html).toContain("dot err");
  expect(limit!.html).not.toContain("dot run");
  expect(limit!.html).toContain('<span class="m">失敗</span>');
});

test("Home: the 終了 rows say the state in the screen's words, never the stored value", () => {
  const r = rows([task("fin", {}), task("stopped", { status: "aborted", outcome: "unknown" }), task("bad", { status: "error", outcome: "failed", reviewedAt: 3 })]);
  expect([r.fin!.html, r.stopped!.html, r.bad!.html].map((h) => h.match(/<span class="m">([^<]*)<\/span>/)?.[1])).toEqual(["完了", "中断", "失敗"]);
});

test("Home: a 待機中 row says what it waits on in the screen's words with since, the time left, its owner and the usual time, never the stored key", () => {
  const now = Date.now();
  const waiting = { ...task("hold", { outcome: "waits" }), waits: [{ kind: "depends", key: "pr#7174", label: "", since: now - 2 * 86_400_000 - 3_600_000, until: now + 86_400_000 + 3_600_000 }] } as TaskSummary;
  const stage = task("stage", { status: "running", outcome: "unknown" });
  const mark = { key: "k", reason: "depends", state: "waiting", count: 1, answered: false, replies: [], usual: [{ key: "pr#7174", medianMs: 7_200_000, slowAt: now, n: 30 }], conditions: [{ key: "pr#7174", value: "open", met: false, owner: { pbi: { number: 7172, title: "PBI" }, taskId: "stage" } }] };
  const html = rows([waiting, stage], { hold: mark }).hold!.html;
  expect(html).toContain("PR #7174 のマージ · 2 日 待っている · 上限まで 1 日");
  expect(html).toContain("持ち主: #7172 の工程 Task が動いている");
  expect(html).toContain("ふつう 2 時間");
  expect(html).not.toContain("pr#7174");
});
