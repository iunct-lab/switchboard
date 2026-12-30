// test-reads: packages/core/fixtures/
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { AgentEvent, AskList, NotifyRule, NudgeList, RunnerAdapter, RunnerSession, Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import type { CoreServer, StartServerOptions } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const CHECK_MS = 40;
const HOUR = 3600_000;
const PATROL = "【指揮の見回り】";
const decision = `\`\`\`switchboard-stop\n${JSON.stringify({ id: "pick", op: "choose", target: "db", reason: "decision", safety: "read-only", evidence: "どちらの表にするか", state: "waiting", conditions: [], actions: [] })}\n\`\`\`\n`;
const fence = (op: object) => `\`\`\`switchboard-conduct\n${JSON.stringify(op)}\n\`\`\`\n`;

/** The changes a patrol was given. */
const movedOf = (prompt: string) => prompt.slice(prompt.indexOf("前の見回りの後に動いたこと:"), prompt.indexOf("\nworkspace: "));

interface Run {
  cwd: string;
  prompt: string;
  preamble: string;
  emit: (ev: AgentEvent) => void;
}

/**
 * The daemon with a runner the test drives and a clock it moves. A conductor's turn writes `plan.text` and ends, a
 * patrol's answers `plan.answer`, any other Task stays at work until `ended`.
 */
async function daemon() {
  const runs: Run[] = [];
  const plan = { text: "はい", answer: JSON.stringify({ say: null }) };
  let sessions = 0;
  let offset = 0;
  const clock = () => Date.now() + offset;
  const adapter: RunnerAdapter = {
    ...fakeAdapter([], { modes: ["auto", "plan"], defaultMode: "auto" }),
    start(opts, emit) {
      const run: Run = { cwd: opts.cwd, prompt: opts.prompt, preamble: opts.preamble ?? "", emit };
      runs.push(run);
      let exit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (exit = r));
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: opts.resumeSessionId ?? `sess-${++sessions}`, cwd: opts.cwd });
        if (opts.prompt.startsWith(PATROL)) {
          emit({ t: "message.delta", role: "assistant", text: plan.answer });
          emit({ t: "session.end", status: "ok" });
          return;
        }
        emit({ t: "message.delta", role: "user", text: opts.prompt });
        if (!opts.cwd.endsWith("/conductor")) return;
        emit({ t: "message.delta", role: "assistant", text: plan.text });
        emit({ t: "session.end", status: "ok" });
      });
      const session: RunnerSession = {
        send: (text) => {
          emit({ t: "message.delta", role: "user", text });
          if (!opts.cwd.endsWith("/conductor")) return;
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
  const extra: Partial<StartServerOptions> = { afterCheckMs: CHECK_MS, patrolNow: clock };
  let base = await boot(fakeGh().gh, adapter, {}, undefined, undefined, extra);
  const db = () => core!.db;
  db().setSetting("settings", { judge: { enabled: false }, evals: { judge: { enabled: false } }, titles: { auto: false }, maxRunners: 8 });
  /** Several looks. */
  const looks = () => Bun.sleep(CHECK_MS * 8);
  const screen = (path: string, body?: unknown, method = "POST") => fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const get = <T>(path: string) => fetch(`${base}${path}`).then(j) as Promise<T>;
  const rules = async () => (await get<{ rules: NotifyRule[] }>("/api/conductor/rules")).rules;
  const list = () => get<NudgeList>("/api/conductor/nudges");
  const told = async () => (await list()).nudges.map((n) => n.taskId);
  const asks = async () => (await get<AskList>("/api/asks")).asks;
  const events = () => {
    const c = db().conductorTask();
    return c ? db().listEvents(c.id).map((e) => e.ev) : [];
  };
  const results = () => events().flatMap((ev) => (ev.t === "conduct.result" ? [ev] : []));
  const patrolRuns = () => runs.filter((r) => r.prompt.startsWith(PATROL));
  /** The person writes to the conductor from the screen; its reply is the fence of `op`. */
  const say = async (words: string, op: object) => {
    const before = results().length;
    plan.text = fence(op);
    expect((await screen("/api/conductor/send", { text: words })).status).toBe(200);
    await waitFor(async () => results().length > before);
    return results().at(-1)!;
  };
  /** The look starts over with the backlog there, and the patrols count from 08:00 of tomorrow in Japan, the morning's made. */
  const startAt8 = async () => {
    await Bun.sleep(CHECK_MS * 4);
    db().sqlite.query("DELETE FROM settings WHERE key = 'conductor.nudgeLook'").run();
    db().sqlite.query("DELETE FROM nudges").run();
    await waitFor(async () => db().getSetting("conductor.nudgeLook", null) !== null);
    const day = 24 * HOUR;
    const japan = 9 * HOUR;
    db().sqlite.query("DELETE FROM patrols").run();
    offset = (Math.floor((Date.now() + japan) / day) + 1) * day - japan + 8 * HOUR - Date.now();
    db().addPatrol({ at: clock(), morning: true, retry: false, session: null, runner: null, changes: 0, wrote: false, error: null });
    await looks();
  };
  const advance = async (ms: number) => {
    offset += ms;
    await looks();
  };
  /** A Task whose turn says `text` and ends (`schedule`: a run of it, its `run`th); recorded as a nudge when this returns. */
  const ended = async (mark: string, o: { status?: "ok" | "error"; text?: string; workspaceId?: string; schedule?: { id: string; run: number } } = {}) => {
    const t = core!.tasks.create({ cwd: home!, title: mark, prompt: mark, runner: "claude", ...(o.workspaceId ? { workspaceId: o.workspaceId } : {}) });
    await waitFor(async () => runs.some((r) => r.prompt.includes(mark) && !r.cwd.endsWith("/conductor")));
    if (o.schedule) {
      db().sqlite.query("UPDATE tasks SET schedule_id = ?, created_at = ? WHERE id = ?").run(o.schedule.id, o.schedule.run, t.id);
      db().updateSchedule(o.schedule.id, { lastTaskId: t.id });
    }
    const run = runs.find((r) => r.prompt.includes(mark) && !r.cwd.endsWith("/conductor"))!;
    const text = o.text ?? "終わりました";
    run.emit({ t: "message.delta", role: "assistant", text });
    run.emit({ t: "session.end", status: o.status ?? "ok", summary: text });
    await waitFor(async () => db().openNudges().some((n) => n.taskId === t.id));
    return t.id;
  };
  const schedule = async () => (await j(await fetch(`${base}/api/schedules`, { method: "POST", body: JSON.stringify({ title: "毎朝の調べ", cron: "0 0 1 1 *", workspaceId: metaId(), runner: "claude", prompt: "調べて", enabled: true }) }))) as { id: string };
  /** The `unread` of every `nudges.updated` from now. */
  const heard = async () => {
    const unread: number[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { type: string; unread: number };
      if (msg.type === "nudges.updated") unread.push(msg.unread);
    };
    await new Promise((r) => (ws.onopen = r));
    return { unread, close: () => ws.close() };
  };
  const restart = async () => {
    await core!.stop();
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null, backlogAutoImport: true, ...extra });
    base = `http://127.0.0.1:${core.server.port}`;
  };
  return { base: () => base, runs, plan, db, looks, screen, get, rules, list, told, asks, events, results, patrolRuns, say, startAt8, advance, ended, schedule, heard, restart };
}

