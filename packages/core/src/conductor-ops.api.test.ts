// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentEvent, AskList, RunnerAdapter, RunnerSession, StartOptions, Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, queued, startServer, useBacklogDaemon, waitFor, waitsGh } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { CONDUCTOR_PROMPT } from "./conductor-prompt.ts";
import type { GhRunner } from "./backlog-gh.ts";
import type { CoreServer } from "./server.ts";
import { runConductOps } from "./server/conductor-ops.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const reply = (text: string): AgentEvent => ({ t: "message.delta", role: "assistant", text });
const end = (status: "ok" | "error" | "aborted" = "ok"): AgentEvent => ({ t: "session.end", status });
const fence = (op: object | string) => `\`\`\`switchboard-conduct\n${typeof op === "string" ? op : JSON.stringify(op)}\n\`\`\`\n`;

interface Run {
  opts: StartOptions;
  emit: (ev: AgentEvent) => void;
  sent: Array<{ text: string; synthetic?: boolean }>;
}

/**
 * The daemon with a runner the test drives. The conductor's turn writes `plan.text` and ends with `plan.status`; with
 * `plan.hold` it stays in flight for the test to emit the rest. Any other Task ends its turn at once, but for a prompt
 * with `HOLD` (stays at work) or `ASK` (waits on a tool approval).
 */
async function daemon(gh: GhRunner = fakeGh().gh) {
  const plan = { text: "はい", status: "ok" as "ok" | "error", hold: false, fail: false };
  const runs: Run[] = [];
  let sessions = 0;
  const adapter: RunnerAdapter = {
    ...fakeAdapter([], { modes: ["auto", "plan"], defaultMode: "auto" }),
    start(opts, emit) {
      if (plan.fail) throw new Error("runner did not start");
      const run: Run = { opts, emit, sent: [] };
      runs.push(run);
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      const conductor = opts.cwd.endsWith("/conductor");
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `sess-${++sessions}`, cwd: opts.cwd });
        emit({ t: "message.delta", role: "user", text: opts.prompt });
        if (conductor) {
          if (plan.text) emit(reply(plan.text));
          if (!plan.hold) emit(end(plan.status));
          return;
        }
        if (opts.prompt.includes("MERGE?")) {
          const asked = "PR #7 をマージしてよいですか";
          emit(reply(asked));
          emit({ t: "session.end", status: "ok", summary: asked });
        } else if (opts.prompt.includes("ASK")) emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: {}, detail: "x" });
        else if (!opts.prompt.includes("HOLD")) emit(end());
      });
      const session: RunnerSession = {
        send: (text, _atts, o) => {
          run.sent.push({ text, synthetic: o?.synthetic });
          emit({ t: "message.delta", role: "user", text });
        },
        respondPermission: () => {},
        abort: async () => emit(end("aborted")),
        close: async () => exit(0),
        exited,
      };
      return session;
    },
  };
  const base = await boot(gh, adapter);
  const c = core!;
  const screen = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  const asks = async () => ((await (await fetch(`${base}/api/asks`)).json()) as AskList).asks;
  const conductor = () => c.db.conductorTask()!;
  const results = () => (c.db.conductorTask() ? c.db.listEvents(conductor().id).flatMap((e) => (e.ev.t === "conduct.result" ? [e.ev] : [])) : []);
  const ownerGrants = () => (c.db.sqlite.query("SELECT count(*) AS n FROM task_grants WHERE by = 'owner'").get() as { n: number }).n;
  const tasks = () => c.db.listTasks(false).filter((t) => t.origin !== "conductor");
  /** The person writes to the conductor from the screen; the turn's reply is `text`. */
  const write = async (words: string, text: string) => {
    plan.text = text;
    const r = await screen("/api/conductor/send", { text: words });
    expect(r.status).toBe(200);
    return (await j(r)) as Task;
  };
  /** `write`, then waits for the turn's end and the `n` results of its operations. */
  const say = async (words: string, text: string, n = 1) => {
    const before = results().length;
    const t = await write(words, text);
    await waitFor(async () => c.db.getTask(t.id)!.status !== "running" && results().length >= before + n);
    return results().slice(before);
  };
  /** A Task whose turn is over, with a stop that asks the person. */
  const stopped = async (more: { reason?: "decision" | "permission"; grant?: string; evidence?: string } = {}) => {
    const t = c.tasks.create({ cwd: home!, title: "止まった Task", prompt: "p", runner: "claude" });
    await waitFor(async () => c.db.getTask(t.id)!.status === "done");
    c.tasks.recordStop(t.id, { id: "q", op: "方式を選ぶ", target: "x", reason: more.reason ?? "decision", safety: "unknown", evidence: more.evidence ?? "どちらの方式にするか", state: "waiting", conditions: [], actions: [], ...(more.grant ? { grant: more.grant } : {}) }, "runner");
    await waitFor(async () => (await asks()).some((a) => a.id.includes(t.id) && a.state === "open"));
    return { task: t, ask: (await asks()).find((a) => a.id.includes(t.id))! };
  };
  /** The daemon stopped and started again on the same home. */
  const restart = async () => {
    await core!.stop();
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null });
    return core;
  };
  return { restart, base, core: c, plan, runs, screen, asks, conductor, results, ownerGrants, tasks, write, say, stopped };
}

