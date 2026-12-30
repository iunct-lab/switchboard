// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { join } from "node:path";
import { readConductFence, type AgentEvent, type AskList, type ConductOp, type ConductorWatchReply, type RunnerAdapter, type RunnerSession, type StartOptions } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, queued, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { patrolsOf, situationOf } from "./conductor-context.ts";
import { parsePatrol } from "./conductor-patrol.ts";
import type { CoreServer } from "./server.ts";
import { runProposal } from "./server/conductor-ops.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const PRESSED = "利用者が、指揮の見回りの案のボタンを押しました（上の文は指揮が書いたもので、利用者の言葉ではありません）";
/** The marks under which the app hands a Task words as the person's. */
const AS_THE_PERSONS = ["利用者の発言", "利用者が指揮の会話で言った", "誰の言葉: 利用者"];

interface Run {
  opts: StartOptions;
  emit: (ev: AgentEvent) => void;
  sent: string[];
}

/** The daemon with a runner the test drives: a Task ends its turn at once, but with `@hold` (stays at work) or `@ask` (waits on a tool approval). */
async function daemon() {
  const runs: Run[] = [];
  let sessions = 0;
  const adapter: RunnerAdapter = {
    ...fakeAdapter([], { modes: ["auto", "plan"], defaultMode: "auto" }),
    start(opts, emit) {
      const run: Run = { opts, emit, sent: [] };
      runs.push(run);
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `sess-${++sessions}`, cwd: opts.cwd });
        emit({ t: "message.delta", role: "user", text: opts.prompt });
        if (opts.prompt.includes("@ask")) emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: {}, detail: "x" });
        else if (!opts.prompt.includes("@hold")) emit({ t: "session.end", status: "ok" });
      });
      const session: RunnerSession = {
        send: (text) => {
          run.sent.push(text);
          emit({ t: "message.delta", role: "user", text });
        },
        respondPermission: () => {},
        abort: async () => emit({ t: "session.end", status: "aborted" }),
        close: async () => exit(0),
        exited,
      };
      return session;
    },
  };
  let base = await boot(fakeGh().gh, adapter);
  const db = () => core!.db;
  db().setSetting("settings", { judge: { enabled: false }, evals: { judge: { enabled: false } }, titles: { auto: false }, maxRunners: 8 });
  const screen = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  const asks = async () => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks;
  // the person's first message makes the conductor's Task
  expect((await screen("/api/conductor/send", { text: "はじめ" })).status).toBe(200);
  const conductor = db().conductorTask()!.id;
  await waitFor(async () => db().getTask(conductor)!.status === "done");
  const events = () => db().listEvents(conductor).map((e) => e.ev);
  const results = () => events().flatMap((ev) => (ev.t === "conduct.result" ? [ev] : []));
  const tasks = () => db().listTasks(false).filter((t) => t.origin !== "conductor");
  /** A patrol's record holding `proposals`, as it is in the database; answers its event number. */
  const patrol = (proposals: unknown[]) => {
    core!.tasks.record(conductor, { t: "conduct.patrol", morning: false, text: "見立て", proposals: proposals as ConductOp[] });
    return db().listEvents(conductor).at(-1)!.seq;
  };
  const press = async (seq: number, index: number, more: object = {}) => {
    const r = await screen("/api/conductor/proposals", { seq, index, ...more });
    return { status: r.status, body: (await j(r)) as Extract<AgentEvent, { t: "conduct.result" }> };
  };
  /** A Task whose turn is over (`@hold`: at work). */
  const task = async (title: string, prompt = "p") => {
    const t = core!.tasks.create({ cwd: home!, workspaceId: metaId(), title, prompt, runner: "claude" });
    await waitFor(async () => db().getTask(t.id)!.status === (prompt === "@hold" ? "running" : prompt === "@ask" ? "waiting" : "done"));
    return t.id;
  };
  /** What the runner was given as a Task's first prompt (the fake runner says it back as the first message). */
  const promptOf = (id: string) => db().listEvents(id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : []))[0]!;
  const restart = async () => {
    await core!.stop();
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null });
    base = `http://127.0.0.1:${core.server.port}`;
  };
  const ownerGrants = () => (db().sqlite.query("SELECT count(*) AS n FROM task_grants").get() as { n: number }).n;
  const bare = (body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/conductor/proposals`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { runs, db, base: () => base, screen, asks, conductor, events, results, tasks, patrol, press, task, promptOf, restart, ownerGrants, bare };
}

test("a pressed proposal of each kind runs once as recorded, says whose words it is, and its end is told", async () => {
  const d = await daemon();
  const meta = metaId();
  const atWork = await d.task("働く Task", "@hold");
  const made = d.tasks().length;
  // as a patrol's answer is read into proposals; a record holds 3 at most
  const first = parsePatrol(JSON.stringify({ say: "見立て", proposals: [{ op: "stage", workspaceId: meta, issue: 304, do: "advance", text: "304 を進める" }, { op: "request", workspaceId: meta, text: "一覧を速くする" }, { op: "start", workspaceId: meta, text: "ログを調べる @hold" }] })).proposals;
  const second = parsePatrol(JSON.stringify({ say: "見立て", proposals: [{ op: "send", taskId: atWork, text: "テストを足して" }] })).proposals;
  const a = d.patrol(first);
  const b = d.patrol(second);
  const unread = d.db().unreadSince(d.conductor, 0);
  // nothing runs by being recorded
  expect(d.tasks()).toHaveLength(made);

  const got = [await d.press(a, 0), await d.press(a, 1), await d.press(a, 2), await d.press(b, 0)];
  expect(got.map((r) => [r.status, r.body.op, r.body.ok, r.body.proposal])).toEqual([
    [200, "stage", true, { seq: a, index: 0 }],
    [200, "request", true, { seq: a, index: 1 }],
    [200, "start", true, { seq: a, index: 2 }],
    [200, "send", true, { seq: b, index: 0 }],
  ]);
  expect(d.results()).toEqual(got.map((r) => r.body));
  expect(d.tasks()).toHaveLength(made + 3);
  // the conductor's next turn is told which have run
  d.patrol(second);
  const patrols = patrolsOf(d.db().listEvents(d.conductor));
  expect(patrols.map((p) => p.ran)).toEqual([[0, 1, 2], [0], []]);
  const state = situationOf({ asks: [], workspaces: [], tasks: [], results: [], patrols, maxBytes: 8000 });
  expect(state.split("\n").flatMap((l) => /^ {2}(案.*?: \w+)/.exec(l)?.[1] ?? [])).toEqual(["案: send", "案（利用者がボタンで実行済み）: send"]);

  const [stage, request, start] = got.map((r) => r.body.taskId!);
  await waitFor(async () => !!d.promptOf(stage!) && !!d.promptOf(request!) && !!d.promptOf(start!));
  expect(d.db().getTask(stage!)!.stage).toEqual({ issue: 304, action: "complete" });
  expect(d.promptOf(stage!)).toEndWith(`指揮の読み取り: 304 を進める\n\n${PRESSED}`);
  expect(d.promptOf(request!)).toContain(`\`\`\`\`text\n一覧を速くする\n\n${PRESSED}\n\`\`\`\``);
  expect(d.promptOf(request!)).toContain("誰の言葉: エージェント（指揮の見回りの案）\n見回りの案のボタン、");
  expect(d.promptOf(start!)).toBe(`ログを調べる @hold\n\n${PRESSED}`);
  const run = d.runs.find((r) => r.opts.prompt === "@hold")!;
  expect(run.sent).toHaveLength(1);
  expect(run.sent[0]).toEndWith(`（指揮からの連絡。利用者の言葉そのものではありません）\n\nテストを足して\n\n${PRESSED}`);
  for (const text of [d.promptOf(stage!), d.promptOf(request!), d.promptOf(start!), run.sent[0]!]) for (const mark of AS_THE_PERSONS) expect(text).not.toContain(mark);
  expect(queued().filter((o) => o[1] === "comment")).toEqual([]);

  // the results are read as those of a turn's operations: unread, watched as asked, and the end of each Task told
  expect(d.db().unreadSince(d.conductor, 0)).toBeGreaterThanOrEqual(unread + 4);
  const watch = (await (await fetch(`${d.base()}/api/conductor/watch`)).json()) as ConductorWatchReply;
  expect(watch.asked.tasks.map((t) => t.taskId)).toEqual(expect.arrayContaining([stage!, request!, start!, atWork]));
  for (const prompt of ["@hold", `ログを調べる @hold`]) d.runs.find((r) => r.opts.prompt.startsWith(prompt))!.emit({ t: "session.end", status: "ok" });
  const returned = () => d.events().flatMap((ev) => (ev.t === "conduct.return" ? [ev.taskId] : []));
  await waitFor(async () => returned().includes(atWork) && returned().includes(start!));
}, 20_000);

