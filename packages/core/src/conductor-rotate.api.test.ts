import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AskList, EventEnvelope, StartOptions, Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { CONDUCTOR_PROMPT } from "./conductor-prompt.ts";
import type { CoreServer } from "./server.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

const open: CoreServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** One turn of a runner whose last call was `context` tokens large, under a session id of its own. */
const turn = (context: number): AgentEvent[] => [
  { t: "message.delta", role: "assistant", text: "はい" },
  { t: "usage", source: "turn", inputTokens: 100, outputTokens: 100, cacheReadTokens: context - 200, cacheWriteTokens: 0 },
  { t: "session.end", status: "ok", summary: "はい" },
];

async function boot() {
  const home = mkdtempSync(join(tmpdir(), "switchboard-rotate-"));
  dirs.push(home);
  const starts: StartOptions[] = [];
  const sends: string[] = [];
  const size = { context: 1000 };
  const script: AgentEvent[] = [];
  // each started process announces a new session id unless it resumes one, as a real runner does
  let sessions = 0;
  const fake = fakeAdapter(script, { starts, sends, lingers: true, modes: ["auto", "plan"], defaultMode: "auto" });
  const adapter = {
    ...fake,
    start: (...[opts, emit]: Parameters<typeof fake.start>) => {
      const id = opts.resumeSessionId ?? `sess-${++sessions}`;
      script.splice(0, script.length, { t: "session.start", runner: "claude", runnerSessionId: id, cwd: opts.cwd }, { t: "message.delta", role: "user", text: opts.prompt }, ...turn(size.context));
      return fake.start(opts, emit);
    },
  };
  const core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH });
  open.push(core);
  const base = `http://127.0.0.1:${core.server.port}`;
  const screen = (path: string, body: unknown, method = "POST") => fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  const get = (path: string) => fetch(`${base}${path}`).then(j);
  /** Writes to the conductor from the screen and waits for the turn's end. */
  const say = async (text: string): Promise<Task> => {
    const ends = () => {
      const t = core.db.conductorTask();
      return t ? core.db.listEvents(t.id).filter((e) => e.ev.t === "session.end").length : 0;
    };
    const before = ends();
    const r = await screen("/api/conductor/send", { text });
    expect(r.status).toBe(200);
    const task = (await j(r)) as Task;
    await waitFor(async () => ends() > before && core.db.getTask(task.id)?.status === "done");
    return core.db.getTask(task.id)!;
  };
  return { core, starts, sends, size, script, screen, get, say };
}

