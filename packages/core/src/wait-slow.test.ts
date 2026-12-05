import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskLane, type Ask, type AskList, type RunnerAdapter, type RunnerId, type RunnerSession } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { startServer, type CoreServer } from "./server.ts";
import { stopMarks } from "./stops.ts";

const runner = (id: RunnerId): RunnerAdapter => ({
  id,
  detect: async () => ({ available: true, version: "fake" }),
  start(_o, emit) {
    let done!: (c: number | null) => void;
    const exited = new Promise<number | null>((r) => (done = r));
    queueMicrotask(() => emit({ t: "session.end", status: "ok", summary: "done" }));
    return { send: () => undefined, respondPermission: () => undefined, abort: async () => done(null), close: async () => done(0), exited } satisfies RunnerSession;
  },
});
const never = () => new Promise<never>(() => undefined);
const MIN = 60_000;

async function withCore(fn: (h: ReturnType<typeof helpers>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "sb-slow-"));
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
  const core = await startServer(cfg, [runner("claude"), runner("codex")], { port: 0, waitCheckMs: 20, judge: never, rubricJudge: never, titleSuggester: never, gh: async () => ({ code: 1, stdout: "", stderr: "no gh" }) });
  try {
    core.db.upsertWorkspace({ id: "ws_app", name: "app", path: home, kind: "repo" });
    await fn(helpers(core, home));
  } finally {
    await core.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

function helpers(core: CoreServer, home: string) {
  const base = `http://127.0.0.1:${core.server.port}`;
  const now = Date.now();
  const job = (taskId: string, startedAt: number, ran: number | null) => {
    const j = core.db.insertJob({ kind: "review", taskId, pr: 2, runner: null, cwd: "/w", startedAt, repo: "o/r", head: null, as: null, kinds: [] });
    if (ran !== null) core.db.finishJob(j.id, { status: "pass", exitCode: 0, summary: "", endedAt: startedAt + ran });
    return j;
  };
  for (let i = 0; i < 25; i++) job("other", now - 86_400_000 - i * 2 * MIN, MIN);
  const newTask = async () => {
    const t = core.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    for (let n = 0; n < 150 && core.db.getTask(t.id)!.status !== "done"; n++) await Bun.sleep(20);
    return t.id;
  };
  const waitOn = (id: string, keys: string[], at: number, issue: number | null = null) => {
    core.db.appendEvent(id, { t: "stop.record", stop: { id: `${id}/s1`, work: { workspaceId: "ws_app", issue, taskId: id }, op: "wait", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: keys.map((key) => ({ key, value: "open", met: false })), answer: null, actions: [], state: "waiting", at } });
    core.db.sqlite.query("UPDATE tasks SET outcome = 'waits' WHERE id = ?").run(id);
  };
  const asks = async () => ((await fetch(`${base}/api/asks`).then((r) => r.json())) as AskList).asks;
  const openOf = async (id: string): Promise<Ask[]> => (await asks()).filter((a) => a.task?.id === id && a.state === "open" && a.needs === "person");
  const lane = (id: string) => taskLane(core.db.getTask(id)!, stopMarks(core.db, [core.db.getTask(id)!], Date.now())[id], Date.now());
  return { core, base, now, job, newTask, waitOn, asks, openOf, lane };
}

describe("a wait longer than usual: a Task moved to 要対応 has its question, measured and named so the answer holds", () => {
  test("a job that already ended, the stop still waiting on an open PR: not slow, the Task stays 待機中", () =>
    withCore(async (h) => {
      const id = await h.newTask();
      const j = h.job(id, h.now - 120 * MIN, MIN);
      h.waitOn(id, [`job#${j.id}`, "pr#5"], h.now - 120 * MIN);
      await Bun.sleep(200);
      expect(h.lane(id)).toBe("waits");
    }));

  test("a superseded stage Task waiting on a job (no wait on record): not slow, the Task stays 待機中", () =>
    withCore(async (h) => {
      const id = await h.newTask();
      const newer = await h.newTask();
      for (const [t, at] of [[id, h.now - 200 * MIN], [newer, h.now - 100 * MIN]] as const) h.core.db.sqlite.query("UPDATE tasks SET stage_issue = 9, stage_action = 'complete', created_at = ? WHERE id = ?").run(at, t);
      const j = h.job(id, h.now - 120 * MIN, null);
      h.waitOn(id, [`job#${j.id}`], h.now - 120 * MIN, 9);
      await Bun.sleep(200);
      expect(h.lane(id)).toBe("waits");
    }));

  test("the reason's elapsed time is measured as slowAt is, from the job's start", () =>
    withCore(async (h) => {
      const id = await h.newTask();
      const j = h.job(id, h.now - 120 * MIN, null);
      h.waitOn(id, [`job#${j.id}`], h.now);
      await Bun.sleep(200);
      const [a] = (await h.asks()).filter((x) => x.id.startsWith("waitodd:"));
      expect(a!.reason).toContain("を 2 時間 待っている");
    }));

  test("another job of the kind ends while the question is open: the answer to the shown question is taken", () =>
    withCore(async (h) => {
      const id = await h.newTask();
      const j = h.job(id, h.now - 120 * MIN, null);
      h.waitOn(id, [`job#${j.id}`], h.now - 120 * MIN);
      await Bun.sleep(200);
      const [a] = (await h.asks()).filter((x) => x.id.startsWith("waitodd:"));
      for (let i = 0; i < 5; i++) h.job("other", h.now - 10 * MIN - i, 70_000);
      const r = await fetch(`${h.base}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: a!.id, answer: { kind: "choice", choice: "待ち続ける" } }) });
      expect(r.status).toBe(200);
    }));
});
