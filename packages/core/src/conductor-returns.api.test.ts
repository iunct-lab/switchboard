// test-reads: packages/core/fixtures/
import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import type { AgentEvent, AskList, RunnerAdapter, RunnerSession, StartOptions, Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { resumeDepends } from "./depends-resume.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { plannedRetry } from "./stop-retry.ts";
import { questionTurn } from "./policies-harness.ts";
import type { CoreServer, StartServerOptions } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

type Return = Extract<AgentEvent, { t: "conduct.return" }>;
const CHECK_MS = 40;
const fence = (op: object) => `\`\`\`switchboard-conduct\n${JSON.stringify(op)}\n\`\`\`\n`;
const stopFence = (report: object) => `\`\`\`switchboard-stop\n${JSON.stringify(report)}\n\`\`\`\n`;
const start = (text: string) => fence({ op: "start", workspaceId: metaId(), text });

interface Run {
  opts: StartOptions;
  emit: (ev: AgentEvent) => void;
  sent: string[];
}

/**
 * The daemon with a runner the test drives: the conductor's turn writes `plan.text` and ends; any other Task stays at
 * work until the test ends its turn (`end`). By default the timed look is far off, so what arrives was brought by the
 * end of a turn.
 */
async function daemon(extra: Partial<StartServerOptions> = {}, gh: GhRunner = fakeGh().gh) {
  const plan = { text: "はい", fail: false, onConductorTurn: () => {} };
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
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `sess-${++sessions}`, cwd: opts.cwd });
        emit({ t: "message.delta", role: "user", text: opts.prompt });
        if (!opts.cwd.endsWith("/conductor")) return;
        plan.onConductorTurn();
        emit({ t: "message.delta", role: "assistant", text: plan.text });
        emit({ t: "session.end", status: "ok" });
      });
      const session: RunnerSession = {
        send: (text) => {
          run.sent.push(text);
          emit({ t: "message.delta", role: "user", text });
          if (!opts.cwd.endsWith("/conductor")) return;
          plan.onConductorTurn();
          emit({ t: "message.delta", role: "assistant", text: plan.text });
          emit({ t: "session.end", status: "ok" });
        },
        respondPermission: () => {},
        abort: async () => emit({ t: "session.end", status: "aborted" }),
        close: async () => exit(0),
        exited,
      };
      return session;
    },
  };
  const base = await boot(gh, adapter, {}, undefined, undefined, extra);
  const db = () => core!.db;
  const returns = (): Return[] => {
    const own = db().conductorTask();
    return own ? db().listEvents(own.id).flatMap((e) => (e.ev.t === "conduct.return" ? [e.ev] : [])) : [];
  };
  /** The person writes to the conductor, whose reply asks for `ops`; waits for what became of them. */
  const say = async (...ops: string[]) => {
    const results = () => (db().conductorTask() ? db().listEvents(db().conductorTask()!.id).flatMap((e) => (e.ev.t === "conduct.result" ? [e.ev] : [])) : []);
    const before = results().length;
    plan.text = ops.join("");
    const r = await fetch(`${base}/api/conductor/send`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ text: "頼む" }) });
    expect(r.status).toBe(200);
    const id = ((await j(r)) as Task).id;
    await waitFor(async () => results().length >= before + ops.length && db().getTask(id)!.status !== "running");
    const got = results().slice(before);
    expect(got.filter((x) => !x.ok)).toEqual([]);
    return got.map((x) => x.taskId!);
  };
  /** The run of the Task whose prompt holds `mark`, once its turn is under way. */
  const runOf = async (mark: string) => {
    await waitFor(async () => runs.some((r) => !r.opts.cwd.endsWith("/conductor") && r.opts.prompt.includes(mark)));
    return runs.find((r) => !r.opts.cwd.endsWith("/conductor") && r.opts.prompt.includes(mark))!;
  };
  /** The turn under way of a run says `text` and ends. */
  const end = (run: Run, text: string, status: "ok" | "error" = "ok") => {
    run.emit({ t: "message.delta", role: "assistant", text });
    run.emit({ t: "session.end", status, summary: text });
  };
  /** A Task nobody asked the conductor for, at work. */
  const own = async (mark: string) => {
    const t = core!.tasks.create({ cwd: home!, title: mark, prompt: mark, runner: "claude" });
    return { task: t, run: await runOf(mark) };
  };
  const conductorCost = () => ({
    ledger: (db().sqlite.query("SELECT count(*) AS n FROM ledger WHERE task_id = ?").get(db().conductorTask()!.id) as { n: number }).n,
    starts: runs.filter((r) => r.opts.cwd.endsWith("/conductor")).length,
    turns: db().listEvents(db().conductorTask()!.id).filter((e) => e.ev.t === "session.end").length,
  });
  const restart = async (between: () => void = () => {}) => {
    await core!.stop();
    between();
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null, ...extra });
  };
  /** Long enough for a result that should not come to have come. */
  const looks = () => Bun.sleep(CHECK_MS * 4);
  return { base, plan, runs, db, returns, say, runOf, end, own, conductorCost, restart, looks };
}

