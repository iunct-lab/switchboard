// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { join } from "node:path";
import { readConductFence, type AgentEvent, type Ask, type AskList, type BacklogItem, type ConductOp, type ConductorWatchReply, type RunnerAdapter, type RunnerSession, type StartOptions, type Workspace } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, queued, refreshed, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { loadConfig } from "./config.ts";
import { patrolsOf, situationOf } from "./conductor-context.ts";
import { parsePatrol } from "./conductor-patrol.ts";
import type { CoreServer } from "./server.ts";
import { runProposal } from "./server/conductor-ops.ts";
import { otherStage, proposalRefusal, whatStops } from "./server/conductor-proposals.ts";
import { stageRefusal, workspaceRefusal } from "./server/stage-request.ts";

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
async function daemon(gh: GhRunner = fakeGh().gh) {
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
  let base = await boot(gh, adapter);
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
    metaWorkspace: () => ({ id: "w" }), backlogReads: () => true, currentAsks: async () => ({ asks: [] }),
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

/** The judgement with what the daemon gives it, over the daemon's own database (one machine: no lease). */
function judgeOf(d: Awaited<ReturnType<typeof daemon>>): Parameters<typeof proposalRefusal>[0] {
  const sc = { db: d.db(), cfg: { releaseOnly: false, home }, backlogReads: (w: Workspace) => w.devFlow !== false, DEVELOP_SELF_OFF: "", metaWorkspace: () => d.db().getWorkspace(metaId()), activeStageTask: (w: string, n: number) => d.db().activeStageTask(w, n), leaseRepository: () => null, leases: null, upstreamFor: () => ({ url: null, text: "" }) } as Record<string, unknown>;
  sc.stageRefusal = (input: Parameters<typeof stageRefusal>[1]) => stageRefusal(sc as never, input);
  sc.workspaceRefusal = (w: Workspace) => workspaceRefusal(sc as never, w);
  return sc as never;
}
const itemOf = async (d: Awaited<ReturnType<typeof daemon>>, n: number, refresh = false) => (await refreshed(d.base(), refresh)).items.find((i) => i.number === n) ?? null;

/** fakeGh whose in-progress 305 has one open Task that names `src/a.ts`: an open PR of `openPulls` with that file overlaps it. */
const overlappingGh = (): GhRunner => {
  const inner = fakeGh().gh;
  return async (args, cwd) => {
    const r = await inner(args, cwd);
    if (!args.find((a) => a.startsWith("query="))?.includes("comments(last:")) return r;
    const body = JSON.parse(r.stdout);
    body.data.repository.i305 = { ...body.data.repository.i305, subIssues: { nodes: [{ number: 3051, state: "OPEN", labels: { nodes: [{ name: "type:task" }] }, body: "触る場所: `src/a.ts`", comments: { nodes: [] } }] } };
    return { ...r, stdout: JSON.stringify(body) };
  };
};
const OVERLAPPING = { number: 900, files: ["src/a.ts"], headRefName: "sb/999-x" };

test("same answer: what the judgement says before is what the press does, for every stage by every operation, an overlap, a stage Task at work and a Task that waits", async () => {
  openPulls = [OVERLAPPING];
  const d = await daemon(overlappingGh());
  const meta = metaId();
  const judge = judgeOf(d);
  const seen: string[] = [];
  const both = async (name: string, op: ConductOp, item?: BacklogItem | null) => {
    const before = proposalRefusal(judge, op, item);
    const { body } = await d.press(d.patrol([op]), 0);
    expect([name, body.ok, body.ok ? null : body.text.slice(body.text.indexOf(": ") + 2)]).toEqual([name, before === null, before]);
    seen.push(`${name} ${before === null ? "starts" : "refused"}`);
  };
  const stage = async (issue: number, does: "advance" | "check" | "close", text = "頼む") => both(`${(await itemOf(d, issue))?.stage ?? "none"} ${does}`, { op: "stage", workspaceId: meta, issue, do: does, text }, await itemOf(d, issue));
  // each started stage Task ends its turn at once, so the next operation meets the stage alone
  for (const issue of [302, 301, 303, 304, 305, 307]) for (const does of ["check", "close", "advance"] as const) {
    await stage(issue, does);
    await waitFor(async () => !d.db().activeStageTask(meta, issue));
  }
  expect(seen).toEqual([
    "request check refused", "request close refused", "request advance starts",
    "derived check refused", "derived close refused", "derived advance refused",
    "needs-tasks check refused", "needs-tasks close refused", "needs-tasks advance starts",
    "ready check refused", "ready close refused", "ready advance starts",
    // 305 overlaps the open PR: its implementation does not start, its status check does
    "in-progress check starts", "in-progress close refused", "in-progress advance refused",
    // 307: its Tasks are all closed
    "in-progress check starts", "in-progress close starts", "in-progress advance starts",
  ]);
  expect(d.results().find((r) => r.text.includes("重なり"))?.text).toContain("PR #900: src/a.ts");

  // a stage Task that the app itself goes on with at a date
  const resting = d.db().lastStageTask(meta, 303)!.id;
  core!.tasks.recordStop(resting, { id: "wait", op: "待つ", target: "x", reason: "depends", safety: "read-only", evidence: "期日", state: "waiting", conditions: [{ key: "after", value: new Date(Date.now() + 86_400_000).toISOString(), met: false }], actions: [] }, "runner");
  await stage(303, "advance");
  expect(d.results().at(-1)!.text).toContain("が待っています（after ");

  await stage(304, "advance", "@hold");
  await stage(304, "advance");
  expect(d.results().at(-1)!.text).toContain("実行中です");
  await stage(999, "advance");

  const asking = await d.task("承認待ち", "@ask");
  const finished = await d.task("終わった Task");
  const question = await d.task("質問した Task");
  core!.tasks.record(question, { t: "question.ask", id: "q1", questions: [{ question: "どちら", header: "方式", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] });
  core!.tasks.record(question, { t: "session.end", status: "ok" });
  seen.length = 0;
  for (const [name, taskId] of [["approval", asking], ["question", question], ["finished", finished], ["none", "task_000000000000"]] as const) await both(name, { op: "send", taskId, text: "続けて" });
  await both("start", { op: "start", workspaceId: meta, text: "調べる" });
  await both("start of no Issue", { op: "start", workspaceId: meta, issue: 999, text: "調べる" });
  await both("start of a grant", { op: "start", workspaceId: meta, text: "PR #1 をマージしてよい" });
  await both("request", { op: "request", workspaceId: meta, text: "要望" });
  await both("no workspace", { op: "request", workspaceId: "ws_none", text: "要望" });
  expect(seen).toEqual(["approval refused", "question refused", "finished starts", "none refused", "start starts", "start of no Issue refused", "start of a grant refused", "request starts", "no workspace refused"]);
}, 60_000);

test("next: a proposal the state has refused since names the stage that can start, and its press starts that once", async () => {
  const d = await daemon(overlappingGh());
  const op: ConductOp = { op: "stage", workspaceId: metaId(), issue: 305, do: "advance", text: "305 を進める" };
  const seq = d.patrol([op]);
  expect(proposalRefusal(judgeOf(d), op, await itemOf(d, 305))).toBeNull();
  openPulls = [OVERLAPPING];
  await waitFor(async () => !!(await itemOf(d, 305, true))?.overlap?.hits.length);

  const refusedBy = (await d.press(seq, 0)).body;
  expect(refusedBy).toMatchObject({ ok: false, next: { op: "stage", workspaceId: metaId(), issue: 305, do: "check" } });
  expect(refusedBy.todo).toBeUndefined();
  expect((refusedBy.next as { text: string }).text).toMatch(/^「実装」は始められないので（重なり: #305（PR #900: src\/a\.ts））、始められる「状況確認」に替えた案です。$/);
  // nothing runs by being recorded
  expect(d.tasks()).toEqual([]);
  const result = d.db().listEvents(d.conductor).at(-1)!.seq;
  const twice = await Promise.all([d.press(result, 0), d.press(result, 0)]);
  expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await d.press(result, 0)).status).toBe(409);
  expect((await d.press(result, 1)).status).toBe(404);
  expect(d.tasks().map((t) => t.stage)).toEqual([{ issue: 305, action: "check" }]);

  // checked, and nothing happened since: no stage is left to offer, so what stops it and what the person does is said
  await waitFor(async () => !d.db().activeStageTask(metaId(), 305));
  const last = (await d.press(seq, 0)).body;
  expect(last.next).toBeUndefined();
  expect(last.todo).toBe("止めているもの: 重なり: #305（PR #900: src/a.ts）。あなたがすること: ありません（この件であなたの返事を待つ問いは無い）");
  expect(d.tasks()).toHaveLength(1);
  // one that is no stage: the reason, and the question of the Task it names
  const asking = await d.task("承認待ち", "@ask");
  await waitFor(async () => (await d.asks()).some((a) => a.task?.id === asking && a.state === "open"));
  expect((await d.press(d.patrol([{ op: "send", taskId: asking, text: "続けて" }]), 0)).body.todo).toContain("その Task の問いに答える");
}, 30_000);

test("what stops an Issue names the questions on it and on what holds it, in its own workspace alone; a status check is offered again once something happened since", async () => {
  const item = { number: 305, type: "pbi", stage: "in-progress", workspaceId: "w", waits: [], waitsUntil: null, prereqs: [{ kind: "issue", number: 12, state: "pending", need: "release" }, { kind: "issue", number: 13, state: "met", need: "done" }], events: [{ key: "answer:#305@1", at: 10 }], sync: { conflicts: [] }, progress: { closableByApi: false }, overlap: { hits: [{ ref: "Task #77", path: "a.ts", pbi: 70 }], unknown: null, uncounted: [] } } as unknown as BacklogItem;
  const ask = (id: string, number: number, workspace = "w") => ({ id, kind: "decision", state: "open", needs: "person", issue: { number }, workspace: { id: workspace } }) as unknown as Ask;
  const op: ConductOp = { op: "stage", workspaceId: "w", issue: 305, do: "advance", text: "進める" };
  const stops = whatStops(op, item, [ask("other", 12, "x"), ask("met", 13), ask("holder", 70), ask("prereq", 12)], "断った理由");
  expect(stops).toEqual({ why: "前提: #12 リリース待ち / 重なり: #305（Task #77: a.ts）", todo: "#70・#12 の問いに答える", askIds: ["holder", "prereq"] });
  expect(whatStops(op, { ...item, prereqs: [{ ...item.prereqs[0]!, state: "withdrawn" }] } as BacklogItem, [], "断った理由").todo).toBe("前提の行を直す");
  // a release that cannot be told is waited for, not mended
  expect(whatStops(op, { ...item, prereqs: [{ kind: "pr", number: 12, state: "unknown", need: "release" }] } as BacklogItem, [], "断った理由").todo).toStartWith("ありません");
  expect(whatStops(op, { ...item, prereqs: [], overlap: null, waitsUntil: { at: "2027-03-01T00:00:00+09:00", met: false } } as unknown as BacklogItem, [], "断った理由").why).toBe("期日待ち: 2027-03-01T00:00:00+09:00 まで");
  expect(whatStops(op, { ...item, prereqs: [], overlap: null, sync: { conflicts: [{}] } } as unknown as BacklogItem, [], "断った理由")).toEqual({ why: "断った理由", todo: "Backlog で競合を解消する", askIds: [] });

  const sc = (createdAt: number) => ({ db: { lastStageTask: () => ({ createdAt, stage: { action: "check" } }) }, stageRefusal: ({ action }: { action: string }) => (action === "check" ? { action } : { error: "x", status: 409 }) }) as unknown as Parameters<typeof otherStage>[0];
  expect(otherStage(sc(20), {} as Workspace, item, "advance")).toBeNull();
  expect(otherStage(sc(5), {} as Workspace, item, "advance")).toEqual({ do: "check", action: "check" });
});

test("a lease seen of another machine refuses the judgement alone: a start asks for the lease itself", () => {
  const item = { number: 304, type: "pbi", stage: "ready", sync: { conflicts: [] }, progress: { closableByApi: false }, overlap: null } as unknown as BacklogItem;
  const until = Date.now() + 60_000;
  const sc = { db: { lastStageTask: () => null }, cfg: { releaseOnly: false }, activeStageTask: () => null, leaseRepository: () => "acme/app", leases: { heldElsewhere: () => ({ holder: "B", until }) } } as unknown as Parameters<typeof stageRefusal>[0];
  const ws = { id: "w" } as Workspace;
  expect(stageRefusal(sc, { ws, item, action: "advance" })).toMatchObject({ error: expect.stringContaining("B"), status: 409, leased: "complete" });
  expect(stageRefusal({ ...sc, activeStageTask: () => ({ id: "t1" }) } as never, { ws, item, action: "advance" })).toEqual({ error: "#304 の工程 Task が実行中です", status: 409, taskId: "t1" });
});

test("a refused request links upstream with all it would be filed with, and a stage refused by its workspace links the Task at work", async () => {
  const log: AgentEvent[] = [];
  const op = (o: ConductOp) => ({ ev: { t: "conduct.patrol", proposals: [o] } });
  let recorded: ReturnType<typeof op>;
  const ws = { id: "w", name: "作業", path: "/nonexistent-folder", kind: "meta" };
  const sc = {
    db: { conductorTask: () => ({ id: "c" }), getEvent: () => recorded, listEvents: () => [], getWorkspace: () => ws },
    metaWorkspace: () => ws, backlogReads: () => false, currentAsks: async () => ({ asks: [] }), storedBacklogReleased: async () => ({ items: [] }),
    upstreamFor: (_: Workspace, text: string) => ({ url: `https://example.com/?what=${text}`, text }),
    workspaceRefusal: (w: Workspace) => workspaceRefusal(sc as never, w), activeStageTask: () => ({ id: "task_at_work" }),
    tasks: { record: (_: string, ev: AgentEvent) => void log.push(ev) },
  } as unknown as Parameters<typeof runProposal>[0];
  recorded = op({ op: "request", workspaceId: "w", text: "速くする" });
  expect((await runProposal(sc, { seq: 1, index: 0 }) as { text: string }).text).toEndWith(`https://example.com/?what=速くする\n\n${PRESSED}`);
  recorded = op({ op: "stage", workspaceId: "w", issue: 304, do: "advance", text: "進める" });
  expect(await runProposal(sc, { seq: 2, index: 0 })).toMatchObject({ ok: false, text: expect.stringContaining("workspace directory does not exist"), taskId: "task_at_work" });
  expect(log).toHaveLength(2);
});