test("a schedule's failures are told from the third in a row, the patrol is given the rule, and removing it brings the lines back", async () => {
  const d = await daemon();
  await d.startAt8();
  const made = await d.say("定期実行の失敗は 3 回続いたら", { op: "notify", text: "定期実行の失敗は 3 回続いたら知らせる", when: { kinds: ["failed"], schedule: true, streak: 3 } });
  expect(made).toMatchObject({ op: "notify", ok: true });
  expect(made.text).toContain("知らせ方を足しました: 定期実行の失敗は 3 回続いたら知らせる");
  expect(made.text).not.toContain("見回りの文にだけ");
  const rules = await d.rules();
  expect(rules).toMatchObject([{ text: "定期実行の失敗は 3 回続いたら知らせる", when: { kinds: ["failed"], schedule: true, streak: 3 } }]);

  const { id } = await d.schedule();
  const run = (n: number) => d.ended(`定期 ${n}.`, { status: "error", schedule: { id, run: n } });
  const one = await run(1);
  const two = await run(2);
  const other = await d.ended("調べ ほか");
  await d.looks();
  expect(await d.told()).toEqual([other]);
  expect((await d.list()).unread).toBe(1);
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(1);
  const prompt = d.patrolRuns()[0]!.prompt;
  expect(prompt).toContain("定期実行の失敗は 3 回続いたら知らせる");
  const moved = movedOf(prompt);
  expect(moved).toContain("調べ ほか");
  expect(moved).not.toContain("定期 1.");

  const three = await run(3);
  await d.looks();
  expect(await d.told()).toEqual([three, other]);
  expect((await d.list()).unread).toBe(2);

  // only the screen removes a rule
  expect((await fetch(`${d.base()}/api/conductor/rules/${rules[0]!.id}`, { method: "DELETE" })).status).toBe(403);
  const updates = await d.heard();
  // the count is said once on connecting
  await waitFor(async () => updates.unread.length === 1);
  expect((await d.screen("/api/conductor/rules/none", undefined, "DELETE")).status).toBe(404);
  expect(updates.unread).toEqual([2]);
  expect((await d.screen(`/api/conductor/rules/${rules[0]!.id}`, undefined, "DELETE")).status).toBe(200);
  expect(await d.rules()).toEqual([]);
  expect((await d.told()).sort()).toEqual([one, two, three, other].sort());
  expect((await d.list()).unread).toBe(4);
  await waitFor(async () => updates.unread.at(-1) === 4);
  updates.close();
  await d.ended("調べ 後");
  await d.advance(3 * HOUR);
  expect(d.patrolRuns().at(-1)!.prompt).not.toContain("定期実行の失敗は 3 回続いたら知らせる");
}, 40_000);

