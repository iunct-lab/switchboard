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
const turn = (context: number, reply = "はい"): AgentEvent[] => [
  { t: "message.delta", role: "assistant", text: reply },
  { t: "usage", source: "turn", inputTokens: 100, outputTokens: 100, cacheReadTokens: context - 200, cacheWriteTokens: 0 },
  { t: "session.end", status: "ok", summary: "はい" },
];

/** `again`: a daemon started again on the same home, its runner's session ids going on from the one before. */
async function boot(again?: { home: string; sessions: number }) {
  const home = again?.home ?? mkdtempSync(join(tmpdir(), "switchboard-rotate-"));
  if (!again) dirs.push(home);
  const starts: StartOptions[] = [];
  const sends: string[] = [];
  const size = { context: 1000 };
  // how the next process goes: `open` leaves its turn under way, `dies` ends it before it announces a session, `throws` does not start
  const next: { reply?: (prompt: string) => string; how?: "open" | "dies" | "throws" } = {};
  const script: AgentEvent[] = [];
  // each started process announces a new session id unless it resumes one, as a real runner does
  let sessions = again?.sessions ?? 0;
  // the ids of processes that died before they kept a conversation: no record of these to resume
  const unkept = new Set<string>();
  const fake = fakeAdapter(script, { starts, sends, lingers: true, modes: ["auto", "plan"], defaultMode: "auto" });
  const adapter = {
    ...fake,
    takesSessionId: true,
    hasSession: (id: string) => !unkept.has(id),
    start: (...[opts, emit]: Parameters<typeof fake.start>) => {
      if (next.how === "throws") throw new Error("起動できない");
      const id = opts.resumeSessionId ?? opts.sessionId ?? `sess-${++sessions}`;
      if (next.how === "dies") unkept.add(id);
      const said: AgentEvent = { t: "message.delta", role: "user", text: opts.prompt };
      const started: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: id, cwd: opts.cwd }, said];
      const ran = turn(size.context, next.reply?.(opts.prompt));
      script.splice(0, script.length, ...(next.how === "dies" ? [said, { t: "session.end", status: "error", summary: "" } satisfies AgentEvent] : next.how === "open" ? started : [...started, ...ran]));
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
  /** The conversation as the person's messages and the cuts between them, read from the history's API. */
  const conversation = async (): Promise<string[]> => {
    const events = (await get(`/api/tasks/${core.db.conductorTask()!.id}?after=0`)).events as EventEnvelope[];
    return events.flatMap(({ ev }) => (ev.t === "message.delta" && ev.role === "user" ? [ev.text] : ev.t === "conduct.cut" ? [`${ev.by}:${ev.exchanges}`] : []));
  };
  const cut = () => screen("/api/conductor/cut", {});
  const ledger = () => (core.db.sqlite.query("SELECT count(*) AS n FROM ledger").get() as { n: number }).n;
  const age = () => core.db.sqlite.query("UPDATE events SET ts = ts - 7200000 WHERE task_id = ?").run(core.db.conductorTask()!.id);
  const restart = async () => {
    await core.stop();
    open.splice(open.indexOf(core), 1);
    return boot({ home, sessions });
  };
  return { core, base, starts, sends, size, next, script, screen, get, say, conversation, cut, ledger, age, restart };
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

  test("the app records where a new session took over, with how many exchanges it was handed", async () => {
    const d = await boot();
    expect((await d.screen("/api/settings", { conductor: { rotateTokens: 5000, recentExchanges: 2 } }, "PATCH")).status).toBe(200);
    await d.say("一");
    d.size.context = 6000;
    await d.say("二");
    d.size.context = 1000;
    await d.say("三");
    await d.say("四");
    d.age();
    await d.say("五");
    expect(await d.conversation()).toEqual(["一", "二", "app:2", "三", "四", "app:2", "五"]);
    // what the head of the screen says of the whole conversation: since its first record, and the messages alone
    const task = d.core.db.conductorTask()!.id;
    expect(await d.get("/api/conductor")).toMatchObject({ since: d.core.db.listEvents(task)[0]!.ts, exchanges: 5 });
  });

  test("after the person starts a new topic, no later session is handed what was said before it", async () => {
    let d = await boot();
    expect((await d.screen("/api/settings", { conductor: { rotateTokens: 5000, recentExchanges: 10 } }, "PATCH")).status).toBe(200);
    d.next.reply = (p) => `返事: ${p}`;
    await d.say("前の話1");
    await d.say("前の話2");
    const before = await d.say("前の話3");
    d.core.tasks.record(before.id, { t: "conduct.result", op: "send", ok: true, text: "Task に渡しました: 直す Task" });

    const counts = () => [d.starts.length, d.ledger()];
    const was = counts();
    expect((await d.cut()).status).toBe(200);
    expect((await d.cut()).status).toBe(200);
    expect(counts()).toEqual(was);
    expect(await d.conversation()).toEqual(["前の話1", "前の話2", "前の話3", "person:0"]);

    /** The last start is a new session: it is given the state and the operations, and of the exchanges those since the cut. */
    const handedOver = (...since: string[]) => {
      const start = d.starts.at(-1)!;
      expect(start.resumeSessionId).toBeUndefined();
      expect(start.preamble).toStartWith(CONDUCTOR_PROMPT);
      expect(start.preamble).toContain("【今の状況】");
      expect(start.preamble).toContain("Task に渡しました: 直す Task");
      expect(start.preamble).not.toContain("前の話");
      for (const s of since) expect(start.preamble).toContain(`利用者: ${s}\n指揮: 返事: ${s}`);
    };

    const first = await d.say("新しい話");
    expect(first.runnerSessionId).not.toBe(before.runnerSessionId);
    handedOver();

    // a large context
    d.size.context = 6000;
    await d.say("二つ目");
    d.size.context = 1000;
    await d.say("三つ目");
    handedOver("新しい話", "二つ目");

    // a changed runner setting
    expect((await d.screen("/api/settings", { choices: { conductor: { runner: "claude", model: "claude-sonnet-5-5" } } }, "PATCH")).status).toBe(200);
    await d.say("四つ目");
    handedOver("新しい話", "三つ目");

    // the daemon started again, then a long gap
    d = await d.restart();
    d.next.reply = (p) => `返事: ${p}`;
    d.age();
    await d.say("五つ目");
    handedOver("新しい話", "四つ目");
    expect((await d.conversation()).slice(0, 5)).toEqual(["前の話1", "前の話2", "前の話3", "person:0", "新しい話"]);
  });

  test("the session from before the cut is not gone on in though the turn after it ended before it had one of its own", async () => {
    const d = await boot();
    await d.say("前の話");
    expect((await d.cut()).status).toBe(200);
    d.next.how = "dies";
    expect((await d.screen("/api/conductor/send", { text: "届かない話" })).status).toBe(200);
    await waitFor(async () => d.core.db.conductorTask()?.status === "error");
    d.next.how = undefined;
    await d.say("次の話");
    expect(d.starts.at(-1)!.resumeSessionId).toBeUndefined();
    expect(d.starts.at(-1)!.preamble).not.toContain("前の話");
  });

  test("a start tried again is parted once, and the person can still start a new topic there", async () => {
    const d = await boot();
    await d.say("前の話");
    d.age();
    d.next.how = "throws";
    for (const text of ["一回目", "二回目"]) expect((await d.screen("/api/conductor/send", { text })).status).toBe(409);
    expect(await d.conversation()).toEqual(["前の話", "app:1"]);
    // the session dropped where the conversation was parted does not come back with the failed start
    expect(d.core.db.conductorTask()!.runnerSessionId).toBeNull();
    expect((await d.cut()).status).toBe(200);
    d.next.how = undefined;
    await d.say("次の話");
    expect(await d.conversation()).toEqual(["前の話", "app:1", "person:0", "次の話"]);
    expect(d.starts.at(-1)!.preamble).not.toContain("前の話");
  });

  test("a turn that took the message and ended before its session started is parted once, and the old session is not gone back to", async () => {
    for (const due of ["size", "gap"] as const) {
      const d = await boot();
      expect((await d.screen("/api/settings", { conductor: { rotateTokens: 5000 } }, "PATCH")).status).toBe(200);
      if (due === "size") d.size.context = 6000;
      await d.say("前の話");
      d.size.context = 1000;
      if (due === "gap") d.age();
      d.next.how = "dies";
      expect((await d.screen("/api/conductor/send", { text: "落ちる" })).status).toBe(200);
      await waitFor(async () => d.core.db.conductorTask()?.status === "error");
      d.next.how = undefined;
      await d.say("やり直し");
      expect(await d.conversation()).toEqual(["前の話", "app:1", "落ちる", "やり直し"]);
      expect(d.starts.at(-1)!.resumeSessionId).toBeUndefined();
      expect(d.starts.at(-1)!.preamble).toContain("前の話");
    }
  });

  test("the conversation is parted from the screen alone, and not while a reply is under way or a message waits", async () => {
    const d = await boot();
    // nothing said yet: nothing to part, and no Task is made for it
    expect((await d.cut()).status).toBe(200);
    expect(d.core.db.conductorTask()).toBeNull();

    await d.say("はじめ");
    expect((await fetch(`${d.base}/api/conductor/cut`, { method: "POST" })).status).toBe(403);
    d.next.how = "open";
    expect((await d.screen("/api/conductor/send", { text: "返答の途中" })).status).toBe(200);
    await waitFor(async () => (await d.conversation()).includes("返答の途中"));
    expect((await d.cut()).status).toBe(409);
    expect(await d.conversation()).toEqual(["はじめ", "返答の途中"]);

    const waiting = await boot();
    await waiting.say("はじめ");
    (waiting.core.tasks as unknown as { admissionHold: () => { wait: string; detail: string } }).admissionHold = () => ({ wait: "昇格待ち", detail: "test" });
    expect((await waiting.screen("/api/conductor/send", { text: "順番待ち" })).status).toBe(200);
    expect(waiting.core.db.conductorTask()!.queuedAt).not.toBeNull();
    expect((await waiting.cut()).status).toBe(409);
    expect(await waiting.conversation()).toEqual(["はじめ"]);
  });
});
