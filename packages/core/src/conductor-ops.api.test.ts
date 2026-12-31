// test-reads: packages/core/fixtures/
import { expect, spyOn, test } from "bun:test";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { join } from "node:path";
import { choiceKey, myTurnAsks, type AgentEvent, type AskList, type RunnerAdapter, type RunnerSession, type StartOptions, type Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, overlapReadyGh, queued, startServer, useBacklogDaemon, waitFor, waitsGh } from "./api-test-harness.ts";
import { commentStoredIssue } from "./backlog-edit.ts";
import { loadConfig } from "./config.ts";
import { CONDUCTOR_PROMPT } from "./conductor-prompt.ts";
import { questionTurn } from "./policies-harness.ts";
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
 * with `HOLD` (stays at work), `ASK` (waits on a tool approval) or `QUESTION` (ends on a question of the question tool).
 */
async function daemon(gh: GhRunner = fakeGh().gh, login?: ReturnType<typeof passkeyLogin>) {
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
        else if (opts.prompt.includes("QUESTION")) for (const ev of questionTurn([{ header: null, question: "どちらの色？", options: [], multiSelect: false }])) emit(ev);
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
  const base = await boot(gh, adapter, login?.env);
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

/**
 * The passkey login on, as on the cloud host: `env` for the daemon, and every request to it carries a logged-in screen's
 * cookie (auth.ts `sessionOk`), the harness's own included. The login's service says the passkey is still registered.
 */
function passkeyLogin() {
  const key = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${"a".repeat(64)}`, "hex"), format: "der", type: "pkcs8" });
  const body = Buffer.from(`pk1.${Date.now() + 3_600_000}.${Date.now() + 3_600_000}`).toString("base64url");
  const cookie = `sb_session=${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
  const starter = Bun.serve({ port: 0, fetch: () => Response.json({ loggedIn: true }) });
  const plain = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(((url: string, init?: RequestInit) => plain(url, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), cookie } })) as typeof fetch);
  return {
    env: { SWITCHBOARD_HOST: "0.0.0.0", SWITCHBOARD_SESSION_PUBLIC_KEY: createPublicKey(key).export({ format: "jwk" }).x!, SWITCHBOARD_STARTER_URL: `http://127.0.0.1:${starter.port}/` },
    [Symbol.dispose]: () => (spy.mockRestore(), void starter.stop(true)),
  };
}

/** The bodies of the `## 回答` waiting to be sent to GitHub. */
const answers = () => queued().flatMap((o) => (o[1] === "comment" ? [(o[3] as { body: string }).body] : []));
const open = async (d: { asks: () => Promise<AskList["asks"]> }, id: string) => (await d.asks()).find((a) => a.id === id);

