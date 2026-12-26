import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Task } from "@switchboard/protocol";
import type { TaskDetail } from "./api/tasks.ts";
import { Brief } from "./components/Brief.tsx";
import { t } from "./i18n.ts";
import { brief as m } from "./i18n/brief.ts";

// The Brief names the MCP servers handed to the task's Claude: the user-wide ones are not.

const noop = () => undefined;
const task: Task = { id: "task_mcp", executionMode: "local", cloudSession: null, sourceCloudTaskId: null, workspaceId: null, title: "t", runner: "claude", cwd: "/fixture", scope: ["/fixture"], status: "done", runnerSessionId: "sess-1", model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "finished", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 };
const detail = (t: Task, mcpServers: string[]): TaskDetail => ({ task: t, events: [], cost: { costUsd: 0, tokens: 0 }, history: null, attachments: [], localContinuations: [], sourceCloudTask: null, mcpServers });
const brief = (t: Task, mcpServers: string[]) => renderToStaticMarkup(createElement(Brief, { task: t, detail: detail(t, mcpServers), ledger: null, onAbort: noop, open: true, onClose: noop }));

test("Brief: 渡す MCP lists the handed servers, なし when none, and no row for a Codex task", () => {
  expect(brief(task, ["playwright", "docs"])).toContain("<span>渡す MCP</span><span title=\"mcp.yaml の servers から。ユーザー全体の ~/.claude.json の MCP は Task に渡さない\">playwright、docs</span>");
  expect(brief(task, [])).toContain("なし（ユーザー全体の MCP は渡さない）");
  expect(brief({ ...task, runner: "codex" }, [])).not.toContain("渡す MCP");
});

test("Brief: the Workspace MCP block has no issue button or token view and keeps the 渡す MCP row", () => {
  const html = brief(task, ["playwright"]);
  expect(html).toContain("Workspace MCP");
  expect(html).toContain("<span>渡す MCP</span>");
  expect(html).not.toContain("エンドポイントを発行");
  expect(html).not.toContain("URL+token をコピー");
});

test("Brief: a Codex task has no Workspace MCP heading at all", () => {
  expect(brief({ ...task, runner: "codex" }, [])).not.toContain("Workspace MCP");
});

test("Brief: 操作 の欄は差分タブを指すだけで、Phase の予告を出さない", () => {
  const html = brief(task, []);
  expect(html).toContain("変更したファイルは「差分」タブに。</div>");
  expect(html).not.toMatch(/Phase ?\d/);
});

test("Brief: the MCP row's words in English join the servers with a comma and keep the placeholders", () => {
  expect(t(m.mcpServers, undefined, "en")).toBe("MCP handed over");
  expect(["playwright", "docs"].join(t(m.mcpSeparator, undefined, "en"))).toBe("playwright, docs");
  expect(t(m.footprint, { files: "1,234", k: 56, more: "+" }, "en")).toBe("Files: 1,234 · about 56k tokens+");
  expect(t(m.footprint, { files: "1,234", k: 56, more: "+" })).toBe("1,234 ファイル · 約 56k トークン+");
});

test("Brief: セッション shows the whole session id with a copy button, and — without one", () => {
  const id = "320b26a5-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const html = brief({ ...task, runnerSessionId: id }, []);
  expect(html).toContain(`>${id}</span>`);
  expect(html).not.toContain("320b26a5…");
  expect(html).toMatch(new RegExp(`${id}</span> <button[^>]*class="ghost copy"`));
  const none = brief({ ...task, runnerSessionId: null }, []);
  expect(none).toMatch(/<span>セッション<\/span><span><span class="mono"[^>]*>—<\/span><\/span>/);
});

test("Brief: セッション of a Cloud task shows the whole cloud session id with a copy button", () => {
  const id = "session_0123456789abcdefghijklmnopqr";
  expect(id.length).toBe(36);
  const cloud = { ...task, executionMode: "cloud" as const, runnerSessionId: null, cloudSession: { id, url: `https://claude.ai/code/${id}` } };
  const html = brief(cloud, []);
  expect(html).toMatch(new RegExp(`<span>セッション</span><span><span class="mono"[^>]*>${id}</span> <button[^>]*class="ghost copy"`));
  expect(html).not.toContain("…</span> <button");
});

test("Brief: セッション of a Cloud task with no cloud session shows 未確認 and no copy button", () => {
  const cloud = { ...task, executionMode: "cloud" as const, runnerSessionId: null, cloudSession: null };
  const html = brief(cloud, []);
  expect(html).toMatch(/<span>セッション<\/span><span><span class="mono"[^>]*>未確認<\/span><\/span>/);
  expect(html).not.toMatch(/未確認<\/span> <button[^>]*class="ghost copy"/);
});

test("Brief: 指示 is the request the daemon sends for it, not a later message of the page; before it is sent, only a log held from its start serves", () => {
  const say = (seq: number, text: string) => ({ taskId: task.id, seq, ts: seq, ev: { t: "message.delta" as const, role: "user" as const, text } });
  const shown = (d: Partial<TaskDetail>) => renderToStaticMarkup(createElement(Brief, { task, detail: { ...detail(task, []), ...d }, ledger: null, onAbort: noop, open: true, onClose: noop })).match(/brief-instruction.*?<div class="tx">(.*?)<\/div>/)?.[1];
  expect(shown({ events: [say(301, "テストも直して")], instructionEvents: [say(1, "最初の依頼")] })).toBe("最初の依頼");
  expect(shown({ events: [say(1, "最初の依頼")], instructionEvents: [] })).toBe("最初の依頼");
  expect(shown({ events: [say(301, "テストも直して")], instructionEvents: [] })).toBeUndefined();
});
