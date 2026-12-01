// One Task, one place (op + target). A permission stop "first" with no grant is answered by an unrelated tool approval; a
// second no-grant stop "carried" copies that answer. Both are closed, a decision stop gets a newer approval's answer, then
// the runner reports "carried" again with grant G and stops there once more under a new id with G. No one answered G, so
// its question should stay the person's. The control skips the first approval.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, j, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { StopReport } from "./stops.ts";

const G = "git push を origin の sb/x にすることだけ許可します";

type Row = { kind: string; state: string; needs: string; grant: string | null; answers: string[]; task?: { id: string } };

async function run(firstApproval: boolean) {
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
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), ...NO_HISTORY });
  const c = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, gh: NO_GH, judge: async () => ({ result: "finished", reason: "done", runner: "claude", model: "m" }) });
  try {
    const b = `http://127.0.0.1:${c.server.port}`;
    const t = await fetch(`${b}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "t", prompt: "p", runner: "claude" }) }).then(j);
    await waitFor(async () => c.db.getTask(t.id)!.status === "running" && !!emit);
    const record = async (id: string, reason: "permission" | "decision", state: "waiting" | "resolved", grant?: string) => {
      expect(c.tasks.recordStop(t.id, StopReport.parse({ id, op: "git push", target: "origin", reason, evidence: "CI", state, ...(grant ? { grant } : {}) }), "runner")).toMatchObject({ ok: true });
      await Bun.sleep(5);
    };
    const approve = async (id: string) => {
      emit({ t: "permission.ask", id, kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "waiting");
      expect((await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", body: JSON.stringify({ id, decision: "allow" }) })).status).toBe(200);
      await waitFor(async () => c.db.getTask(t.id)!.status === "running");
      await Bun.sleep(5);
    };
    await record("first", "permission", "waiting");
    if (firstApproval) await approve("perm1");
    await record("carried", "permission", "waiting");
    await record("first", "permission", "resolved");
    await record("carried", "permission", "resolved");
    await record("other", "decision", "waiting");
    await approve("perm2");
    await record("carried", "permission", "waiting", G);
    await record("second", "permission", "waiting", G);
    emit({ t: "session.end", status: "ok", summary: "stopped" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    await Bun.sleep(100);
    const g = ((await fetch(`${b}/api/asks`).then(j)).asks as Row[]).find((a) => a.kind === "stop" && a.task?.id === t.id && a.grant === G);
    return g && { state: g.state, needs: g.needs, grant: g.grant, answers: g.answers };
  } finally {
    await c.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

const OPEN = { state: "open", needs: "person", grant: G, answers: ["grant", "text"] };

describe("a carried answer on a stop later reported with a grant", () => {
  test("control: no first approval — grant G is the person's open question", async () => {
    expect(await run(false)).toEqual(OPEN);
  });

  test("with the first approval — nobody answered G, so it stays the person's open question", async () => {
    expect(await run(true)).toEqual(OPEN);
  });
});
