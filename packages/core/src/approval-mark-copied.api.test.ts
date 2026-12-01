// In one turn the runner records, at one place (same op + target + reason), a stop with no grant and then a stop showing a
// grant. The person allows an unrelated tool. The runner then stops there again under a new id with the same grant.
// No one answered that grant, so its question should stay the person's, with the grant answer. The control has no approval.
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
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), ...NO_HISTORY });
  const c = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, gh: NO_GH, judge: async () => ({ result: "finished", reason: "done", runner: "claude", model: "m" }) });
  try {
    const b = `http://127.0.0.1:${c.server.port}`;
    const t = await fetch(`${b}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title: "t", prompt: "p", runner: "claude" }) }).then(j);
    await waitFor(async () => c.db.getTask(t.id)!.status === "running" && !!emit);
    const record = async (id: string, grant?: string) => {
      expect(c.tasks.recordStop(t.id, StopReport.parse({ id, op: "git push", target: "origin", reason: "permission", evidence: "refused", safety: "before-effect", ...(grant ? { grant } : {}) }), "runner")).toMatchObject({ ok: true });
      await Bun.sleep(5);
    };
    await record("plain");
    await record("grant1", GRANT);
    if (withApproval) {
      emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "waiting");
      expect((await fetch(`${b}/api/tasks/${t.id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) })).status).toBe(200);
      await waitFor(async () => c.db.getTask(t.id)!.status === "running");
      await Bun.sleep(5);
    }
    await record("grant2", GRANT);
    const ask = ((await fetch(`${b}/api/asks`).then(j)).asks as Array<{ kind: string; state: string; needs: string; grant: string | null; answers: string[]; next: string | null; task?: { id: string } }>).find((a) => a.kind === "stop" && a.task?.id === t.id);
    const got = ask && { state: ask.state, needs: ask.needs, grant: ask.grant, answers: ask.answers };
    return got;
  } finally {
    await c.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

const OPEN = { state: "open", needs: "person", grant: GRANT, answers: ["grant", "text"] };

describe("a grant stop that comes again after an unrelated tool approval", () => {
  test("control: no approval — it is the person's open question", async () => {
    expect(await run(false)).toEqual(OPEN);
  });

  test("with an approval — nobody answered the grant, so it stays the person's open question", async () => {
    expect(await run(true)).toEqual(OPEN);
  });
});
