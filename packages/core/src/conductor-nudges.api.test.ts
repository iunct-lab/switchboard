// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentEvent, AskList, NudgeList, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { stalledStop } from "./stalled-resume.ts";
import type { CoreServer, StartServerOptions } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const CHECK_MS = 40;
const decision = `\`\`\`switchboard-stop\n${JSON.stringify({ id: "pick", op: "choose", target: "db", reason: "decision", safety: "read-only", evidence: "どちらの表にするか", state: "waiting", conditions: [], actions: [] })}\n\`\`\`\n`;

interface Run {
  prompt: string;
  emit: (ev: AgentEvent) => void;
}

/** The daemon with a runner the test drives: a Task stays at work until the test ends its turn (`end`). */
async function daemon(extra: Partial<StartServerOptions> = { afterCheckMs: CHECK_MS }) {
  const runs: Run[] = [];
  let sessions = 0;
  const adapter: RunnerAdapter = {
    ...fakeAdapter([], { modes: ["auto", "plan"], defaultMode: "auto" }),
    start(opts, emit) {
      const run: Run = { prompt: opts.prompt, emit };
      runs.push(run);
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `sess-${++sessions}`, cwd: opts.cwd });
        emit({ t: "message.delta", role: "user", text: opts.prompt });
      });
      const session: RunnerSession = {
        send: (text) => emit({ t: "message.delta", role: "user", text }),
        respondPermission: () => {},
        abort: async () => emit({ t: "session.end", status: "aborted" }),
        close: async () => exit(0),
        exited,
      };
      return session;
    },
  };
  let base = await boot(fakeGh().gh, adapter, {}, undefined, undefined, extra);
  const db = () => core!.db;
  const list = async () => (await j(await fetch(`${base}/api/conductor/nudges`))) as NudgeList;
  /** A Task whose turn says `text` and ends. */
  const ended = async (mark: string, text: string, status: "ok" | "error" = "ok") => {
    const t = core!.tasks.create({ cwd: home!, title: mark, prompt: mark, runner: "claude" });
    await waitFor(async () => runs.some((r) => r.prompt.includes(mark)));
    const run = runs.find((r) => r.prompt.includes(mark))!;
    run.emit({ t: "message.delta", role: "assistant", text });
    run.emit({ t: "session.end", status, summary: text });
    return t.id;
  };
  const restart = async (between: () => void) => {
    await core!.stop();
    between();
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null, backlogAutoImport: true, ...extra });
    base = `http://127.0.0.1:${core.server.port}`;
  };
  /** Several looks. */
  const looks = () => Bun.sleep(CHECK_MS * 8);
  const post = (path: "read" | "done", ids: string[], screen = true) =>
    fetch(`${base}/api/conductor/nudges/${path}`, { method: "POST", headers: { "content-type": "application/json", ...(screen ? { origin: base, "sec-fetch-site": "same-origin" } : {}) }, body: JSON.stringify({ ids }) });
  const noJudge = () => db().setSetting("settings", { judge: { enabled: false }, evals: { judge: { enabled: false } }, titles: { auto: false }, maxRunners: 8 });
  noJudge();
  // the fake GitHub is imported after the daemon's first look: the look starts over, with that backlog there
  await Bun.sleep(CHECK_MS * 4);
  db().sqlite.query("DELETE FROM settings WHERE key = 'conductor.nudgeLook'").run();
  db().sqlite.query("DELETE FROM nudges").run();
  await waitFor(async () => db().getSetting("conductor.nudgeLook", null) !== null);
  return { base: () => base, db, list, ended, restart, looks, post };
}

const stallQueue = (since: number) => ({ enabled: true, concurrency: 1, items: [], ended: [], lastNote: null, lastNoteAt: null, stall: { since, holders: [] } });
const kinds = (l: NudgeList) => l.nudges.map((n) => n.kind).sort();
/** The rows a nudge's marks must leave as they are. */
const untouched = (d: Awaited<ReturnType<typeof daemon>>) => ["tasks", "task_grants", "ledger", "ask_answers"].map((t) => d.db().sqlite.query(`SELECT * FROM ${t}`).all());
/** The questions without what is worked out from the time of the read. */
const asksNow = async (base: string) => ((await j(await fetch(`${base}/api/asks`))) as AskList).asks.map(({ policy: _, ...a }) => a);

