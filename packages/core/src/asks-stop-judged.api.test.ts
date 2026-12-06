// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

// A turn that ended on a stop report with no grant sentence is judged once, for its question and choices only: they
// go on the stop's question (出どころ「最後の返答から」), and the outcome the stop made stays.
describe("a stop with no grant sentence takes the question the judge read from the reply", () => {
  const START: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-s", cwd: "/tmp" };
  const fence = (o: object) => "\n```switchboard-stop\n" + JSON.stringify(o) + "\n```\n";
  const ended = (stop: object | null, extra: AgentEvent[] = []): AgentEvent[] => [
    START,
    { t: "message.delta", role: "user", text: "依頼" },
    ...extra,
    ...(stop ? [{ t: "message.delta", role: "assistant", text: fence(stop) } as AgentEvent] : []),
    { t: "session.end", status: "ok", summary: "この機械で実行してよいですか" },
  ];
  const decision = { id: "ask", op: "ask", target: "実行", reason: "decision", evidence: "実行してよいか" };
  const QUESTION = { header: null, question: "続けるか", options: [{ label: "A", description: null }], multiSelect: false };
  const scripts: Record<string, AgentEvent[]> = {
    decision: ended(decision),
    granted: ended({ ...decision, id: "g", reason: "permission", grant: "PR #12 をマージしてよい" }),
    questioned: ended(decision, [{ t: "question.ask", id: "q1", questions: [QUESTION] }]),
    plain: ended(null),
  };
  const post = (b: string, body: unknown) => fetch(`${b}/api/asks/answer`, { method: "POST", headers: { "content-type": "application/json", origin: b, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  type A = { id: string; kind: string; question: string | null; choices: string[]; source: { label: string }; answers: string[]; state: string; task: { id: string } | null };

  test("one judge call, the question and choices on the stop, the outcome kept; a grant sentence or a question tool: no call; a pressed choice is a plain reply", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-stop-judged-"));
    const prompts: string[] = [];
    const adapter: RunnerAdapter = { ...fakeAdapter(scripts.plain!), start: (o, emit) => (prompts.push(o.prompt), fakeAdapter(scripts[o.prompt] ?? scripts.plain!).start(o, emit)) };
    let judged = 0;
    const judge = async () => (judged++, { result: "needs_action" as const, reason: "確認を求めている", question: "この機械で実行してよいですか", choices: ["実行する", "PR #12 のレビューへ進む", "PR #12 をマージしてよい", "やめる — 許可: PR #12 をマージしてよい"], runner: "claude" as const, model: "m" });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, judge });
    const b = `http://127.0.0.1:${c.server.port}`;
    const grants = (id: string) => ({ task: c.db.sqlite.query("SELECT COUNT(*) AS n FROM task_grants WHERE task_id = ?").get(id), merge: c.db.sqlite.query("SELECT COUNT(*) AS n FROM merge_grants WHERE task_id = ?").get(id) });
    const asks = async () => ((await fetch(`${b}/api/asks`).then(j)) as { asks: A[] }).asks;
    const stopOf = async (id: string) => (await asks()).find((a) => a.task?.id === id && a.kind === "stop" && a.state === "open");
    // a clone whose origin is a GitHub repository: a reply there that names a PR is read for a grant (a pressed choice is not)
    const clone = join(h, "clone");
    mkdirSync(clone);
    Bun.spawnSync(["git", "init", "-q"], { cwd: clone });
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/o/a.git"], { cwd: clone });
    const make = async (prompt: string) => {
      const t = c.tasks.create({ cwd: clone, title: prompt, prompt, runner: "claude" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "done");
      await new Promise((r) => setTimeout(r, 150));
      return t;
    };
    try {
      // (b) a grant sentence, a question tool: no judge call
      await make("granted");
      await make("questioned");
      expect(judged).toBe(0);
      // (c) no stop: judged as before, with the result written
      const plain = await make("plain");
      expect(judged).toBe(1);
      expect(c.db.getTask(plain.id)).toMatchObject({ judgedResult: "needs_action" });
      // (a) a decision stop with no grant
      const pressed = await make("decision");
      const typed = await make("decision");
      expect(judged).toBe(3);
      expect(c.db.getTask(pressed.id)).toMatchObject({ outcome: "needs_action", judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null });
      const stop = (await stopOf(pressed.id))!;
      expect(stop).toMatchObject({ question: "この機械で実行してよいですか", choices: ["実行する", "PR #12 のレビューへ進む"], source: { label: "最後の返答から" } });
      expect(stop.answers).toEqual(["choice", "text"]);
      // (e) grant-shaped choices are not offered; a pressed choice grants nothing
      const before = { pressed: grants(pressed.id), typed: grants(typed.id) };
      const n = prompts.length;
      expect((await post(b, { id: stop.id, answer: { kind: "choice", choice: "PR #12 のレビューへ進む" } })).status).toBe(200);
      const other = (await stopOf(typed.id))!;
      expect((await post(b, { id: other.id, answer: { kind: "text", text: "PR #12 のレビューへ進む" } })).status).toBe(200);
      // the typed words are read for a grant, by the reader (one more call on the runner); the pressed model sentence is not read
      await waitFor(async () => prompts.length === n + 3);
      // (d) the same reply and the same record whether pressed or typed
      expect(prompts.slice(n, n + 2)).toEqual(["PR #12 のレビューへ進む", "PR #12 のレビューへ進む"]);
      expect(prompts.filter((x) => x.includes("## 利用者の文"))).toHaveLength(1);
      expect(prompts[n + 2]).toContain("## 利用者の文\nPR #12 のレビューへ進む");
      expect(c.db.listStopRecords([pressed.id]).map((r) => r.state)).toEqual(c.db.listStopRecords([typed.id]).map((r) => r.state));
      expect(grants(pressed.id)).toEqual(before.pressed);
      expect(grants(typed.id)).toEqual(before.typed);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});
