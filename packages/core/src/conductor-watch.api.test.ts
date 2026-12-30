// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, ConductorWatch, RunnerAdapter, RunnerSession, Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { stalledStop } from "./stalled-resume.ts";
import type { CoreServer } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const CHECK_MS = 40;

interface Run {
  cwd: string;
  prompt: string;
  emit: (ev: AgentEvent) => void;
}

/** A runner the test drives: the conductor's turn writes `plan.text` and ends; any other Task stays at work until ended. */
function driven() {
  const runs: Run[] = [];
  const plan = { text: "はい" };
  let sessions = 0;
  const adapter: RunnerAdapter = {
    ...fakeAdapter([], { modes: ["auto", "plan"], defaultMode: "auto" }),
    start(opts, emit) {
      const run: Run = { cwd: opts.cwd, prompt: opts.prompt, emit };
      runs.push(run);
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `sess-${++sessions}`, cwd: opts.cwd });
        emit({ t: "message.delta", role: "user", text: opts.prompt });
        if (!opts.cwd.endsWith("/conductor")) return;
        emit({ t: "message.delta", role: "assistant", text: plan.text });
        emit({ t: "session.end", status: "ok" });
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
  return { adapter, runs, plan };
}

test("each section holds what the records say, next is what the queue then starts, and reading starts nothing", async () => {
  const { adapter, runs, plan } = driven();
  const base = await boot(fakeGh().gh, adapter, {}, undefined, undefined, { afterCheckMs: CHECK_MS });
  const db = () => core!.db;
  db().setSetting("settings", { judge: { enabled: false }, evals: { judge: { enabled: false } }, titles: { auto: false }, maxRunners: 8 });
  const watch = async () => (await j(await fetch(`${base}/api/conductor/watch`))) as ConductorWatch;
  const screen = { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" };
  const runOf = async (mark: string) => {
    const found = () => runs.find((r) => !r.cwd.endsWith("/conductor") && r.prompt.includes(mark));
    await waitFor(async () => !!found());
    return found()!;
  };
  const ended = async (mark: string, status: "ok" | "error" = "ok") => {
    const t = core!.tasks.create({ cwd: home!, title: mark, prompt: mark, runner: "claude" });
    const run = await runOf(mark);
    run.emit({ t: "message.delta", role: "assistant", text: "終わりました" });
    run.emit({ t: "session.end", status, summary: "終わりました" });
    return t.id;
  };

  // the queue: one item in progress with a stage Task on it, one ready, one waiting for its breakdown
  const ws = metaId();
  const items = [307, 304, 303].map((number) => ({ workspaceId: ws, number }));
  expect((await fetch(`${base}/api/backlog/queue`, { method: "PUT", body: JSON.stringify({ items, concurrency: 2 }) })).status).toBe(200);
  const stage = (await j(await fetch(`${base}/api/backlog/307/start`, { method: "POST", body: JSON.stringify({ workspaceId: ws, action: "complete" }) }))) as { id: string };

  const stalled = await ended("調べ stalled");
  expect(core!.tasks.recordStop(stalled, stalledStop(Date.now())).ok).toBe(true);

  const schedule = (await j(await fetch(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ title: "毎朝の調べ", cron: "0 0 1 1 *", workspaceId: ws, runner: "claude", prompt: "調べて", enabled: true }) }))) as { id: string };
  const fails: string[] = [];
  for (const n of [1, 2, 3]) fails.push(await ended(`定期 ${n}.`, "error"));
  for (const [i, id] of fails.entries()) db().sqlite.query("UPDATE tasks SET schedule_id = ?, created_at = ? WHERE id = ?").run(schedule.id, i + 1, id);
  db().updateSchedule(schedule.id, { lastTaskId: fails[2]! });

  plan.text = `\`\`\`switchboard-conduct\n${JSON.stringify({ op: "start", workspaceId: ws, text: "調べ asked" })}\n\`\`\`\n`;
  expect((await fetch(`${base}/api/conductor/send`, { method: "POST", headers: screen, body: JSON.stringify({ text: "頼む" }) })).status).toBe(200);
  const asked = await runOf("調べ asked");

  // an operation the app refused asked for nothing, whatever Task it names
  core!.tasks.record(db().conductorTask()!.id, { t: "conduct.result", op: "send", ok: false, text: "渡していません", taskId: stalled });
  await waitFor(async () => {
    const w = await watch();
    return w.stalled.count === 1 && w.queue.workspaces[0]?.running.count === 1 && w.asked.count === 1;
  }, 20_000);
  const spent = () => [db().sqlite.query("SELECT count(*) AS n FROM ledger").get(), runs.length, db().sqlite.query("SELECT count(*) AS n FROM tasks").get()];
  const before = spent();
  const got = await watch();
  expect(spent()).toEqual(before);
  expect(got.at).toBeGreaterThan(0);
  const queue = got.queue.workspaces[0]!;
  expect(queue.running.tasks).toMatchObject([{ number: 307, action: "complete", taskId: stage.id }]);
  expect(queue.next).toMatchObject({ number: 304, action: "complete" });
  expect(got.working.tasks.map((r) => r.taskId)).toContain(stage.id);
  expect(got.working.tasks.map((r) => r.taskId)).not.toContain(db().conductorTask()!.id);
  expect(got.stalled.tasks).toMatchObject([{ taskId: stalled, title: "調べ stalled" }]);
  expect(got.schedules.failed).toMatchObject([{ scheduleId: schedule.id, taskId: fails[2], streak: 3 }]);
  expect(got.asked.tasks).toMatchObject([{ title: expect.stringContaining("調べ asked"), ended: false }]);

  // over, it stays listed for a day
  asked.emit({ t: "message.delta", role: "assistant", text: "分かりました" });
  asked.emit({ t: "session.end", status: "ok", summary: "分かりました" });
  await waitFor(async () => (await watch()).asked.tasks[0]?.ended === true, 20_000);
  const askedId = got.asked.tasks[0]!.taskId;
  db().sqlite.query("UPDATE events SET ts = ts - ? WHERE task_id = ?").run(25 * 3600_000, askedId);
  expect((await watch()).asked).toEqual({ count: 0, tasks: [] });

  // the same database: the queue starts the one that was next
  const next = (await watch()).queue.workspaces[0]!.next!;
  expect((await fetch(`${base}/api/backlog/queue`, { method: "PUT", body: JSON.stringify({ enabled: true }) })).status).toBe(200);
  await waitFor(async () => !!db().activeStageTask(ws, next.number), 20_000);
  expect(db().listActiveStageTasks().filter((t) => t.id !== stage.id).map((t) => [t.stage!.issue, t.stage!.action])).toEqual([[next.number, next.action]]);
}, 90_000);