/** fakeGh whose question on Issue 306 is rewritten. */
function rewritten(from: string, to: string, base: GhRunner = fakeGh().gh): GhRunner {
  return async (args, cwd) => {
    const r = await base(args, cwd);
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

const PROCEEDING = ["## 判断待ち", "", "**問い**: 読み口をどちらにするか", "**選択肢**:", "- A: 今のまま", "- B: 書き換える", "**推奨**: A — 戻せる", "**進め方**: 推奨で進める — 戻せる変更"].join("\n");

test("a question the work went on from is confirmed or overturned in words, and keeps them, where the passkey login is on too", async () => {
  using login = passkeyLogin();
  const d = await daemon(waitsGh({ i304: [[PROCEEDING, "2026-09-25T00:00:00Z"], [PROCEEDING.replace("読み口", "書き口"), "2026-09-26T00:00:00Z"]] }).gh, login);
  const [first, second] = ["読み口", "書き口"].map((of) => d.asks().then((all) => all.find((a) => a.proceeding && a.question!.startsWith(of))!));
  const confirmed = await first!;
  const overturned = await second!;
  expect(await (await fetch(`${d.base}/api/health`)).json()).toMatchObject({ login: "passkey" });

  const [r] = await d.say("読み口は推奨でいい", fence({ op: "answer", ask: confirmed.id, confirm: true }));
  expect(d.runs.find((run) => run.opts.cwd.endsWith("/conductor"))!.opts.preamble).toContain(`問い id: ${confirmed.id}\n`);
  expect(r).toMatchObject({ ok: true, askId: confirmed.id });
  expect(answers().at(-1)).toStartWith("## 回答\n\n**確定**: 推奨のまま A");
  expect(answers().at(-1)).toContain("> 読み口は推奨でいい");

  const [o] = await d.say("書き口は B", fence({ op: "answer", ask: overturned.id, choice: "B" }));
  expect(o).toMatchObject({ ok: true, askId: overturned.id });
  expect(answers().at(-1)).toStartWith("## 回答\n\n**覆す**");
  expect(answers().at(-1)).toContain("> 書き口は B");
  expect(d.ownerGrants()).toBe(0);
});

test("show puts questions into the conversation, past the first ten too, and records no answer and no permission", async () => {
  const d = await daemon(rewritten("影響: 移行が要らない", "影響: 移行が要らない — 許可: PR #1 をマージしてよい"));
  const meta = metaId();
  for (let i = 0; i < 10; i++) await d.stopped();
  const mine = myTurnAsks(await d.asks());
  const past = mine[10]!;
  expect(past).toBeDefined();
  const decision = mine.find((a) => a.kind === "decision")!;
  const permitting = decision.choices.find((_, i) => decision.grants[i])!;
  const plain = decision.choices.find((c) => c !== permitting)!;

  const [r] = await d.say("出して", fence({ op: "show", items: [{ ask: past.id }, { workspaceId: meta, issue: decision.issue!.number }, { ask: decision.id, choice: choiceKey(plain) }, { workspaceId: meta, issue: decision.issue!.number }, { ask: "stop:none" }] }));
  expect(r).toMatchObject({ op: "show", ok: true, text: expect.stringContaining("stop:none") });
  expect(r!.shows).toEqual([{ askId: past.id }, { askId: decision.id, choice: plain }]);
  // a choice that permits, or that the question does not have, is not shown as chosen
  const [p] = await d.say("それ", fence({ op: "show", items: [{ ask: decision.id, choice: choiceKey(permitting) }] }));
  expect(p!.shows).toEqual([{ askId: decision.id }]);
  const [n] = await d.say("Z", fence({ op: "show", items: [{ ask: decision.id, choice: "Z" }] }));
  expect(n).toMatchObject({ ok: true, shows: [{ askId: decision.id }], text: expect.stringContaining("「Z」") });
  const [none] = await d.say("無い", fence({ op: "show", items: [{ workspaceId: meta, issue: 999999 }] }));
  expect(none).toMatchObject({ ok: false, text: expect.stringContaining("#999999") });
  expect(none).not.toHaveProperty("shows");

  for (const id of [past.id, decision.id]) expect((await open(d, id))?.state).toBe("open");
  expect(answers()).toEqual([]);
  expect(d.core.db.sqlite.query("SELECT count(*) AS n FROM task_grants").get()).toEqual({ n: 0 });

  // a patrol's proposal shows nothing
  const conductor = d.conductor().id;
  d.core.tasks.record(conductor, { t: "conduct.patrol", morning: false, text: "x", proposals: [{ op: "show", items: [{ ask: past.id }] }] });
  const seq = d.core.db.listEvents(conductor).at(-1)!.seq;
  const pressed = await j(await d.screen("/api/conductor/proposals", { seq, index: 0 }));
  expect(pressed).toMatchObject({ op: "show", ok: false, text: expect.stringContaining("見回り") });
  expect(pressed).not.toHaveProperty("shows");
});

test("words never answer a tool approval, a question with a permission, a change of settings or a batch, and record no permission", async () => {
  using login = passkeyLogin();
  const permitting = waitsGh({ i304: [[PROCEEDING.replace("- B: 書き換える", "- B: 書き換える — 許可: PR #3 をマージしてよい"), "2026-09-25T00:00:00Z"]] }).gh;
  const d = await daemon(rewritten("影響: 移行が要らない", "影響: 移行が要らない — 許可: PR #1 をマージしてよい", permitting), login);
  const decision = (await d.asks()).find((a) => a.kind === "decision" && !a.proceeding)!;
  expect(decision.grants.some((g) => g !== null)).toBe(true);
  const proceeding = (await d.asks()).find((a) => a.proceeding)!;
  expect(proceeding.grants.some((g) => g !== null)).toBe(true);
  const grant = await d.stopped({ reason: "permission", grant: "PR #2 をマージしてよい" });
  const refusedRunner = await d.stopped({ reason: "permission", evidence: "gh が拒んだ" });
  const approving = d.core.tasks.create({ cwd: home!, title: "承認", prompt: "ASK", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(approving.id)!.status === "waiting");
  const approval = (await d.asks()).find((a) => a.kind === "approval")!;
  const meta = d.core.db.getWorkspace(metaId())!;
  const change = d.core.db.recordConfigChange({ workspaceId: meta.id, at: Date.now(), source: "call", after: JSON.stringify({ ci: { steps: [] } }), keys: ["ci"], state: "pending" });
  const config = `config:${meta.id}:${change.id}`;
  await waitFor(async () => !!(await open(d, config)));

  const ids = [decision.id, grant.ask.id, refusedRunner.ask.id, approval.id, config, proceeding.id, "batch:sso", `proceed-all:${meta.id}`];
  const got = await d.say(
    "はい",
    ids.map((ask) => fence(ask === config ? { op: "answer", ask, confirm: true } : { op: "answer", ask, text: "はい" })).join(""),
    ids.length,
  );
  expect(got.map((r) => [r.ok, r.askId])).toEqual(ids.map((id) => [false, id]));
  for (const r of got) expect(r.text).toContain("画面のボタンで答えてください");
  // the refusal brings the question's buttons
  expect(got.filter((r) => r.askId === decision.id || r.askId === proceeding.id).map((r) => r.shows)).toEqual([[{ askId: decision.id }], [{ askId: proceeding.id }]]);
  // by a choice too, and by its short head
  const [choice] = await d.say("A", fence({ op: "answer", ask: decision.id, choice: "A" }));
  expect(choice).toMatchObject({ ok: false });
  // the recommended choice of a question the work went on from, which permits nothing itself
  const [recommended] = await d.say("推奨で", fence({ op: "answer", ask: proceeding.id, confirm: true }));
  expect(recommended).toMatchObject({ ok: false, text: expect.stringContaining("許可文のある問い") });
  for (const id of ids.slice(0, 6)) expect((await open(d, id))?.state).toBe("open");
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
      { op: "send", taskId: conductor, text: "x" },
      { op: "send", taskId: "task_none", text: "x" },
    ].map(fence).join(""),
    4,
  );
  expect(refused.map((r) => r.ok)).toEqual([false, false, false, false]);
  expect(d.tasks()).toHaveLength(before + 2);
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

const uuid = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
type Daemon = Awaited<ReturnType<typeof daemon>>;

/** A Task in the meta workspace whose first turn is over (`HOLD`: at work), holding session id `session`. */
async function taskWith(d: Daemon, title: string, session: string, prompt = "p") {
  const t = d.core.tasks.create({ cwd: home!, workspaceId: metaId(), title, prompt, runner: "claude" });
  await waitFor(async () => d.core.db.getTask(t.id)!.status === (prompt === "HOLD" ? "running" : "done"));
  d.core.db.updateTask(t.id, { runnerSessionId: session });
  return t;
}

/** What the runner of the conductor's last turn was given ahead of the message. */
const given = (d: Daemon) => d.runs.filter((r) => r.opts.cwd.endsWith("/conductor")).at(-1)!.opts.preamble!;
const lineOf = (text: string, id: string) => text.split("\n").find((l) => l.startsWith(`- ${id}`)) ?? "";

test("a Task at work, a finished one and an archived one are written by their id, their session id and a replaced one, and stay written in a message without the id", async () => {
  const d = await daemon();
  // 30400 is a Task Issue of PBI 304 (fixtures/github-import.ts)
  const running = await taskWith(d, "#30400 実装: 動いている", uuid(1), "HOLD");
  const finished = await taskWith(d, "#302 要望を PBI に", uuid(2));
  const archived = await taskWith(d, "古い調べもの", uuid(3));
  d.core.db.updateTask(archived.id, { archivedAt: Date.now() });
  const tasks = [
    { task: running, now: uuid(1), old: uuid(11), line: ["#30400 実装: 動いている", "状態: running", "PBI #304"] },
    { task: finished, now: uuid(2), old: uuid(12), line: ["#302 要望を PBI に", "状態: done", "要望 #302"] },
    { task: archived, now: uuid(3), old: uuid(13), line: ["古い調べもの", "状態: done・アーカイブ済み", "PBI: 記録なし"] },
  ];
  for (const t of tasks) d.core.db.appendEvent(t.task.id, { t: "session.start", runner: "claude", runnerSessionId: t.old, cwd: home! });
  const meta = d.core.db.getWorkspace(metaId())!.name;
  const written = (id: string, t: (typeof tasks)[number]) => {
    const line = lineOf(given(d), id);
    for (const part of [t.task.id, `workspace: ${meta}`, ...t.line]) expect(line).toContain(part);
  };

  const kinds = [(t: (typeof tasks)[number]) => t.task.id, (t: (typeof tasks)[number]) => t.now, (t: (typeof tasks)[number]) => t.old];
  for (const id of kinds) {
    const words = `${tasks.map(id).join(" と ")} はどれ？`;
    await d.say(words, "はい", 0);
    for (const t of tasks) written(id(t), t);
    await d.say("それに伝える前に教えて", "はい", 0);
    for (const t of tasks) written(id(t), t);
  }
  await d.say(`${uuid(99)} は？`, "はい", 0);
  expect(lineOf(given(d), uuid(99))).toContain("見つかりません");
});

test("a finished Task and an archived one are told through the same session, on a closed process and an open one, and wait in the queue when no slot is free", async () => {
  const d = await daemon();
  const finished = await taskWith(d, "終わった作業", uuid(1));
  const archived = await taskWith(d, "しまった作業", uuid(2));
  const open = await taskWith(d, "プロセスが残る作業", uuid(3));
  for (const t of [finished, archived]) await d.core.tasks.releaseAndWait(t.id);
  d.core.db.updateTask(archived.id, { archivedAt: Date.now() });
  const before = d.runs.length;

  const got = await d.say("三つに伝えて", [finished, archived, open].map((t) => fence({ op: "send", taskId: t.id, text: `続けて ${t.id}` })).join(""), 3);
  expect(got.map((r) => [r.ok, r.taskId])).toEqual([finished, archived, open].map((t) => [true, t.id]));
  expect(got[0]!.text).toContain("終わった作業（会話の続きを始めました）");
  expect(got[1]!.text).toContain("しまった作業（会話の続きを始めました）");
  for (const [t, session] of [[finished, uuid(1)], [archived, uuid(2)]] as const) {
    const run = d.runs.slice(before).find((r) => r.opts.prompt.includes(`続けて ${t.id}`))!;
    expect(run.opts).toMatchObject({ resumeSessionId: session, synthetic: true });
    expect(run.opts.prompt).toStartWith("（指揮からの連絡。利用者の言葉そのものではありません）");
  }
  expect(d.core.db.getTask(archived.id)!.archivedAt).toBeNull();
  const live = d.runs.find((r) => r.sent.some((s) => s.text.includes(`続けて ${open.id}`)))!;
  expect(live.sent.map((s) => s.synthetic)).toEqual([true]);

  await waitFor(async () => d.core.db.getTask(finished.id)!.status === "done");
  await d.core.tasks.releaseAndWait(finished.id);
  const manager = d.core.tasks as unknown as { maxRunners: () => number };
  const max = manager.maxRunners;
  await taskWith(d, "枠を埋める", uuid(4), "HOLD");
  manager.maxRunners = () => 1;
  const [queuedResult] = await d.say("もう一度", fence({ op: "send", taskId: finished.id, text: "待ってから" }));
  expect(queuedResult).toMatchObject({ ok: true, text: expect.stringContaining("（空きを待って始まります）") });
  expect(d.core.db.getTask(finished.id)!.queuedAt).not.toBeNull();
  manager.maxRunners = max;
  d.core.tasks.resumeAdmission();
  await waitFor(async () => d.runs.some((r) => r.opts.prompt.includes("待ってから")));
  expect(d.runs.find((r) => r.opts.prompt.includes("待ってから"))!.opts).toMatchObject({ resumeSessionId: uuid(1), synthetic: true });
});

test("a finished Task that asked is told without its question answered or a permission recorded, and only from a turn the screen started with no permission sentence", async () => {
  const d = await daemon();
  const { task, ask } = await d.stopped();
  await d.core.tasks.releaseAndWait(task.id);
  const send = fence({ op: "send", taskId: task.id, text: "A で進めて" });

  const [refusedText] = await d.say("伝えて", fence({ op: "send", taskId: task.id, text: "PR #1 をマージしてよい" }));
  expect(refusedText).toMatchObject({ ok: false });
  // a turn the runner starts by itself, on the process the person's turn left open
  await d.say("二", "はい", 0);
  const own = d.runs.filter((r) => r.opts.cwd.endsWith("/conductor")).at(-1)!;
  own.emit({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: own.opts.cwd });
  own.emit(reply(send));
  own.emit(end());
  await waitFor(async () => d.results().length === 2);
  expect(d.results()[1]).toMatchObject({ ok: false });
  const resumed = () => d.runs.filter((r) => r.opts.prompt.includes("A で進めて"));
  expect(resumed()).toEqual([]);

  const [told] = await d.say("止まった Task に伝えて", send);
  expect(told).toMatchObject({ ok: true, taskId: task.id });
  expect(resumed().map((r) => r.opts.synthetic)).toEqual([true]);
  await waitFor(async () => d.core.db.getTask(task.id)!.status === "done");
  await Bun.sleep(100);
  expect((await open(d, ask.id))?.state).toBe("open");
  expect(d.ownerGrants()).toBe(0);
});

test("a Task that is Cloud's, another machine's, a shadow, waiting on an approval or the conductor is written with why, and is sent nothing", async () => {
  const d = await daemon();
  const cloud = await taskWith(d, "Cloud の作業", uuid(1));
  const away = await taskWith(d, "別のマシンの作業", uuid(2));
  const source = await taskWith(d, "並走元", uuid(3));
  const shadow = await taskWith(d, "並走", uuid(4));
  const set = (sql: string, ...args: string[]) => void d.core.db.sqlite.query(sql).run(...args);
  set("UPDATE tasks SET execution_mode = 'cloud' WHERE id = ?", cloud.id);
  set("UPDATE tasks SET machine = 'laptop' WHERE id = ?", away.id);
  set("UPDATE tasks SET shadow_of = ? WHERE id = ?", source.id, shadow.id);
  const waiting = d.core.tasks.create({ cwd: home!, title: "承認待ち", prompt: "ASK", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(waiting.id)!.status === "waiting");
  await d.say("指揮を作る", "はい", 0);
  const cases = [[cloud.id, "Cloud の Task"], [away.id, "別のマシン"], [shadow.id, "並走"], [waiting.id, "承認待ち"], [d.conductor().id, "指揮自身"]] as const;
  const before = d.runs.filter((r) => !r.opts.cwd.endsWith("/conductor")).length;

  const got = await d.say(`${cases.map(([id]) => id).join(" ")} に伝えて`, [...cases.map(([id]) => id), "task_000000000000"].map((taskId) => fence({ op: "send", taskId, text: "x" })).join(""), 6);
  for (const [id, why] of cases) expect(lineOf(given(d), id)).toContain(`渡せません: ${why}`);
  expect(got.map((r) => r.ok)).toEqual([false, false, false, false, false, false]);
  cases.forEach(([, why], i) => expect(got[i]!.text).toContain(why));
  expect(got[5]!.text).toContain("その id の Task はありません");
  expect(d.runs.filter((r) => !r.opts.cwd.endsWith("/conductor"))).toHaveLength(before);
  expect(d.runs.flatMap((r) => r.sent)).toEqual([]);
});

test("a Task whose first turn waits, for its planned time or for a free slot, is sent nothing and starts later with the person's request as it was", async () => {
  const d = await daemon();
  await taskWith(d, "枠を埋める", uuid(1), "HOLD");
  const manager = d.core.tasks as unknown as { maxRunners: () => number };
  const max = manager.maxRunners;
  manager.maxRunners = () => 1;
  const planned = d.core.tasks.create({ cwd: home!, title: "開始待ち", prompt: "はじめの頼み A", runner: "claude" }, undefined, undefined, { deferUntil: Date.now() + 3_600_000 });
  const inQueue = d.core.tasks.create({ cwd: home!, title: "空き待ち", prompt: "はじめの頼み B", runner: "claude" });
  expect(d.core.db.getTask(inQueue.id)!.queuedAt).not.toBeNull();
  const cases = [[planned, "まだ始まっていない Task"], [inQueue, "空き待ちの Task"]] as const;

  const got = await d.say(`${planned.id} と ${inQueue.id} に伝えて`, cases.map(([t]) => fence({ op: "send", taskId: t.id, text: "追加" })).join(""), 2);
  cases.forEach(([t, why], i) => {
    expect(lineOf(given(d), t.id)).toContain(`渡せません: ${why}`);
    expect(got[i]).toMatchObject({ ok: false, text: expect.stringContaining(why) });
  });
  expect(d.core.db.getTask(planned.id)).toMatchObject({ resumeAt: planned.resumeAt, resumeReason: "start", deferredPrompt: "はじめの頼み A" });

  manager.maxRunners = max;
  d.core.tasks.resumeAdmission();
  await d.core.tasks.startDeferred(planned.id);
  const started = (prompt: string) => d.runs.find((r) => r.opts.prompt === prompt);
  await waitFor(async () => !!started("はじめの頼み A") && !!started("はじめの頼み B"));
  for (const prompt of ["はじめの頼み A", "はじめの頼み B"]) expect(started(prompt)!.opts.synthetic ?? false).toBe(false);
});

test("a finished Task that waits for the answer to its runner's question is sent nothing, with its process open or closed; once the person answered, it is", async () => {
  const d = await daemon();
  const asking = await taskWith(d, "色を聞く", uuid(1), "QUESTION");
  const run = d.runs.find((r) => r.opts.prompt === "QUESTION")!;
  const card = async () => (await d.asks()).find((a) => a.task?.id === asking.id && a.state === "open")?.questions.map((q) => q.question);
  const send = fence({ op: "send", taskId: asking.id, text: "追加" });
  for (const closed of [false, true]) {
    if (closed) await d.core.tasks.releaseAndWait(asking.id);
    const [got] = await d.say(`${asking.id} に伝えて`, send);
    expect(got).toMatchObject({ ok: false, text: expect.stringContaining("質問の返事を待っている") });
    expect(lineOf(given(d), asking.id)).toContain("渡せません: 質問の返事を待っている");
    expect(await card()).toEqual(["どちらの色？"]);
  }
  expect(run.sent).toEqual([]);

  await d.core.tasks.send(asking.id, "青");
  await waitFor(async () => d.runs.some((r) => r.opts.prompt.includes("青")) && d.core.db.getTask(asking.id)!.status === "done");
  expect((await d.say("もう一度伝えて", send))[0]).toMatchObject({ ok: true });
});

test("the paths of a message's attachments are no ids of the person's: the five Tasks named before it stay written", async () => {
  const d = await daemon();
  const five = [1, 2, 3, 4, 5].map((n) => `task_${String(n).padStart(12, "0")}`);
  await d.say(five.join(" "), "はい", 0);
  const form = new FormData();
  form.append("file", new File(["x"], `${uuid(7)}.png`, { type: "image/png" }));
  const attachments = (await j(await fetch(`${d.base}/api/attachments`, { method: "POST", body: form }))) as Array<{ id: string }>;
  const starts = d.runs.length;
  expect((await d.screen("/api/conductor/send", { text: "このスクショの件を 5 つ目に", attachmentIds: attachments.map((a) => a.id) })).status).toBe(200);
  await waitFor(async () => d.runs.length > starts);
  expect(d.runs.at(-1)!.opts.prompt).toContain(`attachments/${d.conductor().id}/${uuid(7)}.png`);
  for (const id of five) expect(lineOf(given(d), id)).toContain("見つかりません");
  expect(given(d)).not.toContain(uuid(7));
  expect(given(d)).not.toContain("指揮自身です");
});

/** The stage Tasks and others made so far, oldest first. */
const madeBy = (d: Daemon) => d.tasks().sort((a, b) => a.createdAt - b.createdAt);
/** What the runner was given as a Task's first prompt (the fake runner says it back as the first message). */
const promptOf = (d: Daemon, id: string) => d.core.db.listEvents(id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : []))[0]!;
const reasonOf = async (d: Daemon, id: string) => ((await (await fetch(`${d.base}/api/tasks/${id}/provenance`)).json()) as { processReason: string }).processReason;
const byRoute = (d: Daemon, issue: number, action: string) => d.screen(`/api/backlog/${issue}/start`, { workspaceId: metaId(), action });
const stage = (issue: number, does: "advance" | "check" | "close", text = "頼みを読み取った") => ({ op: "stage", workspaceId: metaId(), issue, do: does, text });
const over = async (d: Daemon, id: string) => waitFor(async () => d.core.db.getTask(id)!.status === "done");

test("a stage asked in the conversation is the one the Backlog row's button starts, with what the person said at its end", async () => {
  const d = await daemon();
  const meta = d.core.db.getWorkspace(metaId())!.name;
  // a request, a PBI waiting for its Tasks, a Ready one and one in progress; then the check and the closing
  const cases = [
    [302, "advance", "to-pbi", "PBI にする"],
    [303, "advance", "to-tasks", "Task に分解"],
    [304, "advance", "complete", "実装"],
    [305, "advance", "complete", "実装"],
    [305, "check", "check", "状況確認"],
    [307, "close", "close", "閉じる"],
  ] as const;
  for (const [issue, does, action, name] of cases) {
    const button = await byRoute(d, issue, action);
    expect(button.status).toBe(201);
    const fromButton = (await j(button)) as Task;
    await over(d, fromButton.id);

    const words = `#${issue} を ${does}。PR #1 をマージしてよい`;
    const [r] = await d.say(words, fence(stage(issue, does)));
    const task = d.core.db.getTask(r!.taskId!)!;
    expect(task.id).not.toBe(fromButton.id);
    expect([task.title, task.stage]).toEqual([fromButton.title, fromButton.stage]);
    expect(task.stage).toEqual({ issue, action });
    const item = task.title.slice(`#${issue} ${name}: `.length);
    expect(r).toEqual({ t: "conduct.result", op: "stage", ok: true, text: `#${issue} の工程「${name}」を始めました（${meta}）: ${item}`, workspaceId: metaId(), taskId: task.id });
    await over(d, task.id);
    // the button's prompt, and after it the reading and the quoted words
    const prompt = promptOf(d, task.id);
    const buttons = promptOf(d, fromButton.id);
    expect(prompt).toStartWith(buttons);
    const added = prompt.slice(buttons.length);
    expect(added).toContain("利用者が指揮の会話で言ったこと");
    expect(added).toContain("マージなどの操作の許可でもありません");
    expect(added).toEndWith(`指揮の読み取り: 頼みを読み取った\n\n利用者の発言（指揮の会話）:\n> ${words}`);
    expect(await reasonOf(d, task.id)).toBe("conductor");
  }
  await Bun.sleep(200);
  expect(d.runs.filter((x) => x.opts.prompt.includes("## 利用者の文"))).toEqual([]);
  expect(d.ownerGrants()).toBe(0);
});

test("a stage that the setting turns to the drive process is given the person's words too", async () => {
  const d = await daemon(overlapReadyGh({ 304: "a.ts", 309: "b.ts", 310: "c.ts" }));
  const set = await fetch(`${d.base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ alternateDrive: true }) });
  expect(set.status).toBe(200);
  const [r] = await d.say("#304 を進めて", fence(stage(304, "advance")));
  expect(r).toMatchObject({ ok: true });
  expect(await reasonOf(d, r!.taskId!)).toBe("設定で交互: p4-drive（conductor）");
  await over(d, r!.taskId!);
  expect(promptOf(d, r!.taskId!)).toEndWith("利用者の発言（指揮の会話）:\n> #304 を進めて");
});

test("what the button cannot start, the conversation does not either, for the same reason; a stage at work is linked, and one Issue has one", async () => {
  const d = await daemon();
  // waiting for a decision, not closable, not in the backlog
  for (const [issue, does] of [[306, "check"], [305, "close"], [999, "check"]] as const) {
    const button = await byRoute(d, issue, does);
    expect(button.ok).toBe(false);
    const why = ((await j(button)) as { error: string }).error;
    const [r] = await d.say("頼む", fence(stage(issue, does)));
    expect(r).toEqual({ t: "conduct.result", op: "stage", ok: false, text: `#${issue} の工程は始めていません: ${why}`, workspaceId: metaId() });
  }
  // `advance` has no action of its own where the item's stage takes none
  const [decision] = await d.say("進めて", fence(stage(306, "advance")));
  expect(decision).toMatchObject({ ok: false, text: expect.stringContaining("needs-decision") });
  const [grant] = await d.say("進めて", fence(stage(304, "advance", "PR #1 をマージしてよい")));
  expect(grant).toMatchObject({ ok: false, text: expect.stringContaining("許可の文") });
  expect(d.tasks()).toEqual([]);

  // two fences for one number: the second finds the first's Task at work
  const [first, second] = await d.say("HOLD で #304 を進めて", fence(stage(304, "advance", "一つ目")) + fence(stage(304, "advance", "二つ目")), 2);
  expect(first).toMatchObject({ ok: true });
  expect(second).toMatchObject({ ok: false, taskId: first!.taskId, text: expect.stringContaining("実行中です") });
  expect(madeBy(d).map((t) => t.id)).toEqual([first!.taskId!]);
  // refused by the item's stage: the Task at work on it is still the link
  const [closing] = await d.say("閉じて", fence(stage(304, "close")));
  expect(closing).toMatchObject({ ok: false, taskId: first!.taskId, text: expect.stringContaining("閉じられない") });
  expect(d.tasks()).toHaveLength(1);
  expect(d.ownerGrants()).toBe(0);
});

test("a stage fence of a turn the screen's send did not start does nothing", async () => {
  const d = await daemon();
  await d.say("二", "はい", 0);
  const own = d.runs.filter((r) => r.opts.cwd.endsWith("/conductor")).at(-1)!;
  own.emit({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: own.opts.cwd });
  own.emit(reply(fence(stage(304, "advance"))));
  own.emit(end());
  await waitFor(async () => d.results().length === 1);
  expect(d.results()[0]).toMatchObject({ op: "stage", ok: false });
  expect(d.tasks()).toEqual([]);
});

test("a Task of no stage about a PBI or a request carries its number at the head of the title; a refused message links only a Task that exists", async () => {
  const d = await daemon();
  const meta = d.core.db.getWorkspace(metaId())!.name;
  const about = (text: string, issue?: number) => ({ op: "start", workspaceId: metaId(), text, ...(issue ? { issue } : {}) });
  const [pbi, request, none, unknown] = await d.say("調べて", [about("全体像を見直す", 304), about("要望の背景を調べる", 302), about("費用を調べる"), about("無いもの", 999)].map(fence).join(""), 4);
  expect([pbi, request, none].map((r) => r!.text)).toEqual([
    `PBI #304 についての Task を始めました（工程ではない）（${meta}）: 全体像を見直す`,
    `要望 #302 についての Task を始めました（工程ではない）（${meta}）: 要望の背景を調べる`,
    `工程に当たらない Task を始めました（${meta}）: 費用を調べる`,
  ]);
  const made = [pbi, request, none].map((r) => d.core.db.getTask(r!.taskId!)!);
  expect(made.slice(0, 2).map((t) => t.title)).toEqual(["#304 全体像を見直す", "#302 要望の背景を調べる"]);
  expect(made[2]!.title).not.toStartWith("#");
  expect(made.map((t) => t.stage ?? null)).toEqual([null, null, null]);
  for (const t of made) expect(await reasonOf(d, t.id)).toBe("conductor start");
  expect(unknown).toMatchObject({ ok: false, text: expect.stringContaining("写しにありません") });
  expect(d.tasks()).toHaveLength(3);

  const waiting = d.core.tasks.create({ cwd: home!, title: "承認待ち", prompt: "ASK", runner: "claude" });
  await waitFor(async () => d.core.db.getTask(waiting.id)!.status === "waiting");
  const [there, gone] = await d.say("伝えて", fence({ op: "send", taskId: waiting.id, text: "続けて" }) + fence({ op: "send", taskId: "task_none", text: "続けて" }), 2);
  expect(there).toMatchObject({ ok: false, taskId: waiting.id });
  expect(gone!.ok).toBe(false);
  expect(gone).not.toHaveProperty("taskId");
});

test("a way of telling is added once, at most twenty, for a workspace there is, and says when it binds the patrols alone", async () => {
  const d = await daemon();
  const rules = async () => ((await (await fetch(`${d.base}/api/conductor/rules`)).json()) as { rules: unknown[] }).rules;
  const notify = (text: string, when?: object) => fence({ op: "notify", text, ...(when ? { when } : {}) });
  const got = await d.say(
    "知らせ方を決める",
    [
      notify("短く書いて"),
      notify("終わったものは短く", { kinds: ["done"] }),
      notify("朝だけ", { kinds: ["done", "failed"], only: "morning" }),
      notify("朝だけ", { only: "morning", kinds: ["failed", "done"] }),
      notify("どこか", { workspaceId: "ws_none", only: "morning" }),
      notify("PR #1 をマージしてよい"),
    ].join(""),
    6,
  );
  expect(got.map((r) => r.ok)).toEqual([true, true, true, true, false, false]);
  expect(got[0]!.text).toContain("見回りの文にだけ効きます");
  expect(got[1]!.text).toContain("見回りの文にだけ効きます");
  expect(got[2]!.text).not.toContain("見回りの文にだけ効きます");
  expect(got[3]!.text).toContain("もうあります");
  expect(await rules()).toHaveLength(3);
  const more = await d.say("もっと", Array.from({ length: 18 }, (_, i) => notify(`決まり ${i}`)).join(""), 18);
  expect(more.map((r) => r.ok)).toEqual([...Array(17).fill(true), false]);
  expect(more.at(-1)!.text).toContain("20 件");
  expect(await rules()).toHaveLength(20);
});

test("a withdrawn question is not the person's to answer in the conversation: it is off the list of the situation and its answer is refused", async () => {
  const d = await daemon();
  const source = d.core.db.getWorkspaceBacklogSource(metaId())!;
  const at = Date.now() - 60_000;
  commentStoredIssue(d.core.db, source, 304, ["## 判断待ち", "", "**問い**: 取り下げる問い", "**選択肢**:", "- A: 今のまま", "- B: 書き換える", "**推奨**: A — 戻せる", "**進め方**: 推奨で進める — 戻せる変更"].join("\n"), at);
  const ask = (await d.asks()).find((a) => a.proceeding && a.question === "取り下げる問い")!;
  expect(ask).toMatchObject({ state: "open", needs: "person" });
  await d.say("状況は", "はい", 0);
  expect(given(d)).toContain("取り下げる問い");
  commentStoredIssue(d.core.db, source, 304, `## 判断待ちの取り下げ\n計画を直した — 問い ${new Date(at).toISOString()}`);
  const [r] = await d.say("304 は A", fence({ op: "answer", ask: ask.id, confirm: true }));
  expect(r).toMatchObject({ op: "answer", ok: false });
  expect(r!.text).toContain("この問いは取り下げられました");
  // with the passkey login on too: a button that is gone is not what the person is sent to
  const said: AgentEvent[] = [];
  const sc = { db: d.core.db, cfg: { sessionPublicKey: "key" }, judgeStop: new AbortController(), tasks: { record: (_id: string, ev: AgentEvent) => void said.push(ev) } };
  await runConductOps(sc as unknown as Parameters<typeof runConductOps>[0], "task_1", { found: [{ ok: true, op: { op: "answer", ask: ask.id, confirm: true } }], heard: [{ text: "推奨でいい", added: false }], ok: true });
  expect(said).toMatchObject([{ t: "conduct.result", ok: false, text: expect.stringContaining("この問いは取り下げられました") }]);
  expect(answers().filter((b) => b.startsWith("## 回答"))).toEqual([]);
  expect((await d.asks()).some((a) => a.question === "取り下げる問い" && a.state === "open")).toBe(false);
  await d.say("今の状況は", "はい", 0);
  expect(given(d)).toContain("利用者の番の問い: ");
  expect(given(d)).not.toContain("取り下げる問い");
});