describe("the conductor's sessions", () => {
  test("every turn is given the current state, and the session goes on below the thresholds", async () => {
    const d = await boot();
    const first = await d.say("最初のゴール");
    expect(d.starts[0]!.preamble).toStartWith(CONDUCTOR_PROMPT);
    expect(d.starts[0]!.preamble).toContain("利用者の番の問い: 0 件");
    expect(d.starts[0]!.preamble).not.toContain("これまでのやり取り");

    // a question comes up between the turns: the next one is given it, through a process started again on the session
    d.core.tasks.recordStop(d.core.tasks.create({ cwd: tmpdir(), title: "問いを出す Task", prompt: "p", runner: "claude" }).id, { id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちらの方式にするか", state: "waiting", conditions: [], actions: [] }, "runner");
    await waitFor(async () => ((await d.get("/api/asks")) as AskList).asks.length > 0);
    const second = await d.say("次の話");
    const start = d.starts.at(-1)!;
    expect(start).toMatchObject({ prompt: "次の話", resumeSessionId: first.runnerSessionId! });
    expect(start.preamble).toContain("利用者の番の問い: 1 件");
    expect(start.preamble).toContain("問いを出す Task");
    expect(start.preamble).not.toContain(CONDUCTOR_PROMPT);
    expect(second.runnerSessionId).toBe(first.runnerSessionId);
    expect(d.sends).toEqual([]);
  });

  test("a large context or a long gap starts a new session with the instructions, the state and the last exchanges, in the one conversation", async () => {
    const d = await boot();
    expect((await d.screen("/api/settings", { conductor: { rotateTokens: 5000, recentExchanges: 1 } }, "PATCH")).status).toBe(200);
    d.size.context = 1000;
    const first = await d.say("一つ目の話");
    d.size.context = 6000;
    const second = await d.say("二つ目の話");
    expect(second.runnerSessionId).toBe(first.runnerSessionId);

    d.size.context = 1000;
    const third = await d.say("三つ目の話");
    let start = d.starts.at(-1)!;
    expect(start.resumeSessionId).toBeUndefined();
    expect(start.prompt).toBe("三つ目の話");
    expect(third.runnerSessionId).not.toBe(second.runnerSessionId);
    expect(start.preamble).toStartWith(CONDUCTOR_PROMPT);
    expect(start.preamble).toContain("利用者の番の問い: 0 件");
    expect(start.preamble).toContain("利用者: 二つ目の話\n指揮: はい");
    expect(start.preamble).not.toContain("一つ目の話");

    // below the thresholds it goes on; after a gap it does not
    const fourth = await d.say("四つ目の話");
    expect(fourth.runnerSessionId).toBe(third.runnerSessionId);
    d.core.db.sqlite.query("UPDATE events SET ts = ts - 7200000 WHERE task_id = ?").run(fourth.id);
    const fifth = await d.say("五つ目の話");
    start = d.starts.at(-1)!;
    expect(start.resumeSessionId).toBeUndefined();
    expect(fifth.runnerSessionId).not.toBe(fourth.runnerSessionId);
    expect(start.preamble).toContain("利用者: 四つ目の話\n指揮: はい");

    // one conversation, and the person's messages in it are the words they wrote
    const events = (await d.get(`/api/tasks/${fifth.id}`)).events as EventEnvelope[];
    expect(events.flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : []))).toEqual(["一つ目の話", "二つ目の話", "三つ目の話", "四つ目の話", "五つ目の話"]);
  });

  test("a turn that waited in the queue is given the state as it starts, and a changed runner setting hands over too", async () => {
    const d = await boot();
    let hold: { wait: string; detail: string } | null = { wait: "昇格待ち", detail: "test" };
    (d.core.tasks as unknown as { admissionHold: () => typeof hold }).admissionHold = () => hold;
    const r = await d.screen("/api/conductor/send", { text: "待つ話" });
    const task = (await j(r)) as Task;
    expect(d.starts).toEqual([]);
    hold = null;
    d.core.tasks.resumeAdmission();
    await waitFor(async () => d.core.db.getTask(task.id)?.status === "done");
    expect(d.starts[0]!.preamble).toStartWith(CONDUCTOR_PROMPT);
    expect(d.starts[0]!.preamble).toContain("利用者の番の問い: 0 件");

    expect((await d.screen("/api/settings", { choices: { conductor: { runner: "claude", model: "claude-sonnet-5-5" } } }, "PATCH")).status).toBe(200);
    await d.say("設定を変えた後");
    const start = d.starts.at(-1)!;
    expect(start.resumeSessionId).toBeUndefined();
    expect(start.preamble).toStartWith(CONDUCTOR_PROMPT);
    expect(start.preamble).toContain("利用者: 待つ話\n指揮: はい");
  });

  test("a text that opens as a slash command is words as any other: it is given the state and starts a new session when one is due", async () => {
    const d = await boot();
    const first = await d.say("はじめ");
    await d.say("/context");
    expect(d.starts.at(-1)).toMatchObject({ prompt: "/context", resumeSessionId: first.runnerSessionId! });
    expect(d.starts.at(-1)!.preamble).toContain("【今の状況】");
    d.core.db.sqlite.query("UPDATE events SET ts = ts - 7200000 WHERE task_id = ?").run(first.id);
    expect((await d.say("/tmpの中身を調べて")).runnerSessionId).not.toBe(first.runnerSessionId);
  });
});