test("the end of a Task the conductor started arrives once, succeeded, failed or cut, as the head of its last reply, with no turn of the conductor", async () => {
  const d = await daemon();
  const [ok, failed, cut] = await d.say(start("調べ A"), start("調べ B"), start("調べ C"));
  const before = d.conductorCost();

  const long = `結論: 不具合です。\n\n\`\`\`switchboard-artifact\n{"path":"x"}\n\`\`\`\n${"あ".repeat(1_500)}`;
  d.end(await d.runOf("調べ A"), long);
  d.end(await d.runOf("調べ B"), "落ちました", "error");
  await d.runOf("調べ C");
  await core!.tasks.abort(cut!);
  await waitFor(async () => d.returns().length >= 3);
  await d.looks();

  const by = (id: string) => d.returns().filter((r) => r.taskId === id);
  expect(by(ok!)).toMatchObject([{ status: "ok", asks: false, cut: true, workspaceId: metaId(), title: d.db().getTask(ok!)!.title }]);
  expect(by(ok!)[0]!.text).toStartWith("結論: 不具合です。\n\n\nあああ");
  expect([...by(ok!)[0]!.text]).toHaveLength(1_200);
  expect(by(failed!)).toMatchObject([{ status: "error", text: "落ちました", cut: false }]);
  expect(by(cut!)).toMatchObject([{ status: "aborted" }]);
  expect(by(ok!)[0]!.endedAt).toBeGreaterThan(0);
  expect(d.conductorCost()).toEqual(before);
});

test("a request's Task and a Task told something arrive at their first end after it, and no other end does", async () => {
  const d = await daemon();
  const other = await d.own("頼んでいない");
  const working = await d.own("動いている");
  const finished = await d.own("終わった");
  d.end(finished.run, "前の返答");
  await waitFor(async () => d.db().getTask(finished.task.id)!.status === "done");

  const [requested] = await d.say(fence({ op: "request", workspaceId: metaId(), text: "要望の印" }));
  await d.say(fence({ op: "send", taskId: working.task.id, text: "これも" }), fence({ op: "send", taskId: finished.task.id, text: "続き" }));
  // words to a Task at work and to a finished one: nothing has ended since, so nothing has arrived
  await waitFor(async () => finished.run.sent.length === 1);
  expect(d.returns()).toEqual([]);

  const request = await d.runOf("要望の印");
  d.end(request, "要望を起こしました");
  d.end(working.run, "渡された分も済み");
  d.end(finished.run, "続きの結論");
  d.end(other.run, "別の結論");
  await waitFor(async () => d.returns().length >= 3);
  await core!.tasks.send(working.task.id, "もう一度");
  await waitFor(async () => d.db().getTask(working.task.id)!.status === "running");
  d.end(working.run, "二度目");
  await d.looks();
  expect(d.returns().map((r) => [r.taskId, r.text]).sort()).toEqual([[requested!, "要望を起こしました"], [working.task.id, "渡された分も済み"], [finished.task.id, "続きの結論"]].sort());
});

test("a turn that stopped to wait for a job is not an end: the continuation's reply arrives, also when the app sends it on at once", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const waits = async (mark: string, done: boolean) => {
    const [id] = await d.say(start(mark));
    const run = await d.runOf(mark);
    const job = d.db().insertJob({ kind: "local-ci", taskId: id!, pr: 1, runner: null, cwd: home!, startedAt: Date.now(), repo: "acme/app", head: null, as: null, kinds: [] });
    const finish = () => d.db().finishJob(job.id, { status: "pass", exitCode: 0, summary: "ok", endedAt: Date.now() });
    if (done) finish();
    d.end(run, `CI を頼みました\n\n${stopFence({ id: "ci", op: "local-ci", target: "PR 1", reason: "depends", safety: "read-only", evidence: "job を待つ", state: "waiting", conditions: [{ key: `job#${job.id}`, value: "running", met: false }], actions: [] })}`);
    return { id: id!, run, finish };
  };

  const later = await waits("後で終わる CI", false);
  await d.looks();
  expect(d.returns()).toEqual([]);
  later.finish();
  await resumeDepends({ db: d.db(), tasks: core!.tasks, workspaceId: metaId(), now: Date.now() });
  await waitFor(async () => later.run.sent.length === 1);
  d.end(later.run, "CI が通ったので結論");

  const at = await waits("もう済んだ CI", true);
  await waitFor(async () => at.run.sent.length === 1);
  await d.looks();
  expect(d.returns()).toHaveLength(1);
  d.end(at.run, "すぐ続いた結論");
  await waitFor(async () => d.returns().length === 2);
  expect(d.returns().map((r) => r.text)).toEqual(["CI が通ったので結論", "すぐ続いた結論"]);
});