test("a workspace kept for the morning is on no line and in no patrol before it, and the morning is given it", async () => {
  const d = await daemon();
  await d.startAt8();
  const meta = metaId();
  const quiet = await d.ended("調べ 静か", { workspaceId: meta, status: "error" });
  expect(await d.told()).toEqual([quiet]);
  const updates = await d.heard();
  expect(await d.say("この workspace は朝のまとめだけ", { op: "notify", text: "このリポジトリは朝のまとめだけ", when: { workspaceId: meta, only: "morning" } })).toMatchObject({ ok: true, workspaceId: meta });
  expect(await d.told()).toEqual([]);
  expect((await d.list()).unread).toBe(0);
  await waitFor(async () => updates.unread.at(-1) === 0);
  updates.close();

  const other = await d.ended("調べ 外");
  await d.looks();
  expect(await d.told()).toEqual([other]);
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(1);
  // among the questions it stays: no rule hides one
  expect(movedOf(d.patrolRuns()[0]!.prompt)).toContain("調べ 外");
  expect(movedOf(d.patrolRuns()[0]!.prompt)).not.toContain("調べ 静か");
  d.plan.answer = JSON.stringify({ say: "おはようございます" });
  await d.advance(20 * HOUR);
  expect(d.patrolRuns()).toHaveLength(2);
  expect(d.patrolRuns()[1]!.prompt).toContain("朝のまとめ");
  expect(movedOf(d.patrolRuns()[1]!.prompt)).toContain("調べ 静か");
  // once: the morning after is given what was recorded since this one
  await d.advance(24 * HOUR);
  expect(d.patrolRuns()).toHaveLength(3);
  expect(movedOf(d.patrolRuns()[2]!.prompt)).not.toContain("調べ 静か");
}, 40_000);

test("no rule changes the questions, and a rule comes from the person's turn alone and stays over a restart", async () => {
  const d = await daemon();
  await d.startAt8();
  const asked = await d.ended("調べ 判断", { text: `${decision}## 判断待ち\n**問い**: どれか` });
  await waitFor(async () => (await d.asks()).some((a) => a.task?.id === asked));
  const before = (await d.asks()).map((a) => [a.id, a.state]);
  expect(before.length).toBeGreaterThan(1);
  await d.say("全部朝だけ", { op: "notify", text: "全部朝のまとめだけ", when: { kinds: ["done", "turn", "failed", "stalled", "queue"], only: "morning" } });
  await d.looks();
  expect((await d.list()).nudges).toEqual([]);
  expect((await d.asks()).map((a) => [a.id, a.state])).toEqual(before);
  const ask = (await d.asks()).find((a) => a.task?.id === asked)!;
  expect((await d.screen("/api/asks/answer", { id: ask.id, answer: { kind: "text", text: "こちらの表で" } })).status).toBe(200);
  await waitFor(async () => (await d.asks()).find((a) => a.id === ask.id)?.state !== "open");
  expect(d.db().listEvents(asked).some((e) => e.ev.t === "message.delta" && e.ev.role === "user" && e.ev.text.includes("こちらの表で"))).toBe(true);

  // a patrol's words and proposals, a press on a recorded one, and a Task's reply add none
  const notify = { op: "notify" as const, text: "失敗は知らせない", when: { only: "morning" as const } };
  d.plan.answer = JSON.stringify({ say: `${fence(notify)}見ました`, proposals: [notify] });
  await d.ended("調べ 返答", { text: fence(notify) });
  await d.advance(23 * HOUR);
  expect(d.patrolRuns().length).toBeGreaterThan(0);
  const written = d.events().flatMap((ev) => (ev.t === "conduct.patrol" ? [ev] : []));
  expect(written.map((w) => w.proposals)).toEqual([[]]);
  const conductor = d.db().conductorTask()!;
  core!.tasks.record(conductor.id, { t: "conduct.patrol", morning: false, text: "案", proposals: [notify] });
  const seq = d.db().nextSeq(conductor.id) - 1;
  const pressed = await j(await d.screen("/api/conductor/proposals", { seq, index: 0 }));
  expect(pressed).toMatchObject({ ok: false, op: "notify" });
  expect((await d.rules()).map((r) => r.text)).toEqual(["全部朝のまとめだけ"]);

  await d.restart();
  await d.looks();
  expect((await d.rules()).map((r) => r.text)).toEqual(["全部朝のまとめだけ"]);
  expect((await d.list()).nudges).toEqual([]);
  // the conductor's next turn is told what is kept
  expect((await d.say("知らせ方は", { op: "notify", text: "全部朝のまとめだけ", when: { kinds: ["done", "turn", "failed", "stalled", "queue"], only: "morning" } })).text).toContain("もうあります");
  expect(d.runs.filter((r) => r.cwd.endsWith("/conductor") && !r.prompt.startsWith(PATROL)).at(-1)!.preamble).toContain("- 全部朝のまとめだけ（促しにも効く）");
}, 40_000);
