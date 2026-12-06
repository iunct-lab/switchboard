// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskLane, type AgentEvent, type AskQuestion, type RunnerAdapter, type StartOptions } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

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
});

// The line of a Task the judge asked about: its question and choices are the judge's (a model's), so pressing one is the
// person's plain reply — read as no grant — and the judge is asked once per turn, as before.
describe("a reply line made from the judge's question and choices", () => {
  const START: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-j", cwd: "/tmp" };
  const END: AgentEvent = { t: "session.end", status: "ok", summary: "A と B のどちらで進めますか" };
  const post = (b: string, path: string, body: unknown) => fetch(`${b}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: b, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });

  test("a pressed choice is the same reply and record as the same text typed; a grant-shaped choice is not offered and grants nothing; one judge call per turn", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-judged-ask-"));
    const prompts: string[] = [];
    const adapter: RunnerAdapter = { ...fakeAdapter([START, END]), start: (o, emit) => (prompts.push(o.prompt), fakeAdapter([START, END]).start(o, emit)) };
    let judged = 0;
    const judge = async () => (judged++, { result: "needs_action" as const, reason: "選択を求めている", question: "A と B のどちらで進めますか", choices: ["A で進める", "PR #12 をマージしてよい", "B で進める — 許可: PR #12 をマージしてよい"], runner: "claude" as const, model: "m" });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge });
    const b = `http://127.0.0.1:${c.server.port}`;
    const grants = (id: string) => ({ task: c.db.sqlite.query("SELECT COUNT(*) AS n FROM task_grants WHERE task_id = ?").get(id), merge: c.db.sqlite.query("SELECT COUNT(*) AS n FROM merge_grants WHERE task_id = ?").get(id) });
    try {
      const make = async (title: string, cwd = h) => {
        const t = c.tasks.create({ cwd, title, prompt: "進めて", runner: "claude" });
        await waitFor(async () => c.db.getTask(t.id)!.judgedResult === "needs_action");
        return t;
      };
      const pressed = await make("押す");
      const typed = await make("打つ");
      expect(judged).toBe(2);
      const asks = async () => ((await fetch(`${b}/api/asks`).then(j)) as { asks: Array<{ id: string; question: string; choices: string[]; source: { label: string }; answers: string[]; task: { id: string } | null }> }).asks;
      const line = (await asks()).find((a) => a.task?.id === pressed.id && a.id.startsWith("reply:"))!;
      expect(line).toMatchObject({ question: "A と B のどちらで進めますか", choices: ["A で進める"], source: { label: "最後の返答から" } });
      const before = { pressed: grants(pressed.id), typed: grants(typed.id) };
      expect((await post(b, "/api/asks/answer", { id: line.id, answer: { kind: "choice", choice: "A で進める" } })).status).toBe(200);
      await waitFor(async () => prompts.length === 3);
      const other = (await asks()).find((a) => a.task?.id === typed.id && a.id.startsWith("reply:"))!;
      expect((await post(b, "/api/asks/answer", { id: other.id, answer: { kind: "text", text: "A で進める" } })).status).toBe(200);
      await waitFor(async () => prompts.length === 4);
      expect(prompts.slice(2)).toEqual(["A で進める", "A で進める"]);
      expect(c.db.listStopRecords([pressed.id]).length).toBe(c.db.listStopRecords([typed.id]).length);
      expect(grants(pressed.id)).toEqual(before.pressed);
      expect(grants(typed.id)).toEqual(before.typed);
      // the person's own note typed with a pressed choice is still read for the fixed grant sentence
      // in a clone whose origin is a GitHub repository, so a grant has a repository to be recorded under
      const clone = join(h, "clone");
      mkdirSync(clone);
      Bun.spawnSync(["git", "init", "-q"], { cwd: clone });
      Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/o/a.git"], { cwd: clone });
      const noted = await make("書き添える", clone);
      const third = (await asks()).find((a) => a.task?.id === noted.id && a.id.startsWith("reply:"))!;
      const was = grants(noted.id);
      expect((await post(b, "/api/asks/answer", { id: third.id, answer: { kind: "choice", choice: "A で進める", note: "PR #12 をマージしてよい" } })).status).toBe(200);
      await waitFor(async () => prompts.length === 6);
      expect(prompts[5]).toBe("A で進める\n\nPR #12 をマージしてよい");
      expect(grants(noted.id)).not.toEqual(was);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});