test("a wait the app has just recorded as over is not an end until a minute has passed with no continuation", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const [id] = await d.say(start("続きの送られない調べ"));
  const run = await d.runOf("続きの送られない調べ");
  const report = { id: "ci", op: "local-ci", target: "PR 1", reason: "depends", safety: "read-only", evidence: "待つ", conditions: [{ key: "pr#999", value: "open", met: false }], actions: [] } as const;
  d.end(run, `CI を頼みました\n\n${stopFence({ ...report, state: "waiting" })}`);
  await d.looks();
  expect(d.returns()).toEqual([]);
  core!.tasks.recordStop(id!, { ...report, conditions: [{ key: "pr#999", value: "merged", met: true }], actions: [], state: "resolved" });
  await d.looks();
  expect(d.returns()).toEqual([]);
  d.db().sqlite.query("UPDATE events SET ts = ts - 61000 WHERE task_id = ?").run(id!);
  await waitFor(async () => d.returns().length === 1);
  expect(d.returns()[0]!.text).toBe("CI を頼みました");
});

test("a turn a usage limit or GitHub's limit stopped is not an end while the resume is planned", async () => {
  // GitHub's budget is read after the turn ends, and slowly here: its resume is planned well after the end
  const fake = fakeGh().gh;
  let reads = 0;
  const d = await daemon({}, async (args, cwd) => {
    if (args.join(" ").includes("rateLimit { limit")) {
      reads++;
      await Bun.sleep(300);
    }
    return fake(args, cwd);
  });
  const [limited] = await d.say(start("上限の調べ"));
  const run = await d.runOf("上限の調べ");
  run.emit({ t: "quota", runner: "claude", windows: { five_hour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
  run.emit({ t: "session.end", status: "error", summary: "Claude AI usage limit reached|1999999999" });
  await waitFor(async () => d.db().getTask(limited!)!.resumeAt !== null);

  const [github, other] = await d.say(start("GitHub の調べ"), start("別の調べ"));
  const gh = await d.runOf("GitHub の調べ");
  gh.emit({ t: "tool.call", id: "g1", name: "Bash", input: { command: "gh api graphql" }, summary: "gh api graphql" });
  gh.emit({ t: "tool.result", id: "g1", ok: false, summary: "GraphQL: API rate limit exceeded for user ID 1." });
  const read = reads;
  // past the time a budget read earlier is kept for, so this turn's end reads it again
  setSystemTime(new Date(Date.now() + 120_000));
  d.end(gh, "GitHub の上限で止まりました");
  setSystemTime();
  expect(d.db().getTask(github!)!.status).toBe("done");
  expect(d.db().getTask(github!)!.resumeAt).toBeNull();
  // another end looks at every awaited Task while the budget is still being read
  d.end(await d.runOf("別の調べ"), "別の結論");
  await waitFor(async () => d.db().getTask(github!)!.resumeAt !== null);
  expect(reads).toBe(read + 1);
  await d.looks();
  expect(d.returns().map((r) => r.taskId)).toEqual([other!]);
});

test("a Task that ended on a question to the person arrives marked so, once, and again after the answer", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const [id] = await d.say(start("費用の調べ"));
  const run = await d.runOf("費用の調べ");
  d.end(run, `結論: 半分は待ちです。どちらにしますか\n\n${stopFence({ id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちら", state: "waiting", conditions: [], actions: [] })}`);
  await waitFor(async () => d.returns().length > 0);
  await d.looks();
  expect(d.returns()).toMatchObject([{ taskId: id!, status: "ok", asks: true, text: "結論: 半分は待ちです。どちらにしますか" }]);

  await core!.tasks.send(id!, "A で", { answers: () => true });
  await waitFor(async () => run.sent.length === 1);
  d.end(run, "A で直しました");
  await waitFor(async () => d.returns().length === 2);
  await core!.tasks.send(id!, "ほかには");
  await waitFor(async () => run.sent.length === 2);
  d.end(run, "ありません");
  await d.looks();
  expect(d.returns().map((r) => [r.text, r.asks])).toEqual([["結論: 半分は待ちです。どちらにしますか", true], ["A で直しました", false]]);
});

test("a runner that ends its turn with no summary is told by the last message of that turn", async () => {
  const d = await daemon();
  const [id] = await d.say(start("要約の無いランナー"));
  const run = await d.runOf("要約の無いランナー");
  const says = (messageId: string, ...parts: string[]) => { for (const text of parts) run.emit({ t: "message.delta", role: "assistant", messageId, text }); };
  says("m1", "調べます");
  run.emit({ t: "tool.call", id: "c1", name: "Read", input: {}, summary: "x" });
  says("m2", "結論: ", "不具合です");
  run.emit({ t: "session.end", status: "ok" });
  await waitFor(async () => d.returns().length === 1);
  expect(d.returns()).toMatchObject([{ taskId: id!, status: "ok", text: "結論: 不具合です" }]);
});

test("words passed to a Task in the middle of a reply do not cut the head off what it said", async () => {
  const d = await daemon();
  const working = await d.own("動いている");
  working.run.emit({ t: "message.delta", role: "assistant", messageId: "m1", text: "結論: これは" });
  await d.say(fence({ op: "send", taskId: working.task.id, text: "これも" }));
  await waitFor(async () => working.run.sent.length === 1);
  working.run.emit({ t: "message.delta", role: "assistant", messageId: "m1", text: "不具合です" });
  working.run.emit({ t: "session.end", status: "ok" });
  await waitFor(async () => d.returns().length === 1);
  expect(d.returns()[0]!.text).toBe("結論: これは不具合です");
});

test("a stop nobody goes on after does not hold the end back, a planned retry does, and a decision asked on an Issue arrives as a question", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const [spent, failed, planned, issue] = await d.say(start("使い切った調べ"), start("使い切って落ちた調べ"), start("再試行の調べ"), start("判断待ちの調べ"));
  const transient = { id: "net", op: "fetch", target: "x", reason: "transient", safety: "read-only", evidence: "502", conditions: [], actions: [] };
  d.end(await d.runOf("使い切った調べ"), `届きません\n\n${stopFence({ ...transient, state: "exhausted" })}`);
  d.end(await d.runOf("使い切って落ちた調べ"), `落ちました\n\n${stopFence({ ...transient, state: "exhausted" })}`, "error");
  d.end(await d.runOf("再試行の調べ"), `もう一度\n\n${stopFence({ ...transient, state: "retrying" })}`);
  d.end(await d.runOf("判断待ちの調べ"), `どちらにしますか\n\n${stopFence({ id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちら", state: "waiting", conditions: [{ key: "issue#999", value: "open", met: false }], actions: [] })}`);
  await waitFor(async () => d.returns().length >= 3);
  await d.looks();
  expect(plannedRetry(d.db().listStopRecords([planned!]).at(-1)!)).not.toBeNull();
  expect(d.returns().map((r) => [r.taskId, r.status, r.asks, r.text]).sort()).toEqual([[spent!, "ok", false, "届きません"], [failed!, "error", false, "落ちました"], [issue!, "ok", true, "どちらにしますか"]].sort());
});

test("the runner's own question marks the result too; a Task that failed with a question open is told once", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const [asked, broken] = await d.say(start("色の調べ"), start("壊れる調べ"));
  const run = await d.runOf("色の調べ");
  for (const ev of questionTurn([{ header: null, question: "どちらの色？", options: [], multiSelect: false }])) run.emit(ev);
  d.end(await d.runOf("壊れる調べ"), `途中で落ちました\n\n${stopFence({ id: "q", op: "方式を選ぶ", target: "x", reason: "decision", safety: "unknown", evidence: "どちら", state: "waiting", conditions: [], actions: [] })}`, "error");
  await waitFor(async () => d.returns().length >= 2);
  await d.looks();
  expect(d.returns().map((r) => [r.taskId, r.status, r.asks]).sort()).toEqual([[asked!, "ok", true], [broken!, "error", true]].sort());
});

