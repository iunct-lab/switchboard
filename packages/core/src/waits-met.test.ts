// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Ask, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import type { BacklogSnapshotEntry } from "./db.ts";
import { dependsResumePrompt, resumeDepends } from "./depends-resume.ts";
import { startServer } from "./server.ts";
import { WAIT_CLEAR_CHOICE, WAIT_CONTINUE_CHOICE, WAIT_STOPPED_ACTION } from "./waits.ts";

/* A wait whose conditions all met and that nothing resumed: the question 続ける / 片づける, answered through POST /api/asks/answer on a real daemon. */

const DAY = 86_400_000;
const ISSUE5_CLOSED = { objectKind: "issue" as const, externalId: "I_5", remote: { number: 5, title: "", url: "", state: "CLOSED", stateReason: null, body: "", labels: [], milestone: null, parent: null, subIssues: [], createdAt: "", updatedAt: "", closedAt: null }, fetchState: "fetched" } as BacklogSnapshotEntry;
const KEY = { service: "github" as const, host: "github.com", repository: "acme/app" };

/** A daemon with one Task whose turn ended on a `decision` stop whose condition (`issue#5`) is met since 15 days; `sends` are the turns its runner got after the first. */
const metDaemon = async () => {
  const h = mkdtempSync(join(tmpdir(), "sb-waits-met-"));
  const sends: string[] = [];
  const turn: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "session.end", status: "ok", summary: "done" }];
  const runner = {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(_opts, e) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const play = () => queueMicrotask(() => turn.forEach(e));
      play();
      return { send: (text: string) => (sends.push(text), play()), respondPermission: () => undefined, abort: async () => resolveExit(null), close: async () => resolveExit(0), exited } as RunnerSession;
    },
  } as RunnerAdapter;
  const never = () => new Promise<never>(() => undefined);
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", SWITCHBOARD_CLAUDE_PROJECTS: join(h, "no-claude-projects"), SWITCHBOARD_HISTORY_POLL_MS: "0" }), [runner], { port: 0, waitCheckMs: 20, judge: never, rubricJudge: never, titleSuggester: never, gh: async () => ({ code: 1, stdout: "", stderr: "no gh in this test" }) });
  const b = `http://127.0.0.1:${c.server.port}`;
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 150 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 20));
    expect(await ok()).toBe(true);
  };
  const metAsks = async (): Promise<Ask[]> => ((await (await fetch(`${b}/api/asks`)).json()) as { asks: Ask[] }).asks.filter((a) => a.id.startsWith("waitmet:") && a.state === "open");
  const answer = (id: string, choice: string) => fetch(`${b}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, answer: { kind: "choice", choice } }) });
  c.db.upsertWorkspace({ id: "ws_app", name: "app", path: h, kind: "repo" });
  c.db.setWorkspaceBacklogSource("ws_app", { ...KEY, project: { owner: "acme", number: 1 }, private: true });
  const t = c.tasks.create({ cwd: h, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
  await until(() => c.db.getTask(t.id)!.status === "done");
  const came = Date.now() - 15 * DAY;
  c.db.appendEvent(t.id, { t: "stop.record", stop: { id: `${t.id}/s1`, work: { workspaceId: "ws_app", issue: null, taskId: t.id }, op: "analyze", target: "", reason: "decision", evidence: "", safety: "unknown", conditions: [{ key: "issue#5", value: "closed", met: true }], answer: null, actions: [], state: "waiting", at: came } });
  c.db.sqlite.query("UPDATE tasks SET outcome = 'waits' WHERE id = ?").run(t.id);
  await until(async () => (await metAsks()).length === 1);
  const [ask] = await metAsks();
  const stopNow = () => c.db.listStopRecords([t.id]).at(-1)!;
  const resume = () => resumeDepends({ db: c.db, tasks: c.tasks, workspaceId: "ws_app", now: Date.now() });
  const close = async () => {
    await c.stop();
    rmSync(h, { recursive: true, force: true });
  };
  return { c, t, ask: ask!, sends, metAsks, answer, stopNow, resume, until, close };
};

describe("the daemon: a wait whose conditions all met is answered 続ける or 片づける", () => {
  test("the question stands, with both choices, for a Task whose wait is not stored any more", async () => {
    const d = await metDaemon();
    try {
      expect(d.c.db.getTask(d.t.id)!.waits).toBeNull();
      expect(d.ask).toMatchObject({ kind: "wait", needs: "person", choices: ["続ける", "片づける"], answers: ["choice"], task: { id: d.t.id } });
      expect(d.ask.reason).toContain("条件が済んだ: Issue #5 が");
      // an answer that is not one of the two choices writes nothing
      const refused = await d.answer(d.ask.id, "止める");
      expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([409, "選択肢が変わりました"]);
      expect(d.stopNow()).toMatchObject({ state: "waiting", actions: [] });
    } finally {
      await d.close();
    }
  });

  test("続ける: the stop is recorded resolved and one turn is sent; a second answer, and the next resumeDepends, send nothing", async () => {
    const d = await metDaemon();
    try {
      const rs = await Promise.all([d.answer(d.ask.id, WAIT_CONTINUE_CHOICE), d.answer(d.ask.id, WAIT_CONTINUE_CHOICE)]);
      // the second answer gets the first one's stored result (a resend whose reply was lost): nothing is written or sent twice
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
      await d.until(() => d.sends.length === 1);
      expect(d.sends[0]).toEndWith(dependsResumePrompt(["issue#5"]));
      expect(d.stopNow()).toMatchObject({ id: `${d.t.id}/s1`, state: "resolved", actions: [{ what: expect.stringContaining("利用者が続けると答えた"), ok: true }] });
      expect(await d.metAsks()).toEqual([]);
      // the Issue is closed in the records and the daemon looks again: the stop is not open, so no second turn
      d.c.db.putBacklogSnapshot(KEY, { records: [ISSUE5_CLOSED], cursor: null, syncedAt: Date.now() });
      expect(await d.resume()).toEqual([]);
      // and an answer again later, from a tab left open
      expect((await d.answer(d.ask.id, WAIT_CONTINUE_CHOICE)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 60));
      expect(d.sends).toHaveLength(1);
    } finally {
      await d.close();
    }
  });

  test("続ける that cannot be sent puts the stop back to waiting with the reason, and the question stands again", async () => {
    const d = await metDaemon();
    try {
      d.c.tasks.send = async () => {
        throw new Error("no session");
      };
      const r = await d.answer(d.ask.id, WAIT_CONTINUE_CHOICE);
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toContain("no session");
      expect(d.stopNow()).toMatchObject({ state: "waiting", actions: [{ what: "続きを送れなかった: no session", ok: false }] });
      await d.until(async () => (await d.metAsks()).length === 1);
    } finally {
      await d.close();
    }
  });

  test("片づける: the stop is resolved as 止める does, nothing is sent, and the Task is finished", async () => {
    const d = await metDaemon();
    try {
      const r = await d.answer(d.ask.id, WAIT_CLEAR_CHOICE);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ask: { id: d.ask.id, state: "answered", answers: [] }, already: false });
      expect(d.stopNow()).toMatchObject({ state: "resolved", actions: [{ what: expect.stringContaining(WAIT_STOPPED_ACTION), ok: true }] });
      expect(d.c.db.getTask(d.t.id)!.outcome).toBe("finished");
      expect(await d.metAsks()).toEqual([]);
      expect(await d.resume()).toEqual([]);
      await new Promise((r) => setTimeout(r, 40));
      expect(d.sends).toEqual([]);
    } finally {
      await d.close();
    }
  });
});
