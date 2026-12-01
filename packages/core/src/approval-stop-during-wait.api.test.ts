// A turn with no stop yet asks a tool approval; while the Task waits, it records a stop that shows a grant (a parallel
// task.note). The person allows the unrelated tool and the turn ends: the stop has no answer, so it should still be the
// person's open question. The control records the same stop just before the ask.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, j, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { StopReport } from "./stops.ts";

const GRANT = "git push を origin の sb/x にすることだけ許可します";

async function run(when: "before-ask" | "during-wait") {
  const home = mkdtempSync(join(tmpdir(), "sb-review-"));
  let emit!: (ev: AgentEvent) => void;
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
      return { send: () => undefined, respondPermission: (id, decision) => e({ t: "permission.resolved", id, decision, by: "user" }), abort: async () => undefined, close: async () => undefined, exited: new Promise<number | null>(() => undefined) };
    },
  };
  let judged = 0;
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), ...NO_HISTORY });
  const c = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, gh: NO_GH, judge: async () => (judged++, { result: "finished", reason: "done", runner: "claude", model: "m" }) });
  try {
    const b = `http://127.0.0.1:${c.server.port}`;
    const t = await fetch(`${b}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "t", prompt: "p", runner: "claude" }) }).then(j);
    await waitFor(async () => c.db.getTask(t.id)!.status === "running" && !!emit);
    // the runner reports it (its fence or task.note), as during the wait a runner working on in parallel does
    const record = () => expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "git push", target: "origin", reason: "permission", evidence: "refused", safety: "before-effect", grant: GRANT }), "runner")).toMatchObject({ ok: true });
    if (when === "before-ask") record();
    emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "waiting");
    if (when === "during-wait") record();
    expect((await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) })).status).toBe(200);
    await waitFor(async () => c.db.getTask(t.id)!.status === "running");
    emit({ t: "message.delta", role: "assistant", text: "done" });
    emit({ t: "session.end", status: "ok", summary: "done" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    await Bun.sleep(200);
    const ask = ((await fetch(`${b}/api/asks`).then(j)).asks as Array<{ kind: string; state: string; needs: string; grant: string | null; task?: { id: string } }>).find((a) => a.kind === "stop" && a.task?.id === t.id);
    return { answer: c.db.listStopRecords([t.id]).at(-1)!.answer ?? null, outcome: c.db.getTask(t.id)!.outcome, judged, ask: ask && { state: ask.state, needs: ask.needs, grant: ask.grant } };
  } finally {
    await c.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

const OPEN = { answer: null, outcome: "needs_action", judged: 0, ask: { state: "open", needs: "person", grant: GRANT } };

describe("a grant stop and an unrelated tool approval", () => {
  test("control: recorded before the ask — it stays the person's open question", async () => {
    expect(await run("before-ask")).toMatchObject(OPEN);
  });

  test("recorded while the Task waits on the approval — it stays the person's open question", async () => {
    expect(await run("during-wait")).toMatchObject(OPEN);
  });
});