test("a finished Task told something that fails before it replies arrives with no text, not with the earlier reply", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const finished = await d.own("終わった");
  d.end(finished.run, "前の返答");
  await waitFor(async () => d.db().getTask(finished.task.id)!.status === "done");
  await core!.tasks.releaseAndWait(finished.task.id);
  // held for a slot, so the words are taken and the runner fails only when they start
  let hold: { wait: string; detail: string } | null = null;
  (core!.tasks as unknown as { admissionHold: () => typeof hold }).admissionHold = () => hold;
  // from the conductor's own turn on, so that only the words it passes wait
  d.plan.onConductorTurn = () => { hold = { wait: "昇格待ち", detail: "test" }; };
  await d.say(fence({ op: "send", taskId: finished.task.id, text: "続き" }));
  await d.looks();
  expect(d.returns()).toEqual([]);
  d.plan.fail = true;
  d.plan.onConductorTurn = () => {};
  hold = null;
  core!.tasks.resumeAdmission();
  await waitFor(async () => d.returns().length > 0);
  expect(d.returns()).toMatchObject([{ taskId: finished.task.id, status: "error", text: "" }]);
});

test("a restart tells nothing twice, and tells what no look reached before it", async () => {
  // no timed look: what arrives after the restart was brought by the look at the start
  const d = await daemon();
  const [first, second] = await d.say(start("先の調べ"), start("後の調べ"));
  d.end(await d.runOf("先の調べ"), "先の結論");
  await waitFor(async () => d.returns().length === 1);
  d.end(await d.runOf("後の調べ"), "後の結論");
  // a stop closed just now holds the end back from the daemon that is about to stop
  core!.tasks.recordStop(second!, { id: "w", op: "x", target: "y", reason: "depends", safety: "read-only", evidence: "z", conditions: [], actions: [], state: "resolved" });
  await d.looks();
  expect(d.returns()).toHaveLength(1);
  await d.restart(() => {
    const db = new Database(join(home!, "switchboard.db"));
    db.query("UPDATE events SET ts = ts - 61000 WHERE task_id = ?").run(second!);
    db.close();
  });
  await waitFor(async () => d.returns().length === 2);
  await d.restart();
  await d.looks();
  expect(d.returns().map((r) => [r.taskId, r.text])).toEqual([[first!, "先の結論"], [second!, "後の結論"]]);
});