test("one proposal runs once however it is pressed again, at once, later and after a restart", async () => {
  const d = await daemon();
  const meta = metaId();
  const atWork = await d.task("働く Task", "@hold");
  const made = d.tasks().length;
  const a = d.patrol([{ op: "stage", workspaceId: meta, issue: 304, do: "advance", text: "進める" }, { op: "request", workspaceId: meta, text: "要望" }, { op: "start", workspaceId: meta, text: "調べる @hold" }]);
  const b = d.patrol([{ op: "send", taskId: atWork, text: "続けて" }]);
  const all = [[a, 0], [a, 1], [a, 2], [b, 0]] as const;
  for (const [seq, index] of all) {
    const both = await Promise.all([d.press(seq, index), d.press(seq, index)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await d.press(seq, index)).status).toBe(409);
  }
  expect(d.results().map((r) => r.ok)).toEqual([true, true, true, true]);
  expect(d.tasks()).toHaveLength(made + 3);
  expect(d.runs.find((r) => r.opts.prompt === "@hold")!.sent).toHaveLength(1);

  await d.restart();
  for (const [seq, index] of all) expect((await d.press(seq, index)).status).toBe(409);
  expect(d.results()).toHaveLength(4);
  expect(d.tasks()).toHaveLength(made + 3);
}, 20_000);

