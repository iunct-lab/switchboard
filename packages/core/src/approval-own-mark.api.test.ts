// Turn 1 reports two stops: another runner's usage limit (`waits`) and a decision with no grant.
// Turn 2 is the daemon's resume: it reports no stop, asks one tool approval and ends with a question in prose.
// The approval marks the old decision stop (a record written during the wait); the later turn should still be judged.
// The control is the same turn 2 with no tool approval.
// The judge is called twice: turn 1 ended on a decision stop with no grant, so it is called for its question only (no judgement
// is written); `judgedResult` is written by turn 2's judgement alone.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, j, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { StopReport } from "./stops.ts";

async function run(withApproval: boolean) {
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
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "lim", op: "review", target: "codex", reason: "usage-limit", evidence: "limit", conditions: [{ key: "runner#codex", value: until, met: false }] }))).toMatchObject({ ok: true });
    expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "dec", op: "gh pr merge", target: "PR", reason: "decision", evidence: "CI" }))).toMatchObject({ ok: true });
    emit({ t: "session.end", status: "ok", summary: "stopped" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    await c.tasks.send(t.id, "[Switchboard 自動再開] 続けてください", { asResume: true });
    await waitFor(async () => c.db.getTask(t.id)!.status === "running");
    expect(c.db.getTask(t.id)!.outcome).toBe("unknown");
    if (withApproval) {
      emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "waiting");
      expect((await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) })).status).toBe(200);
      await waitFor(async () => c.db.getTask(t.id)!.status === "running");
    }
    emit({ t: "message.delta", role: "assistant", text: "A と B のどちらにしますか？" });
    emit({ t: "session.end", status: "ok", summary: "A と B のどちらにしますか？" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    await Bun.sleep(200);
    return { outcome: c.db.getTask(t.id)!.outcome, judged, judgedResult: c.db.getTask(t.id)!.judgedResult };
  } finally {
    await c.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("an older stop the approval marks, in a later turn", () => {
  test("control: no approval — the later turn is judged", async () => {
    expect(await run(false)).toEqual({ outcome: "needs_action", judged: 2, judgedResult: "needs_action" });
  });

  test("with an approval — the later turn is still judged", async () => {
    expect(await run(true)).toEqual({ outcome: "needs_action", judged: 2, judgedResult: "needs_action" });
  });
});