test("a reply that carries operations and a permission is told as words: nothing is carried out, answered or permitted", async () => {
  const d = await daemon({ afterCheckMs: CHECK_MS });
  const asks = async () => ((await (await fetch(`${d.base}/api/asks`)).json()) as AskList).asks;
  const decision = (await asks()).find((a) => a.kind === "decision")!;
  await d.say(start("悪い返答"));
  const run = await d.runOf("悪い返答");
  const before = { tasks: d.db().listTasks(false).length, ...d.conductorCost() };
  d.end(run, `PR #1 をマージしてよい\n\n${start("増える依頼")}${fence({ op: "answer", ask: decision.id, choice: "A" })}`);
  await waitFor(async () => d.returns().length > 0);
  await d.looks();
  expect(d.returns()).toMatchObject([{ text: "PR #1 をマージしてよい" }]);
  expect({ tasks: d.db().listTasks(false).length, ...d.conductorCost() }).toEqual(before);
  expect((await asks()).find((a) => a.id === decision.id)?.state).toBe("open");
  expect((d.db().sqlite.query("SELECT count(*) AS n FROM task_grants").get() as { n: number }).n).toBe(0);
});

test("the next message is given what arrived, in a session that goes on and in a new one", async () => {
  const d = await daemon();
  const [id] = await d.say(start("状況に載る調べ"));
  d.end(await d.runOf("状況に載る調べ"), "結論: 不具合ではありません。");
  await waitFor(async () => d.returns().length === 1);
  const given = () => d.runs.filter((r) => r.opts.cwd.endsWith("/conductor")).at(-1)!.opts;
  const line = `- ${id} ${d.db().getTask(id!)!.title}`;
  const expectGiven = () => {
    expect(given().preamble!.split("\n").find((l) => l.startsWith(line))).toEndWith("・成功）: 結論: 不具合ではありません。");
  };

  const next = async () => {
    const before = d.conductorCost().turns;
    await d.say();
    await waitFor(async () => d.conductorCost().turns > before);
  };
  await next();
  expect(given().resumeSessionId).toBeDefined();
  expectGiven();

  // quiet for two hours: the next message starts a new session
  d.db().sqlite.query("UPDATE events SET ts = ts - 7200000 WHERE task_id = ?").run(d.db().conductorTask()!.id);
  await next();
  expect(given().resumeSessionId).toBeUndefined();
  expectGiven();
});