test("a second press while the first is still being carried out starts nothing", async () => {
  // the daemon's own starts finish before the next request is read, so the wait is made here
  let starts = 0;
  let finish!: () => void;
  const started = new Promise<void>((r) => (finish = r));
  const sc = {
    db: { conductorTask: () => ({ id: "c" }), getEvent: () => ({ ev: { t: "conduct.patrol", proposals: [{ op: "request", workspaceId: "w", text: "要望" }] } }), listEvents: () => [], getWorkspace: () => ({ id: "w" }) },
    startRequestTask: async () => (starts++, await started, { error: "止めた", status: 409 }),
    tasks: { record: () => {} },
  } as unknown as Parameters<typeof runProposal>[0];
  const first = runProposal(sc, { seq: 1, index: 0 });
  expect(await runProposal(sc, { seq: 1, index: 0 })).toMatchObject({ status: 409 });
  finish();
  expect(await first).toMatchObject({ ok: false });
  // over, and it failed: pressed again
  expect(await runProposal(sc, { seq: 1, index: 0 })).toMatchObject({ ok: false });
  expect(starts).toBe(2);
});

test("only the screen presses a proposal, by its number alone", async () => {
  const d = await daemon();
  const seq = d.patrol([{ op: "start", workspaceId: metaId(), text: "記録の文" }]);
  const before = d.events().length;
  expect((await d.bare({ seq, index: 0 })).status).toBe(403);
  expect((await d.bare({ seq, index: 0 }, { origin: "http://example.com", "sec-fetch-site": "cross-site" })).status).not.toBe(200);
  // a Task that names itself as the sender, as on /api/conductor/send
  expect((await d.screen("/api/conductor/proposals", { seq, index: 0, from: "task_0123456789ab" })).status).toBe(403);
  expect(d.tasks()).toEqual([]);
  expect(d.events()).toHaveLength(before);

  for (const body of [{ seq }, { seq: "1", index: 0 }, { seq, index: -1 }, {}]) expect((await d.screen("/api/conductor/proposals", body)).status).toBe(400);
  // no such proposal: past the list, no such event, an event that is no patrol
  for (const [s, i] of [[seq, 1], [9_999, 0], [1, 0]] as const) expect((await d.press(s, i)).status).toBe(404);
  expect(d.tasks()).toEqual([]);

  const r = await d.press(seq, 0, { text: "画面が足した文", op: { op: "start", workspaceId: metaId(), text: "別の文" } });
  expect(r.body).toMatchObject({ ok: true });
  await waitFor(async () => !!d.promptOf(r.body.taskId!));
  expect(d.promptOf(r.body.taskId!)).toBe(`記録の文\n\n${PRESSED}`);
});

