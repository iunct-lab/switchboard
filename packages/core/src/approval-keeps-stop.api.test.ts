// A stop that shows a grant, recorded during a turn, then an unrelated tool approval answered, then the turn ends:
// the stop has no answer, so it should still be the person's open question. The control is the same turn with no approval.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, j, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { StopReport } from "./stops.ts";

const GRANT = "git push を origin の sb/x にすることだけ許可します";

async function run(withApproval: boolean) {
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
    expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "git push", target: "origin", reason: "permission", evidence: "refused", safety: "before-effect", grant: GRANT }))).toMatchObject({ ok: true });
    expect(c.db.getTask(t.id)!.outcome).toBe("needs_action");
    if (withApproval) {
      emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "waiting");
      expect((await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) })).status).toBe(200);
      await waitFor(async () => c.db.getTask(t.id)!.status === "running");
    }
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

describe("a grant stop after a tool approval", () => {
  test("control: no approval — the stop stays the person's open question", async () => {
    expect(await run(false)).toMatchObject({ answer: null, outcome: "needs_action", ask: { state: "open", needs: "person", grant: GRANT } });
  });

  test("with an approval — the unanswered stop stays the person's open question", async () => {
    expect(await run(true)).toMatchObject({ answer: null, outcome: "needs_action", ask: { state: "open", needs: "person", grant: GRANT } });
  });
});
