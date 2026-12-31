import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskLane, type AgentEvent, type Ask, type AskQuestion, type OverviewSummary, type RunnerAdapter, type StartOptions } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";
import { parseSummary, type summarizeTask } from "./task-summary.ts";

// Every Task the Tasks list puts in 要対応 has a question of the person's in the asks list, however old it is and
// whether or not anything was recorded for it; the line made for one with none is answered in text.
describe("a Task that needs the person has a question in the list", () => {
  const START: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-r", cwd: "/tmp" };
  const END: AgentEvent = { t: "session.end", status: "ok", summary: "終わった" };
  const QUESTION: AskQuestion = { header: null, question: "続けるか", options: [{ label: "A", description: null }, { label: "B", description: null }], multiSelect: false };
  const scripts: Record<string, AgentEvent[]> = {
    approve: [START, { t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", detail: "ls" }],
    fail: [START, { t: "session.end", status: "error", summary: "失敗した" }],
    ask: [START, { t: "question.ask", id: "q1", questions: [QUESTION] }, END],
  };
  const post = (b: string, path: string, body: unknown) => fetch(`${b}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: b, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });

  test("approval, question tool, no record (also 48 hours old), failed: each is in the asks; a finished Task is not; a text reply reaches the Task", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-reply-asks-"));
    const sends: string[] = [];
    const starts: StartOptions[] = [];
    const adapter: RunnerAdapter = {
      ...fakeAdapter([START, END]),
      start: (o, emit) => fakeAdapter(scripts[o.prompt] ?? [START, END], { sends, starts }).start(o, emit),
    };
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    try {
      const make = async (title: string, prompt: string, outcome: string | null) => {
        const t = c.tasks.create({ cwd: h, title, prompt, runner: "claude" });
        await waitFor(async () => ["done", "waiting", "error"].includes(c.db.getTask(t.id)!.status));
        if (outcome) c.db.updateTask(t.id, { outcome: outcome as never });
        return t;
      };
      const approval = await make("承認", "approve", null);
      const question = await make("質問", "ask", "needs_action");
      const bare = await make("記録なし", "bare", "needs_action");
      const old = await make("古い", "old", "needs_action");
      const failed = await make("失敗", "fail", null);
      const finished = await make("完了", "fin", "finished");
      c.db.updateTask(old.id, { updatedAt: Date.now() - 48 * 3_600_000 });

      const tasks = ((await fetch(`${b}/api/tasks`).then(j)) as Array<{ id: string; status: string; reviewedAt: number | null; outcome: string; queuedAt: number | null; resumeAt: number | null }>).filter((t) => taskLane(t as never) === "needs").map((t) => t.id);
      expect(tasks).toEqual(expect.arrayContaining([approval.id, question.id, bare.id, old.id, failed.id]));
      expect(tasks).not.toContain(finished.id);
      const asks = ((await fetch(`${b}/api/asks`).then(j)) as { asks: Array<{ id: string; state: string; needs: string; kind: string; reason: string | null; answers: string[]; task: { id: string } | null }> }).asks;
      const answerable = new Set(asks.filter((a) => a.needs === "person" && a.state === "open").map((a) => a.task?.id));
      for (const id of tasks) expect(answerable.has(id)).toBe(true);
      expect(answerable.has(finished.id)).toBe(false);
      expect(asks.find((a) => a.task?.id === failed.id && a.id.startsWith("reply:"))).toMatchObject({ reason: "失敗", answers: ["text"] });

      const line = asks.find((a) => a.task?.id === bare.id && a.id.startsWith("reply:"))!;
      expect(line).toMatchObject({ kind: "check", answers: ["text"] });
      const res = await post(b, "/api/asks/answer", { id: line.id, answer: { kind: "text", text: "進めてください" } });
      expect(res.status).toBe(200);
      await waitFor(async () => [...sends, ...starts.map((x) => x.prompt)].some((s) => s.includes("進めてください")));
      await waitFor(async () => !((await fetch(`${b}/api/asks`).then(j)) as { asks: Array<{ id: string; state: string }> }).asks.some((a) => a.id === line.id && a.state === "open"));
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("tier: what allows something is answerable now whatever the summary reads, and every Task that needs the person keeps its line in any tier", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-tier-asks-"));
    const stop = { id: "g", op: "ask", target: "実行", reason: "permission", evidence: "マージしてよいか", grant: "PR #12 をマージしてよい" };
    const stopped: AgentEvent[] = [START, { t: "message.delta", role: "assistant", text: `\n\`\`\`switchboard-stop\n${JSON.stringify(stop)}\n\`\`\`\n` }, END];
    // the reply is said, so that each of these turns has something to summarize
    const said: AgentEvent = { t: "message.delta", role: "assistant", text: "実機で確認してください" };
    const turns: Record<string, AgentEvent[]> = { approve: scripts.approve!, fail: scripts.fail!, ask: [START, said, { t: "question.ask", id: "q1", questions: [QUESTION] }, END], granted: stopped };
    const adapter: RunnerAdapter = { ...fakeAdapter([START, END]), start: (o, emit) => fakeAdapter(turns[o.prompt] ?? [START, said, END]).start(o, emit) };
    // by the Task's title: no question found, work first, or a summary that cannot be made; the others read "work first" too
    const summarize = (async (input) => {
      if (input.title === "unread") throw new Error("no summary");
      const ask = input.title === "none" ? null : { question: "確認しましたか", choices: [], hands: true };
      return { now: "待ち", next: "", done: [], changes: [], ask, runner: "claude", model: "m" } satisfies OverviewSummary & { runner: "claude"; model: string };
    }) as typeof summarizeTask;
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, summarize, judge: async () => ({ result: "needs_action" as const, reason: "確認を求めている", runner: "claude" as const, model: "m" }) });
    const b = `http://127.0.0.1:${c.server.port}`;
    try {
      const make = async (title: string, prompt: string) => {
        const t = c.tasks.create({ cwd: h, title, prompt, runner: "claude" });
        await waitFor(async () => ["done", "waiting", "error"].includes(c.db.getTask(t.id)!.status));
        if (c.db.getTask(t.id)!.status === "done") {
          await waitFor(async () => c.db.getTask(t.id)!.judgingAt === null && (c.db.taskSummary(t.id)?.summary != null || c.db.taskSummary(t.id)?.error != null));
          c.db.updateTask(t.id, { outcome: "needs_action" });
        }
        return t.id;
      };
      const ids = { approval: await make("approval", "approve"), question: await make("question", "ask"), granted: await make("granted", "granted"), hands: await make("hands", "bare"), none: await make("none", "bare"), unread: await make("unread", "bare"), failed: await make("failed", "fail") };
      const lane = ((await fetch(`${b}/api/tasks`).then(j)) as Array<{ id: string }>).filter((t) => taskLane(t as never) === "needs").map((t) => t.id);
      expect(new Set(lane)).toEqual(new Set(Object.values(ids)));
      const mine = ((await fetch(`${b}/api/asks`).then(j)) as { asks: Ask[] }).asks.filter((a) => a.needs === "person" && a.state === "open" && a.task);
      expect(mine).toHaveLength(lane.length);
      expect(Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, mine.filter((a) => a.task!.id === id).map((a) => a.tier)]))).toEqual({ approval: ["now"], question: ["now"], granted: ["now"], hands: ["hands"], none: ["none"], unread: ["now"], failed: ["now"] });
      expect(mine.map((a) => a.tier)).toEqual([...mine].map((a) => a.tier).sort((x, y) => ["now", "hands", "none"].indexOf(x!) - ["now", "hands", "none"].indexOf(y!)));
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("tier: a summary made mid-turn after the reply has not read it, so its question stays answerable now, and a start does not make it again", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-tier-mid-"));
    // the turn ends with a question while its background job runs on, and the job's tool call makes a summary mid-turn
    const script: AgentEvent[] = [START, { t: "message.delta", role: "assistant", text: "どちらにしますか" }, { t: "background", count: 1, jobs: ["job"] }, END];
    let later!: (ev: AgentEvent) => void;
    const adapter: RunnerAdapter = {
      ...fakeAdapter(script),
      start: (o, emit) => {
        later = emit;
        return fakeAdapter(script, { lingers: true }).start(o, emit);
      },
    };
    const ended: boolean[] = [];
    const summarize = (async (input) => {
      ended.push(input.turnEnded);
      return { ...parseSummary(JSON.stringify({ now: "待ち", ask: null }), input.turnEnded), runner: "claude", model: "m" };
    }) as typeof summarizeTask;
    const start = () => startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, summarize, judge: async () => ({ result: "needs_action" as const, reason: "確認を求めている", runner: "claude" as const, model: "m" }) });
    let c = await start();
    const tiers = async (id: string) => ((await fetch(`http://127.0.0.1:${c.server.port}/api/asks`).then(j)) as { asks: Ask[] }).asks.filter((a) => a.task?.id === id).map((a) => a.tier);
    try {
      const b = `http://127.0.0.1:${c.server.port}`;
      const res = await fetch(`${b}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json", origin: b, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ overview: { everyToolCalls: 1 } }) });
      expect(res.status).toBe(200);
      const { id } = c.tasks.create({ cwd: h, title: "bg", prompt: "bg", runner: "claude" });
      await waitFor(async () => c.db.getTask(id)!.status === "background" && c.db.taskSummary(id)?.summary != null);
      const read = c.db.taskSummary(id)!.seq;
      later({ t: "tool.call", id: "bg1", name: "Read", input: {}, summary: "x" });
      await waitFor(async () => c.db.taskSummary(id)!.seq > read);
      expect(ended.at(-1)).toBe(false);
      later({ t: "background", count: 0 });
      await waitFor(async () => c.db.getTask(id)!.status === "done" && c.db.getTask(id)!.judgingAt === null);
      c.db.updateTask(id, { outcome: "needs_action" });
      expect(await tiers(id)).toEqual(["now"]);
      await c.stop();
      const made = ended.length;
      c = await start();
      await Bun.sleep(400);
      expect(ended).toHaveLength(made);
      expect(await tiers(id)).toEqual(["now"]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});