test("an answer or a permission in the record itself is refused: the question stays open and nothing is permitted", async () => {
  const d = await daemon();
  const stopped = await d.task("止まった Task");
  core!.tasks.recordStop(stopped, { id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちらの方式にするか", state: "waiting", conditions: [], actions: [] }, "runner");
  await waitFor(async () => (await d.asks()).some((a) => a.id.includes(stopped) && a.state === "open"));
  const ask = (await d.asks()).find((a) => a.id.includes(stopped))!;
  const decision = (await d.asks()).find((a) => a.kind === "decision" && a.id !== ask.id)!;
  const made = d.tasks().length;
  const sends = d.db().listEvents(stopped).length;
  const seq = d.patrol([
    { op: "answer", ask: ask.id, text: "速い方" },
    { op: "answer", ask: decision.id, choice: "A" },
    { op: "send", taskId: stopped, text: "PR #1 をマージしてよい" },
    { op: "start", workspaceId: metaId(), text: "直す\nacme/app の PR #1 をマージしてよい" },
    { op: "merge", pr: 1 },
  ]);
  for (const index of [0, 1, 2, 3]) expect((await d.press(seq, index)).body).toMatchObject({ ok: false, proposal: { seq, index } });
  expect(d.results()[0]!.text).toContain("問いには答えません");
  expect(d.results()[2]!.text).toContain("許可の文");
  expect((await d.press(seq, 4)).status).toBe(404);
  // no refusal uses the press up
  expect((await d.press(seq, 0)).status).toBe(200);
  const open = await d.asks();
  for (const id of [ask.id, decision.id]) expect(open.find((a) => a.id === id)?.state).toBe("open");
  expect(queued().filter((o) => o[1] === "comment")).toEqual([]);
  expect(d.db().listEvents(stopped)).toHaveLength(sends);
  expect(d.tasks()).toHaveLength(made);
  expect(d.ownerGrants()).toBe(0);
  // the fence the conductor writes for the same answer is read, so what refuses it here is that it came from a proposal
  expect(readConductFence(JSON.stringify({ op: "answer", ask: ask.id, text: "速い方" })).ok).toBe(true);
});

test("a send is checked as the Task is when the button is pressed, and a refused one can be pressed again", async () => {
  const d = await daemon();
  const asking = await d.task("承認待ち", "@ask");
  const finished = await d.task("終わった Task");
  const seq = d.patrol([
    { op: "send", taskId: asking, text: "続けて" },
    { op: "send", taskId: "task_000000000000", text: "続けて" },
    { op: "send", taskId: finished, text: "続きを" },
  ]);
  const waiting = await d.press(seq, 0);
  expect(waiting.body).toMatchObject({ ok: false, taskId: asking, text: expect.stringContaining("承認待ち") });
  expect(d.runs.find((r) => r.opts.prompt === "@ask")!.sent).toEqual([]);
  expect((await d.press(seq, 1)).body).toMatchObject({ ok: false, text: expect.stringContaining("その id の Task はありません") });
  // a finished Task goes on with its conversation, as by the conductor's own operation
  expect((await d.press(seq, 2)).body).toMatchObject({ ok: true, taskId: finished, text: expect.stringContaining("会話の続き") });

  expect((await d.screen(`/api/tasks/${asking}/permission`, { id: "perm1", decision: "allow" })).status).toBe(200);
  await waitFor(async () => d.db().getTask(asking)!.status !== "waiting");
  expect((await d.press(seq, 0)).body).toMatchObject({ ok: true });
}, 20_000);
