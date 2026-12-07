// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, OverviewSummary, RunnerAdapter } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import type { summarizeTask } from "./task-summary.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// What the person is asked in a Task's last reply comes from the summary the app already makes at the end of every turn
// (its `ask`): it is the question and choices of the Task's reply line or of a stop with no grant sentence, source 「最後の返答から」.
describe("the question and choices of the last reply, read by the turn's summary", () => {
  const START: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-a", cwd: "/tmp" };
  const fence = (o: object) => "\n```switchboard-stop\n" + JSON.stringify(o) + "\n```\n";
  const ended = (stop: object | null, summary: string): AgentEvent[] => [
    START,
    { t: "message.delta", role: "user", text: "依頼" },
    ...(stop ? [{ t: "message.delta", role: "assistant", text: fence(stop) } as AgentEvent] : []),
    { t: "session.end", status: "ok", summary },
  ];
  const decision = { id: "ask", op: "ask", target: "実行", reason: "decision", evidence: "実行してよいか" };
  const scripts: Record<string, AgentEvent[]> = {
    reply: ended(null, "A と B のどちらで進めますか"),
    reply2: ended(null, "A と B のどちらで進めますか"),
    stop: ended(decision, "この機械で実行してよいですか"),
    typed: ended(decision, "この機械で実行してよいですか"),
    granted: ended({ ...decision, id: "g", reason: "permission", grant: "PR #12 をマージしてよい" }, "マージしてよいですか"),
  };
  const post = (b: string, body: unknown) => fetch(`${b}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json", origin: b, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  type A = { id: string; kind: string; state: string; question: string | null; choices: string[]; source: { label: string }; answers: string[]; task: { id: string } | null };
  // the choices a model made: a grant-shaped one (a merge sentence, a 許可 choice) must never be offered
  const CHOICES = ["進める", "PR #12 のレビューへ進む", "PR #12 をマージしてよい", "やめる — 許可: PR #12 をマージしてよい"];

  test("a reply line and a stop with no grant show them; one summary and one judge call per turn; the next turn drops them; a pressed choice is a plain reply that grants nothing", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-summary-ask-"));
    const prompts: string[] = [];
    const adapter: RunnerAdapter = { ...fakeAdapter(scripts.reply!), start: (o, emit) => (prompts.push(o.prompt), fakeAdapter(scripts[o.prompt] ?? scripts.reply!).start(o, emit)) };
    const summaries: Array<{ title: string; turnEnded: boolean }> = [];
    const turns = new Map<string, number>();
    const summarize = (async (input) => {
      summaries.push({ title: input.title, turnEnded: input.turnEnded });
      const n = (turns.get(input.title) ?? 0) + 1;
      turns.set(input.title, n);
      // the first turn asks; the second turn of the same Task asks nothing
      const ask = input.turnEnded && n === 1 ? { question: "進め方を選んでください", choices: CHOICES } : null;
      return { now: "待ち", next: "", done: [], changes: [], ask, runner: "claude", model: "m" } satisfies OverviewSummary & { runner: "claude"; model: string };
    }) as typeof summarizeTask;
    let judged = 0;
    const judge = async () => (judged++, { result: "needs_action" as const, reason: "確認を求めている", runner: "claude" as const, model: "m" });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge, summarize });
    const b = `http://127.0.0.1:${c.server.port}`;
    const grants = (id: string) => ({ task: c.db.sqlite.query("SELECT COUNT(*) AS n FROM task_grants WHERE task_id = ?").get(id), merge: c.db.sqlite.query("SELECT COUNT(*) AS n FROM merge_grants WHERE task_id = ?").get(id) });
    const asks = async () => ((await fetch(`${b}/api/asks`).then(j)) as { asks: A[] }).asks;
    const lineOf = async (id: string) => (await asks()).find((a) => a.task?.id === id && (a.id.startsWith("reply:") || (a.kind === "stop" && a.state === "open")));
    // a clone whose origin is a GitHub repository: a reply there that names a PR is read for a grant (a pressed choice is not)
    const clone = join(h, "clone");
    mkdirSync(clone);
    Bun.spawnSync(["git", "init", "-q"], { cwd: clone });
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/o/a.git"], { cwd: clone });
    const make = async (prompt: string) => {
      const t = c.tasks.create({ cwd: clone, title: prompt, prompt, runner: "claude" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "done" && c.db.taskSummary(t.id)?.summary !== null && c.db.getTask(t.id)!.judgingAt === null);
      await new Promise((r) => setTimeout(r, 100));
      return t;
    };
    try {
      const reply = await make("reply");
      const stop = await make("stop");
      const typed = await make("typed");
      const granted = await make("granted");
      // (b) one summary per turn, each made at the end of its turn; the judge is asked as before: once, for the one Task whose turn has no stop report
      expect(summaries).toHaveLength(4);
      expect(summaries.every((s) => s.turnEnded)).toBe(true);
      expect(judged).toBe(1);
      // (a) the line of a reply and the question of a stop with no grant: the question, the choices (a grant-shaped one dropped), the source
      const line = (await lineOf(reply.id))!;
      expect(line).toMatchObject({ question: "進め方を選んでください", choices: ["進める", "PR #12 のレビューへ進む"], source: { label: "最後の返答から" } });
      expect(line.answers).toEqual(["choice", "text"]);
      const stopAsk = (await lineOf(stop.id))!;
      expect(stopAsk).toMatchObject({ kind: "stop", question: "進め方を選んでください", choices: ["進める", "PR #12 のレビューへ進む"], source: { label: "最後の返答から" } });
      expect(stopAsk.answers).toEqual(["choice", "text"]);
      // a stop with a grant sentence keeps its own grant and takes nothing from the reply
      const grantAsk = (await asks()).find((a) => a.task?.id === granted.id && a.kind === "stop")!;
      expect(grantAsk.choices).toEqual([]);
      expect(grantAsk.source.label).toBe("停止記録");
      // (e) a pressed choice is the same reply and record as the same text typed, and grants nothing
      const before = { stop: grants(stop.id), typed: grants(typed.id), reply: grants(reply.id) };
      const n = prompts.length;
      expect((await post(b, { id: stopAsk.id, answer: { kind: "choice", choice: "PR #12 のレビューへ進む" } })).status).toBe(200);
      // the typed task's summary has the same ask; its person writes the same words
      const other = (await lineOf(typed.id))!;
      expect((await post(b, { id: other.id, answer: { kind: "text", text: "PR #12 のレビューへ進む" } })).status).toBe(200);
      await waitFor(async () => prompts.length >= n + 3);
      // (d) the same reply to the Task; the typed words are read for a grant by the reader (one more call on the runner), the pressed sentence is not
      expect(prompts.slice(n, n + 2)).toEqual(["PR #12 のレビューへ進む", "PR #12 のレビューへ進む"]);
      expect(prompts.filter((x) => x.includes("## 利用者の文"))).toHaveLength(1);
      expect(c.db.listStopRecords([stop.id]).map((r) => r.state)).toEqual(c.db.listStopRecords([typed.id]).map((r) => r.state));
      expect(grants(stop.id)).toEqual(before.stop);
      expect(grants(typed.id)).toEqual(before.typed);
      // a pressed choice of a reply line: sent as it is; a note typed with it is still read for the fixed grant sentence
      const m = prompts.length;
      expect((await post(b, { id: line.id, answer: { kind: "choice", choice: "進める" } })).status).toBe(200);
      await waitFor(async () => prompts.length === m + 1);
      expect(prompts[m]).toBe("進める");
      expect(grants(reply.id)).toEqual(before.reply);
      // (c) the next turn of that Task: its summary reads no question, so the line has none (and with the summary older than the last turn's end, an earlier question is not shown)
      await waitFor(async () => (turns.get("reply") ?? 0) === 2);
      const again = await lineOf(reply.id);
      expect(again?.choices ?? []).toEqual([]);
      expect(again?.source.label ?? "").not.toBe("最後の返答から");
      // a summary that did not read up to the last turn's end shows no question
      const fresh = await make("reply2");
      expect((await lineOf(fresh.id))!.source.label).toBe("最後の返答から");
      c.db.sqlite.query("UPDATE task_summaries SET seq = seq - 1 WHERE task_id = ?").run(fresh.id);
      const stale = (await lineOf(fresh.id))!;
      expect(stale.source.label).not.toBe("最後の返答から");
      expect(stale.choices).toEqual([]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("a daemon start makes the summary again, once, only for an open question with no choices whose summary was made before `ask` was read; a candidate makes none", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-summary-start-"));
    const adapter = (): RunnerAdapter => ({ ...fakeAdapter(scripts.reply!), start: (o, emit) => fakeAdapter(scripts[o.prompt] ?? scripts.reply!).start(o, emit) });
    const clone = join(h, "clone");
    mkdirSync(clone);
    Bun.spawnSync(["git", "init", "-q"], { cwd: clone });
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/o/a.git"], { cwd: clone });
    const cfg = (extra: Record<string, string> = {}) => loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY, ...extra });
    const judge = async () => ({ result: "needs_action" as const, reason: "確認を求めている", runner: "claude" as const, model: "m" });
    const ids: Record<string, string> = {};
    // the first daemon's summaries: the version before `ask` (no field) for two Tasks, one that asks, one that asks nothing
    const first = (async (input) => {
      const ask = input.title === "asked" ? { question: "続けますか", choices: ["続ける", "やめる"] } : input.title === "none" ? null : undefined;
      return { now: "待ち", next: "", done: [], changes: [], ...(ask === undefined ? {} : { ask }), runner: "claude", model: "m" };
    }) as typeof summarizeTask;
    let c = await startServer(cfg(), [adapter()], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge, summarize: first });
    try {
      for (const name of ["reply", "stop", "granted", "asked", "none"]) {
        const prompt = name === "asked" || name === "none" ? "reply" : name;
        const t = c.tasks.create({ cwd: clone, title: name, prompt, runner: "claude" });
        ids[name] = t.id;
        await waitFor(async () => c.db.getTask(t.id)!.status === "done" && c.db.taskSummary(t.id)?.summary != null && c.db.getTask(t.id)!.judgingAt === null);
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(c.db.taskSummary(ids.reply!)!.summary!.ask).toBeUndefined();
      expect(c.db.taskSummary(ids.asked!)!.summary!.ask).toMatchObject({ question: "続けますか" });
      expect(c.db.taskSummary(ids.none!)!.summary!.ask).toBeNull();
    } finally {
      await c.stop();
    }
    const calls: Array<{ title: string; reread: boolean | undefined; turnEnded: boolean }> = [];
    let running = 0;
    let most = 0;
    const second = (async (input) => {
      calls.push({ title: input.title, reread: input.reread, turnEnded: input.turnEnded });
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 40));
      running--;
      return { now: "待ち", next: "", done: [], changes: [], ask: input.title === "reply" ? { question: "どちらにしますか", choices: ["A", "B"] } : null, runner: "claude", model: "m" };
    }) as typeof summarizeTask;
    // a candidate (the release being checked) makes none
    c = await startServer(cfg({ SWITCHBOARD_CANDIDATE: "1" }), [adapter()], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge, summarize: second });
    try {
      expect(cfg({ SWITCHBOARD_CANDIDATE: "1" }).candidate).toBe(true);
      await new Promise((r) => setTimeout(r, 400));
      expect(calls).toEqual([]);
    } finally {
      await c.stop();
    }
    c = await startServer(cfg(), [adapter()], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge, summarize: second });
    try {
      expect(cfg().candidate).toBe(false);
      await waitFor(async () => calls.length === 2 && c.db.taskSummary(ids.stop!)!.summary!.ask !== undefined && c.db.taskSummary(ids.reply!)!.summary!.ask !== undefined);
      await new Promise((r) => setTimeout(r, 300));
      // the reply line and the stop with no grant, once each, one at a time, from the newest record though nothing is new
      expect(calls.map((x) => x.title).sort()).toEqual(["reply", "stop"]);
      expect(calls.every((x) => x.reread === true && x.turnEnded)).toBe(true);
      expect(most).toBe(1);
      expect(c.db.taskSummary(ids.reply!)!.summary!.ask).toMatchObject({ question: "どちらにしますか", choices: ["A", "B"] });
      expect(c.db.taskSummary(ids.stop!)!.summary!.ask).toBeNull();
      // a stop with a grant sentence, a summary that has `ask` (a question or none) are as they were
      expect(c.db.taskSummary(ids.granted!)!.summary!.ask).toBeUndefined();
      expect(c.db.taskSummary(ids.asked!)!.summary!.ask).toMatchObject({ question: "続けますか" });
      expect(c.db.taskSummary(ids.none!)!.summary!.ask).toBeNull();
    } finally {
      await c.stop();
    }
    // the next start: every summary that was made again has `ask` (null too), so nothing is made
    calls.length = 0;
    c = await startServer(cfg(), [adapter()], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge, summarize: second });
    try {
      await new Promise((r) => setTimeout(r, 400));
      expect(calls).toEqual([]);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});