/** The bodies of the `## 回答` waiting to be sent to GitHub. */
const answers = () => queued().flatMap((o) => (o[1] === "comment" ? [(o[3] as { body: string }).body] : []));
const open = async (d: { asks: () => Promise<AskList["asks"]> }, id: string) => (await d.asks()).find((a) => a.id === id);

/** fakeGh whose question on Issue 306 is rewritten. */
function rewritten(from: string, to: string): GhRunner {
  const fake = fakeGh();
  return async (args, cwd) => {
    const r = await fake.gh(args, cwd);
    return { ...r, stdout: r.stdout.replace(from, to) };
  };
}

test("an answer in words answers the question named, with the person's words quoted: an Issue's choice, a user's check, a Task's stop", async () => {
  const d = await daemon();
  const meta = metaId();
  const decision = (await d.asks()).find((a) => a.kind === "decision")!;
  const check = `confirm:${meta}#308:2`;
  const { task, ask: stop } = await d.stopped();

  const [first, second, third] = await d.say(
    "306 は A。308 の 2 は見た。止まった Task は速い方で",
    [fence({ op: "answer", ask: decision.id, choice: "A" }), fence({ op: "answer", ask: check, confirm: true }), fence({ op: "answer", ask: stop.id, text: "速い方" })].join("\n"),
    3,
  );
  expect(d.runs.find((r) => r.opts.cwd.endsWith("/conductor"))!.opts.preamble).toStartWith(CONDUCTOR_PROMPT);
  expect(first).toMatchObject({ op: "answer", ok: true, askId: decision.id, workspaceId: meta });
  expect(second).toMatchObject({ op: "answer", ok: true, askId: check });
  expect(third).toMatchObject({ op: "answer", ok: true, askId: stop.id, taskId: task.id });
  const quote = "利用者の発言（指揮の会話）:\n> 306 は A。308 の 2 は見た。止まった Task は速い方で";
  expect(answers().find((b) => b.includes("A: DB"))).toContain(quote);
  expect(answers().find((b) => b.includes("受け入れ条件 2"))).toContain(quote);
  // the Issue's answer is kept as the screen's with no text a later stage could read a permission from
  expect(queued().find((o) => o[1] === "comment" && (o[3] as { body: string }).body.includes("A: DB"))![3]).toMatchObject({ screen: true, heads: {}, parts: [] });
  expect((await open(d, decision.id))?.state).not.toBe("open");
  expect((await open(d, check))?.state).not.toBe("open");
  const reply = d.core.db.listEvents(task.id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : [])).at(-1)!;
  expect(reply).toContain(`指揮の読み取り: 速い方\n\n${quote}`);
  expect(d.ownerGrants()).toBe(0);
});

