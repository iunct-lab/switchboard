// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ask, RunnerAdapter } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { startServer } from "./server.ts";

const DAY = 86_400_000;

const daemon = async () => {
  const h = mkdtempSync(join(tmpdir(), "sb-waitmet-"));
  const runner = { id: "claude", async detect() { return { available: true }; }, start() { throw new Error("no turn expected"); } } as unknown as RunnerAdapter;
  const never = () => new Promise<never>(() => undefined);
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(h, "none"), SWITCHBOARD_HISTORY_POLL_MS: "0" }), [runner], { port: 0, judge: never, rubricJudge: never, titleSuggester: never, gh: async () => ({ code: 1, stdout: "", stderr: "no gh" }) });
  const b = `http://127.0.0.1:${c.server.port}`;
  c.db.upsertWorkspace({ id: "ws", name: "ws", path: h, kind: "repo" });
  const insert = (id: string, at: number, stage: number | null, outcome: "waits" | "finished") =>
    c.db.insertTask({ id, workspaceId: stage === null ? null : "ws", title: id, runner: "claude", cwd: h, scope: [h], status: "done", runnerSessionId: "s", executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome, reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: stage === null ? null : { issue: stage, action: "complete" }, statusAt: at, createdAt: at, updatedAt: at });
  const stop = (taskId: string, sid: string, target: string, at: number, stage: number | null = null) =>
    c.db.appendEvent(taskId, { t: "stop.record", stop: { id: `${taskId}/${sid}`, work: { workspaceId: stage === null ? null : "ws", issue: stage, taskId }, op: "analyze", target, reason: "decision", evidence: "", safety: "unknown", conditions: [{ key: "issue#5", value: "closed", met: true }], answer: null, actions: [], state: "waiting", at } });
  const metAsks = async () => ((await (await fetch(`${b}/api/asks`)).json()) as { asks: Ask[] }).asks.filter((a) => a.id.startsWith("waitmet:") && a.state === "open");
  const answer = (id: string, choice: string) => fetch(`${b}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, answer: { kind: "choice", choice } }) });
  const close = async () => { await c.stop(); rmSync(h, { recursive: true, force: true }); };
  /** The newest record of each stop id of the Task: its state now. */
  const states = (taskId: string) => Object.fromEntries(c.db.listStopRecords([taskId]).map((r) => [r.id, r.state]));
  /** Turns sent to the Task's session; `fail` makes the send throw. */
  const sends: string[] = [];
  const sendWith = (fail?: string) => {
    c.tasks.send = async (id: string, text: string) => {
      if (fail) throw new Error(fail);
      sends.push(text);
      return c.db.getTask(id)!;
    };
  };
  return { c, insert, stop, metAsks, answer, close, states, sends, sendWith };
};

describe("a wait whose conditions all met: a stage Task an old later one took over, and several met stops", () => {
  test("a later stage Task that ended more than a day ago still supersedes: only 片づける", async () => {
    const d = await daemon();
    try {
      const now = Date.now();
      d.insert("task_old", now - 15 * DAY, 7, "waits");
      d.stop("task_old", "s1", "", now - 15 * DAY, 7);
      d.insert("task_new", now - 10 * DAY, 7, "finished");
      expect((await d.metAsks()).map((a) => a.choices)).toEqual([["片づける"]]);
    } finally {
      await d.close();
    }
  });

  test("two met stops of different targets: one 片づける settles both, so neither is left waiting unasked", async () => {
    const d = await daemon();
    try {
      const now = Date.now();
      d.insert("task_two", now - 15 * DAY, null, "waits");
      d.stop("task_two", "s1", "a", now - 15 * DAY);
      d.stop("task_two", "s2", "b", now - 15 * DAY + 1000);
      const [first] = await d.metAsks();
      expect((await d.answer(first!.id, "片づける")).status).toBe(200);
      expect(d.c.db.getTask("task_two")!.outcome).toBe("finished");
      expect(await d.metAsks()).toHaveLength(0);
    } finally {
      await d.close();
    }
  });

  test("two open stops in one series: 片づける clears the question", async () => {
    const d = await daemon();
    try {
      const now = Date.now();
      d.insert("task_series", now - 15 * DAY, null, "waits");
      d.stop("task_series", "s1", "", now - 15 * DAY);
      d.stop("task_series", "s2", "", now - 15 * DAY + 1000);
      const [first] = await d.metAsks();
      expect((await d.answer(first!.id, "片づける")).status).toBe(200);
      expect(await d.metAsks()).toEqual([]);
    } finally {
      await d.close();
    }
  });

  test("two met stops: one 続ける sends one turn and records both resolved; a send that fails puts both back to waiting", async () => {
    const d = await daemon();
    try {
      const now = Date.now();
      d.insert("task_go", now - 15 * DAY, null, "waits");
      d.stop("task_go", "s1", "a", now - 15 * DAY);
      d.stop("task_go", "s2", "b", now - 15 * DAY + 1000);
      d.sendWith("no session");
      const [first] = await d.metAsks();
      expect((await d.answer(first!.id, "続ける")).status).toBe(409);
      expect(d.states("task_go")).toEqual({ "task_go/s1": "waiting", "task_go/s2": "waiting" });
      d.sendWith();
      const [again] = await d.metAsks();
      expect((await d.answer(again!.id, "続ける")).status).toBe(200);
      expect(d.sends).toHaveLength(1);
      expect(d.states("task_go")).toEqual({ "task_go/s1": "resolved", "task_go/s2": "resolved" });
      expect(await d.metAsks()).toEqual([]);
    } finally {
      await d.close();
    }
  });

  test("a later stage Task that starts after the question was read: 続ける is refused, nothing is sent or written", async () => {
    const d = await daemon();
    try {
      const now = Date.now();
      d.insert("task_first", now - 15 * DAY, 8, "waits");
      d.stop("task_first", "s1", "", now - 15 * DAY, 8);
      d.sendWith();
      const [ask] = await d.metAsks();
      expect(ask!.choices).toEqual(["続ける", "片づける"]);
      d.insert("task_later", now - DAY, 8, "finished");
      const r = await d.answer(ask!.id, "続ける");
      // the question read again at the answer offers only 片づける
      expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, "選択肢が変わりました"]);
      expect(d.sends).toEqual([]);
      expect(d.states("task_first")).toEqual({ "task_first/s1": "waiting" });
    } finally {
      await d.close();
    }
  });
});
