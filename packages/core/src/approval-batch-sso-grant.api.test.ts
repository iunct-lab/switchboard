// A Task holds a permission stop showing grant G and a newer auth stop, so it is in the SSO batch. The batch's one press
// carries no grant, so it should leave the grant stop without an answer.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, j, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { StopReport } from "./stops.ts";

const G = "git push を origin の sb/x にすることだけ許可します";

describe("the SSO batch press", () => {
  test("leaves a stop showing a grant unanswered", async () => {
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
        return { send: (text: string) => e({ t: "message.delta", role: "user", text }), respondPermission: () => undefined, abort: async () => undefined, close: async () => undefined, exited: new Promise<number | null>(() => undefined) };
      },
    };
    const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), ...NO_HISTORY });
    const c = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, gh: NO_GH, judge: async () => ({ result: "finished", reason: "done", runner: "claude", model: "m" }) });
    try {
      const b = `http://127.0.0.1:${c.server.port}`;
      const t = await fetch(`${b}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "t", prompt: "p", runner: "claude" }) }).then(j);
      await waitFor(async () => c.db.getTask(t.id)!.status === "running" && !!emit);
      expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "pm", op: "git push", target: "origin", reason: "permission", evidence: "refused", state: "waiting", grant: G }), "runner")).toMatchObject({ ok: true });
      await Bun.sleep(5);
      expect(c.tasks.recordStop(t.id, StopReport.parse({ id: "sso", op: "aws sso login", target: "profile", reason: "auth", evidence: "expired", state: "waiting" }), "runner")).toMatchObject({ ok: true });
      emit({ t: "session.end", status: "ok", summary: "stopped" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "done");
      await Bun.sleep(100);
      const res = await fetch(`${b}/api/asks/answer`, { method: "POST", body: JSON.stringify({ id: "batch:sso", answer: { kind: "allow" } }) });
      expect(res.status).toBe(200);
      await Bun.sleep(100);
      const last = (id: string) => c.db.listStopRecords([t.id]).filter((r) => r.id === `${t.id}/${id}`).at(-1)!;
      expect(last("sso").answer?.ref).toStartWith("seq:");
      expect(last("pm").answer ?? null).toBeNull();
    } finally {
      await c.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
