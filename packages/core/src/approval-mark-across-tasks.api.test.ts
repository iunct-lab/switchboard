// Two Tasks of one schedule (one work, so a new stop copies an answer across them) at one place (op + target + reason).
// Task B shows a grant. Task A records a stop with no grant and the person allows an unrelated tool of A. B then stops
// there with no grant and with the grant again, each under a new id. No one answered the grant: B's question should stay
// the person's, with the grant answer. The control has no approval.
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
  const emits: Array<(ev: AgentEvent) => void> = [];
  const adapter: RunnerAdapter = {
    id: "claude",
    async detect() {
      return { available: true, version: "fake" };
    },
    start(o, e) {
      emits.push(e);
      const n = emits.length;
      queueMicrotask(() => {
        e({ t: "session.start", runner: "claude", runnerSessionId: `s${n}`, cwd: o.cwd });
        e({ t: "message.delta", role: "user", text: o.prompt });
      });
      return { send: () => undefined, respondPermission: (id, decision) => e({ t: "permission.resolved", id, decision, by: "user" }), abort: async () => undefined, close: async () => undefined, exited: new Promise<number | null>(() => undefined) };
    },
  };
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_KNOWLEDGE: join(home, "knowledge"), ...NO_HISTORY });
  const c = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, gh: NO_GH, judge: async () => ({ result: "finished", reason: "done", runner: "claude", model: "m" }) });
  try {
    const b = `http://127.0.0.1:${c.server.port}`;
    const create = async (title: string) => {
      const before = emits.length;
      const t = await fetch(`${b}/api/tasks`, { method: "POST", body: JSON.stringify({ cwd: home, title, prompt: "p", runner: "claude" }) }).then(j);
      await waitFor(async () => c.db.getTask(t.id)!.status === "running" && emits.length > before);
      c.db.sqlite.query("UPDATE tasks SET schedule_id = 'sch_review' WHERE id = ?").run(t.id);
      return { id: t.id as string, emit: emits.at(-1)! };
    };
    const a = await create("a");
    const other = await create("b");
    const record = async (taskId: string, id: string, grant?: string) => {
      expect(c.tasks.recordStop(taskId, StopReport.parse({ id, op: "git push", target: "origin", reason: "permission", evidence: "refused", safety: "before-effect", ...(grant ? { grant } : {}) }), "runner")).toMatchObject({ ok: true });
      await Bun.sleep(5);
    };
    await record(other.id, "grant1", GRANT);
    await record(a.id, "plain");
    if (withApproval) {
      a.emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: { file_path: join(home, "x") }, detail: "x" });
      await waitFor(async () => c.db.getTask(a.id)!.status === "waiting");
      expect((await fetch(`${b}/api/tasks/${a.id}/permission`, { method: "POST", body: JSON.stringify({ id: "perm1", decision: "allow" }) })).status).toBe(200);
      await waitFor(async () => c.db.getTask(a.id)!.status === "running");
      await Bun.sleep(5);
    }
    await record(other.id, "plain2");
    await record(other.id, "grant2", GRANT);
    const ask = ((await fetch(`${b}/api/asks`).then(j)).asks as Array<{ kind: string; state: string; needs: string; grant: string | null; answers: string[]; task?: { id: string } }>).find((x) => x.kind === "stop" && x.task?.id === other.id);
    return ask && { state: ask.state, needs: ask.needs, grant: ask.grant, answers: ask.answers };
  } finally {
    await c.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

const OPEN = { state: "open", needs: "person", grant: GRANT, answers: ["grant", "text"] };

describe("a grant stop of one Task after an unrelated tool approval in another Task of the same work", () => {
  test("control: no approval — it is the person's open question", async () => {
    expect(await run(false)).toEqual(OPEN);
  });

  test("with an approval — nobody answered the grant, so it stays the person's open question", async () => {
    expect(await run(true)).toEqual(OPEN);
  });
});