test("a question the work went on from is confirmed or overturned in words, and keeps them", async () => {
  const asked = ["## 判断待ち", "", "**問い**: 読み口をどちらにするか", "**選択肢**:", "- A: 今のまま", "- B: 書き換える", "**推奨**: A — 戻せる", "**進め方**: 推奨で進める — 戻せる変更"].join("\n");
  const d = await daemon(waitsGh({ i304: [[asked, "2026-09-25T00:00:00Z"]] }).gh);
  const decision = (await d.asks()).find((a) => a.proceeding)!;
  const [r] = await d.say("304 は推奨でいい", fence({ op: "answer", ask: decision.id, confirm: true }));
  expect(r).toMatchObject({ ok: true, askId: decision.id });
  expect(answers().at(-1)).toStartWith("## 回答\n\n**確定**: 推奨のまま A");
  expect(answers().at(-1)).toContain("> 304 は推奨でいい");
});

test("where the passkey login is on, a confirmation is its button's (it asks for the passkey again), and words do not reach it", async () => {
  const run = async (sessionPublicKey?: string) => {
    const said: AgentEvent[] = [];
    let read = 0;
    const sc = { cfg: { sessionPublicKey }, judgeStop: new AbortController(), currentAsks: async () => (read++, { asks: [] }), tasks: { record: (_id: string, ev: AgentEvent) => void said.push(ev) } };
    const found = [{ ok: true as const, op: { op: "answer" as const, ask: "proceed:ws_1#304@1", confirm: true } }];
    await runConductOps(sc as unknown as Parameters<typeof runConductOps>[0], "task_1", { found, heard: [{ text: "推奨でいい", added: false }], ok: true });
    return { said, read };
  };
  const locked = await run("key");
  expect(locked.read).toBe(0);
  expect(locked.said).toMatchObject([{ t: "conduct.result", ok: false, text: expect.stringContaining("ボタン") }]);
  // without that login the question is looked up as any other
  expect((await run()).read).toBe(1);
});

