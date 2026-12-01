// Turn 1 reports one stop that carries a job#1 condition. Turn 2 follows a bare send: the runner reports no stop,
// asks one tool approval and ends with a question in prose. Job 1 ends while the approval is open, so the daemon
// (`meetJobConditions`, what the job's onFinish calls) writes the old stop again. The runner reported nothing during
// the wait, so the later turn should still be judged. The control is the same turn 2 with no job ending.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, j, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { meetJobConditions } from "./depends-resume.ts";
import { StopReport } from "./stops.ts";

async function run(jobEndsDuringWait: boolean) {
  const home = mkdtempSync(join(tmpdir(), "sb-review-"));
  let emit!: (ev: AgentEvent) => void;
  const say = (text: string) => emit({ t: "message.delta", role: "user", text });
  const adapter: RunnerAdapter = {
    id: "claude",
    async detect() {
      return { available: true, version: "fake" };
    },
    start(o, e) {
      emit = e;
      queueMicrotask(() => {
        e({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: o.cwd });
        e({ t: "message.delta", role: "user", text: o.prompt });
      });
      return {
        send: (text: string) => queueMicrotask(() => (e({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: o.cwd }), say(text))),
        respondPermission: (id, decision) => e({ t: "permission.resolved", id, decision, by: "user" }),
        abort: async () => undefined,
        close: async () => undefined,
        exited: new Promise<number | null>(() => undefined),
      };
    },
  };
  let judged = 0;
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), ...NO_HISTORY });
  const c = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, gh: NO_GH, judge: async () => (judged++, { result: "needs_action", reason: "asks", runner: "claude", model: "m" }) });
  try {
    const b = `http://127.0.0.1:${c.server.port}`;
    const t = await fetch(`${b}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "t", prompt: "p", runner: "claude" }) }).then(j);
    await waitFor(async () => c.db.getTask(t.id)!.status === "running" && !!emit);
    expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "jobstop", op: "build", target: "repo", reason: "transient", evidence: "waits for the job", conditions: [{ key: "job#1", value: "running", met: false }] }))).toMatchObject({ ok: true });
    emit({ t: "session.end", status: "ok", summary: "stopped" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    await c.tasks.send(t.id, "続けてください", { answers: () => false }); // a bare call (WebSocket / `from`): answers no stop
    await waitFor(async () => c.db.getTask(t.id)!.status === "running");
    expect(c.db.getTask(t.id)!.outcome).toBe("unknown");
    emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "waiting");
    if (jobEndsDuringWait) meetJobConditions({ db: c.db, tasks: c.tasks, taskId: t.id, jobId: 1 });
    expect((await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) })).status).toBe(200);
    await waitFor(async () => c.db.getTask(t.id)!.status === "running");
    emit({ t: "message.delta", role: "assistant", text: "A と B のどちらにしますか？" });
    emit({ t: "session.end", status: "ok", summary: "A と B のどちらにしますか？" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    await Bun.sleep(200);
    return { outcome: c.db.getTask(t.id)!.outcome, judged };
  } finally {
    await c.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("an older stop the daemon writes again during an approval's wait", () => {
  test("control: no job ends — the later turn is judged", async () => {
    expect(await run(false)).toEqual({ outcome: "needs_action", judged: 1 });
  });

  test("the job ends during the wait — the later turn is still judged", async () => {
    expect(await run(true)).toEqual({ outcome: "needs_action", judged: 1 });
  });
});