test("before the first look nothing is waited for: no time, no queue rows, the Tasks at work as of now; 5,000 Tasks are answered within a second", async () => {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-watch-"));
  const { adapter } = driven();
  const daemon = await startServer(loadConfig({ SWITCHBOARD_HOME: dir, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH });
  const watch = async () => (await j(await fetch(`http://127.0.0.1:${daemon.server.port}/api/conductor/watch`))) as ConductorWatch;
  try {
    const t: Task = daemon.tasks.create({ cwd: dir, title: "at work", prompt: "at work", runner: "claude" });
    const got = await watch();
    expect(got).toMatchObject({ at: null, queue: { enabled: false, workspaces: [] }, stalled: { count: 0, tasks: [] }, working: { count: 1, tasks: [{ taskId: t.id }] } });

    // copied in one statement: inserted one by one they take minutes
    const columns = (daemon.db.sqlite.query("SELECT name FROM pragma_table_info('tasks') WHERE name NOT IN ('id', 'status')").all() as Array<{ name: string }>).map((c) => c.name).join(", ");
    daemon.db.sqlite.query(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) INSERT INTO tasks (id, status, ${columns}) SELECT 't_many_' || i, 'done', ${columns} FROM tasks, n WHERE id = ?`).run(t.id);
    const from = performance.now();
    expect((await watch()).working.count).toBe(1);
    expect(performance.now() - from).toBeLessThan(1_000);
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