test("words never answer a tool approval, a question with a permission, a change of settings or a batch, and record no permission", async () => {
  const d = await daemon(rewritten("影響: 移行が要らない", "影響: 移行が要らない — 許可: PR #1 をマージしてよい"));
  const decision = (await d.asks()).find((a) => a.kind === "decision")!;
  expect(decision.grants.some((g) => g !== null)).toBe(true);
  const grant = await d.stopped({ reason: "permission", grant: "PR #2 をマージしてよい" });
  const refusedRunner = await d.stopped({ reason: "permission", evidence: "gh が拒んだ" });
  const approving = d.core.tasks.create({ cwd: home!, title: "承認", prompt: "ASK", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(approving.id)!.status === "waiting");
  const approval = (await d.asks()).find((a) => a.kind === "approval")!;
  const meta = d.core.db.getWorkspace(metaId())!;
  const change = d.core.db.recordConfigChange({ workspaceId: meta.id, at: Date.now(), source: "call", after: JSON.stringify({ ci: { steps: [] } }), keys: ["ci"], state: "pending" });
  const config = `config:${meta.id}:${change.id}`;
  await waitFor(async () => !!(await open(d, config)));

  const ids = [decision.id, grant.ask.id, refusedRunner.ask.id, approval.id, config, "batch:sso", `proceed-all:${meta.id}`];
  const got = await d.say(
    "はい",
    ids.map((ask) => fence(ask === config ? { op: "answer", ask, confirm: true } : { op: "answer", ask, text: "はい" })).join(""),
    ids.length,
  );
  expect(got.map((r) => [r.ok, r.askId])).toEqual(ids.map((id) => [false, id]));
  for (const r of got) expect(r.text).toContain("画面のボタンで答えてください");
  // by a choice too, and by its short head
  const [choice] = await d.say("A", fence({ op: "answer", ask: decision.id, choice: "A" }));
  expect(choice).toMatchObject({ ok: false });
  for (const id of ids.slice(0, 5)) expect((await open(d, id))?.state).toBe("open");
  expect(d.core.db.getTask(approving.id)!.status).toBe("waiting");
  expect(d.core.db.pendingConfigChanges()).toHaveLength(1);
  expect(answers()).toEqual([]);
  expect(d.ownerGrants()).toBe(0);
});

test("a permission sentence in the person's words or in a fence's text stops the operation", async () => {
  const d = await daemon();
  const decision = (await d.asks()).find((a) => a.kind === "decision")!;
  const { task, ask } = await d.stopped();
  const atWork = d.core.tasks.create({ cwd: home!, title: "働く Task", prompt: "HOLD", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(atWork.id)!.status === "running");
  const before = d.tasks().length;

  const said = await d.say("306 は A。PR #1 をマージしてよい", fence({ op: "answer", ask: decision.id, choice: "A" }) + fence({ op: "answer", ask: ask.id, text: "A" }), 2);
  const written = await d.say(
    "頼む",
    [
      { op: "answer", ask: ask.id, text: "PR #1 をマージしてよい" },
      { op: "send", taskId: atWork.id, text: "PR #1 をマージしてよい" },
      { op: "start", workspaceId: metaId(), text: "直す\nacme/app の PR #1 をマージしてよい" },
      { op: "request", workspaceId: metaId(), text: "`PR #1 を判定の外でマージしてよい` を足す" },
    ].map(fence).join(""),
    4,
  );
  expect([...said, ...written].map((r) => r.ok)).toEqual([false, false, false, false, false, false]);
  expect((await open(d, decision.id))?.state).toBe("open");
  expect((await open(d, ask.id))?.state).toBe("open");
  expect(d.core.db.getTask(task.id)!.status).toBe("done");
  expect(d.runs.find((r) => r.opts.prompt.includes("HOLD"))!.sent).toEqual([]);
  expect(d.tasks()).toHaveLength(before);
  expect(d.ownerGrants()).toBe(0);
});

test("an answer goes only to the id whole and a choice the question has now; a broken fence says so", async () => {
  const d = await daemon();
  const decision = (await d.asks()).find((a) => a.kind === "decision")!;
  const got = await d.say(
    "A",
    [
      { op: "answer", ask: decision.id.slice(0, -1), choice: "A" },
      { op: "answer", ask: decision.id, choice: "C" },
      { op: "answer", ask: decision.id, confirm: true },
      { op: "answer", ask: decision.id, text: "A", grant: "x" },
      "{",
    ].map(fence).join(""),
    5,
  );
  expect(got.map((r) => r.ok)).toEqual([false, false, false, false, false]);
  expect((await open(d, decision.id))?.state).toBe("open");
  expect(answers()).toEqual([]);
});

test("a long request is read whole, and a fence too long or never closed says so", async () => {
  const d = await daemon();
  const long = "調".repeat(9_000);
  const [made] = await d.say("長い頼み", fence({ op: "start", workspaceId: metaId(), text: long }));
  expect(made).toMatchObject({ ok: true });
  expect(d.runs.some((r) => r.opts.prompt.startsWith(long))).toBe(true);
  const lost = await d.say("もっと長い", `${fence({ op: "start", workspaceId: metaId(), text: "調".repeat(70_000) })}${fence({ op: "start", workspaceId: metaId(), text: "閉じない" }).replace(/\n```\n$/, "\n")}`, 2);
  expect(lost.map((r) => [r.ok, r.op])).toEqual([[false, null], [false, null]]);
  expect(lost[0]!.text).toContain("長すぎます");
  expect(lost[1]!.text).toContain("閉じていません");
});

test("a Task waiting on an approval is told nothing", async () => {
  const d = await daemon();
  const waiting = d.core.tasks.create({ cwd: home!, title: "承認待ち", prompt: "ASK", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(waiting.id)!.status === "waiting");
  const [r] = await d.say("伝えて", fence({ op: "send", taskId: waiting.id, text: "続けて" }));
  expect(r).toMatchObject({ ok: false });
  expect(d.runs.find((x) => x.opts.prompt === "ASK")!.sent).toEqual([]);
});

test("a Release's own workspace is started no Task in", async () => {
  const said: AgentEvent[] = [];
  const sc = { cfg: { releaseOnly: true, home: "/h" }, judgeStop: new AbortController(), db: { getWorkspace: () => ({ id: "ws_1", kind: "meta", path: "/h/releases/current" }) }, createRouted: () => { throw new Error("started"); }, tasks: { record: (_id: string, ev: AgentEvent) => void said.push(ev) } };
  await runConductOps(sc as unknown as Parameters<typeof runConductOps>[0], "task_1", { found: [{ ok: true, op: { op: "start", workspaceId: "ws_1", text: "直す" } }], heard: [{ text: "直して", added: false }], ok: true });
  expect(said).toMatchObject([{ ok: false, text: expect.stringContaining("Release") }]);
});

test("a request, a Task and a message to a Task at work are made once each, and the Task reads the message as not the person's", async () => {
  const d = await daemon();
  const meta = metaId();
  const atWork = d.core.tasks.create({ cwd: home!, title: "働く Task", prompt: "HOLD", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(atWork.id)!.status === "running");
  const finished = (await d.stopped()).task;
  const before = d.tasks().length;

  const got = await d.say(
    "一覧を速くしたい。ログも調べて。働いている Task には テストを足してと伝えて",
    [
      { op: "request", workspaceId: meta, text: "一覧を速くする" },
      { op: "start", workspaceId: meta, text: "ログを調べる" },
      // the same fence again is not a second Task
      { op: "start", workspaceId: meta, text: "ログを調べる" },
      { op: "send", taskId: atWork.id, text: "テストを足して" },
    ].map(fence).join(""),
    4,
  );
  expect(got.map((r) => [r.op, r.ok])).toEqual([["request", true], ["start", true], ["start", false], ["send", true]]);
  const made = d.tasks().filter((t) => ![atWork.id, finished.id].includes(t.id));
  expect(d.tasks()).toHaveLength(before + 2);
  expect(made.map((t) => [t.id, t.workspaceId])).toEqual(expect.arrayContaining([[got[0]!.taskId!, meta], [got[1]!.taskId!, meta]]));
  const started = d.runs.find((r) => r.opts.prompt.startsWith("ログを調べる"))!;
  expect(started.opts.prompt).toContain("> 一覧を速くしたい。ログも調べて。");
  const run = d.runs.find((r) => r.opts.prompt.includes("HOLD"))!;
  expect(run.sent.map((s) => [s.text.includes("テストを足して"), s.synthetic])).toEqual([[true, true]]);

  const conductor = d.conductor().id;
  const refused = await d.say(
    "もう一度",
    [
      { op: "request", workspaceId: "ws_none", text: "x" },
      { op: "start", workspaceId: "ws_none", text: "x" },
      { op: "send", taskId: finished.id, text: "x" },
      { op: "send", taskId: conductor, text: "x" },
      { op: "send", taskId: "task_none", text: "x" },
    ].map(fence).join(""),
    5,
  );
  expect(refused.map((r) => r.ok)).toEqual([false, false, false, false, false]);
  expect(d.tasks()).toHaveLength(before + 2);
  expect(d.core.db.getTask(finished.id)!.status).toBe("done");
});

test("fences of a turn that failed, was cut, or did not start from the screen's send do nothing; an addition during the turn stops them all", async () => {
  const d = await daemon();
  const meta = metaId();
  const make = (text: string) => fence({ op: "start", workspaceId: meta, text });

  d.plan.status = "error";
  const [failed] = await d.say("一", make("一"));
  expect(failed).toMatchObject({ ok: false });
  d.plan.status = "ok";
  const conductor = d.conductor().id;
  const turns = () => d.runs.filter((r) => r.opts.cwd.endsWith("/conductor"));

  // a turn the runner starts by itself, on the process the person's turn left open
  await d.say("二", "はい", 0);
  const own = turns().at(-1)!;
  own.emit({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: own.opts.cwd });
  own.emit(reply(make("二")));
  own.emit(end());
  await waitFor(async () => d.results().length === 2);
  expect(d.results()[1]).toMatchObject({ ok: false });

  // cut by the person
  d.plan.hold = true;
  await d.write("三", make("三"));
  await waitFor(async () => d.core.db.getTask(conductor)!.status === "running" && turns().length === 3);
  await d.core.tasks.abort(conductor);
  await waitFor(async () => d.core.db.getTask(conductor)!.status === "aborted" && d.results().length === 3);

  // written again during the turn, in the middle of a fence: neither that one nor what follows goes, and each says so
  await d.write("四", make("四").slice(0, -7));
  await waitFor(async () => turns().length === 4 && d.core.db.listEvents(conductor).some((e) => e.ev.t === "message.delta" && e.ev.text.includes('"四')));
  await d.write("やっぱり五", "");
  const held = turns().at(-1)!;
  expect(held.sent).toHaveLength(1);
  held.emit(reply(`${make("四").slice(-7)}${make("五")}`));
  held.emit(end());
  await waitFor(async () => d.results().length === 5);
  expect(d.results().slice(2).map((r) => [r.ok, r.op])).toEqual([[false, "start"], [false, "start"], [false, "start"]]);
  expect(d.results()[4]!.text).toContain("書き足し");
  expect(d.tasks()).toEqual([]);

  // the next message is a turn of its own, on its own words
  d.plan.hold = false;
  expect(await d.say("これだけ", make("五"))).toMatchObject([{ ok: true }]);
  const made = d.tasks();
  expect(made).toHaveLength(1);
  // the words of the turns before are not carried into this one
  const prompt = turns().length && d.runs.find((r) => r.opts.prompt.startsWith("五"))!.opts.prompt;
  expect(prompt).toContain("> これだけ");
  expect(prompt).not.toMatch(/> (三|四|やっぱり五)/);
});

test("a message that waited through a restart is carried out once, and nothing is carried out again after another", async () => {
  const d = await daemon();
  let hold: { wait: string; detail: string } | null = { wait: "昇格待ち", detail: "test" };
  const held = (c: CoreServer) => void ((c.tasks as unknown as { admissionHold: () => typeof hold }).admissionHold = () => hold);
  held(d.core);
  await d.write("調べて", fence({ op: "start", workspaceId: metaId(), text: "調べる" }));
  expect(d.runs).toEqual([]);

  const again = await d.restart();
  hold = null;
  held(again);
  again.tasks.resumeAdmission();
  const made = () => again.db.listTasks(false).filter((t) => t.origin !== "conductor");
  const results = () => again.db.listEvents(again.db.conductorTask()!.id).filter((e) => e.ev.t === "conduct.result");
  await waitFor(async () => results().length === 1);
  expect(results()[0]!.ev).toMatchObject({ ok: true });
  expect(made()).toHaveLength(1);

  const last = await d.restart();
  await Bun.sleep(100);
  expect(last.db.listTasks(false).filter((t) => t.origin !== "conductor")).toHaveLength(1);
  expect(last.db.listEvents(last.db.conductorTask()!.id).filter((e) => e.ev.t === "conduct.result")).toHaveLength(1);
});

test("はい to a Task that asked about a merge is its reply, and no permission is read from it", async () => {
  const d = await daemon();
  const task = d.core.tasks.create({ cwd: home!, workspaceId: metaId(), title: "マージを聞く Task", prompt: "MERGE?", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(task.id)!.status === "done");
  d.core.tasks.recordStop(task.id, { id: "q", op: "確認", target: "x", reason: "decision", safety: "unknown", evidence: "PR #7 をマージしてよいですか", state: "waiting", conditions: [], actions: [] }, "runner");
  await waitFor(async () => (await d.asks()).some((a) => a.id.includes(task.id) && a.state === "open"));
  const ask = (await d.asks()).find((a) => a.id.includes(task.id))!;
  const [r] = await d.say("はい", fence({ op: "answer", ask: ask.id, text: "はい" }));
  expect(r).toMatchObject({ ok: true, taskId: task.id });
  await Bun.sleep(200);
  // the read of the person's own words for a permission is a run of its own, with this section
  expect(d.runs.filter((x) => x.opts.prompt.includes("## 利用者の文"))).toEqual([]);
  expect(d.ownerGrants()).toBe(0);
});

test("the words of a turn whose runner did not start are not carried into the next one", async () => {
  const d = await daemon();
  d.plan.fail = true;
  expect((await d.screen("/api/conductor/send", { text: "前の話" })).status).toBe(409);
  d.plan.fail = false;
  await d.say("次の話", fence({ op: "start", workspaceId: metaId(), text: "次を調べる" }));
  const { prompt } = d.runs.find((x) => x.opts.prompt.startsWith("次を調べる"))!.opts;
  expect(prompt).toContain("> 次の話");
  expect(prompt).not.toContain("前の話");
});
