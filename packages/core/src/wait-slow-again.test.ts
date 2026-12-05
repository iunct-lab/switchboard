// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ask, AskList, RunnerAdapter, RunnerId, RunnerSession } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { startServer } from "./server.ts";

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

describe("slow wait asked again", () => {
  test("止める, then the Task stops on the same running job again: the new question takes its answer", async () => {
    const home = mkdtempSync(join(tmpdir(), "sb-again-"));
    const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(home, "history"), SWITCHBOARD_HISTORY_POLL_MS: "0" });
    const core = await startServer(cfg, [runner("claude"), runner("codex")], { port: 0, waitCheckMs: 20, judge: never, rubricJudge: never, titleSuggester: never, gh: async () => ({ code: 1, stdout: "", stderr: "no gh" }) });
    try {
      core.db.upsertWorkspace({ id: "ws_app", name: "app", path: home, kind: "repo" });
      const base = `http://127.0.0.1:${core.server.port}`;
      const now = Date.now();
      const job = (taskId: string, startedAt: number, ran: number | null) => {
        const j = core.db.insertJob({ kind: "review", taskId, pr: 2, runner: null, cwd: "/w", startedAt, repo: "o/r", head: null, as: null, kinds: [] });
        if (ran !== null) core.db.finishJob(j.id, { status: "pass", exitCode: 0, summary: "", endedAt: startedAt + ran });
        return j;
      };
      for (let i = 0; i < 25; i++) job("other", now - 86_400_000 - i * 2 * MIN, MIN);
      const t = core.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
      for (let n = 0; n < 150 && core.db.getTask(t.id)!.status !== "done"; n++) await Bun.sleep(20);
      const j = job(t.id, now - 120 * MIN, null);
      const waitOn = (sid: string, at: number) => {
        core.db.appendEvent(t.id, { t: "stop.record", stop: { id: `${t.id}/${sid}`, work: { workspaceId: "ws_app", issue: null, taskId: t.id }, op: "wait", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: [{ key: `job#${j.id}`, value: "open", met: false }], answer: null, actions: [], state: "waiting", at } });
        core.db.sqlite.query("UPDATE tasks SET outcome = 'waits' WHERE id = ?").run(t.id);
      };
      const odd = async (): Promise<Ask | undefined> => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks.find((a) => a.id.startsWith("waitodd:") && a.state === "open");
      const answer = async (id: string) => {
        const r = await fetch(`${base}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, answer: { kind: "choice", choice: "止める" } }) });
        return { status: r.status, already: ((await r.json()) as { already?: boolean }).already };
      };
      waitOn("s1", now - 100 * MIN);
      await Bun.sleep(200);
      const first = (await odd())!;
      expect(await answer(first.id)).toEqual({ status: 200, already: false });
      // the Task goes on and stops on the same job again
      waitOn("s2", Date.now());
      await Bun.sleep(200);
      const second = (await odd())!;
      expect(await answer(second.id)).toEqual({ status: 200, already: false });
      expect(await odd()).toBeUndefined();
    } finally {
      await core.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