test("each of the five changes is told once and stays one over later looks; answering, going on and the queue starting again close them", async () => {
  const d = await daemon();
  await d.looks();
  const done = await d.ended("調べ done", "終わりました。\n\n結果は次のとおりです。");
  const failed = await d.ended("調べ failed", "落ちました", "error");
  const turn = await d.ended("調べ turn", `決めてください。\n${decision}`);
  const stalled = await d.ended("調べ stalled", "待ちます");
  expect(core!.tasks.recordStop(stalled, stalledStop(Date.now())).ok).toBe(true);
  d.db().setSetting("backlogQueue", stallQueue(Date.now() - 2 * 3_600_000));
  await waitFor(async () => (await d.list()).nudges.length >= 5);
  await d.looks();

  const first = await d.list();
  expect(kinds(first)).toEqual(["done", "failed", "queue", "stalled", "turn"]);
  const by = (kind: string) => first.nudges.find((n) => n.kind === kind)!;
  expect(by("done")).toMatchObject({ taskId: done, detail: "終わりました。 結果は次のとおりです。", raises: 1, readAt: null });
  expect(by("failed")).toMatchObject({ taskId: failed, detail: "落ちました" });
  expect(by("turn")).toMatchObject({ taskId: turn, askId: expect.stringContaining("stop:") });
  expect(by("stalled")).toMatchObject({ taskId: stalled });
  expect(by("queue")).toMatchObject({ taskId: null, askId: expect.stringContaining("notice:queue-stall@") });
  expect(first.unread).toBe(5);

  const before = untouched(d);
  const asks = await asksNow(d.base());
  expect((await d.post("read", [by("done").id], false)).status).toBe(403);
  expect((await d.post("done", [by("done").id], false)).status).toBe(403);
  expect(((await j(await d.post("read", [by("turn").id]))) as NudgeList).unread).toBe(4);
  expect(((await j(await d.post("done", [by("failed").id]))) as NudgeList).unread).toBe(3);
  await d.looks();
  expect(kinds(await d.list())).toEqual(["done", "queue", "stalled", "turn"]);
  expect(untouched(d)).toEqual(before);
  expect(await asksNow(d.base())).toEqual(asks);

  await core!.tasks.send(turn, "表は新しく作ってください");
  await core!.tasks.send(done, "もう一度");
  d.db().setSetting("backlogQueue", { ...stallQueue(0), enabled: false });
  await waitFor(async () => (await d.list()).nudges.length === 1);
  expect(kinds(await d.list())).toEqual(["stalled"]);
}, 30_000);

test("the first look tells none of the 90 questions already there, and the one that comes after it is told", async () => {
  const d = await daemon();
  await d.looks();
  for (let i = 0; i < 90; i++) await d.ended(`前から ${i}.`, `決めてください。\n${decision}`);
  // as if the app looks for the first time now
  await d.restart(() => {
    const db = new Db(join(home!, "switchboard.db"));
    db.sqlite.query("DELETE FROM settings WHERE key = 'conductor.nudgeLook'").run();
    db.sqlite.query("DELETE FROM nudges").run();
    db.close();
  });
  // one look at 90 questions takes seconds, so the waits are long
  await waitFor(async () => d.db().getSetting("conductor.nudgeLook", null) !== null, 30_000);
  await d.looks();
  expect((await asksNow(d.base())).length).toBeGreaterThanOrEqual(90);
  expect((await d.list()).nudges).toEqual([]);
  const after = await d.ended("後から", `決めてください。\n${decision}`);
  await waitFor(async () => (await d.list()).nudges.length >= 1, 30_000);
  await d.looks();
  expect((await d.list()).nudges).toMatchObject([{ kind: "turn", taskId: after }]);
}, 90_000);
