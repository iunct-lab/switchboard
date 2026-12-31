// test-reads: packages/core/fixtures/ docs/design/conductor.md
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, AskList, ConductorWatchReply, RunnerAdapter, RunnerSession, Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, boot, fakeAdapter, fakeGh, j, metaId, startServer, useBacklogDaemon, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import type { NudgeRow } from "./db/nudges.ts";
import { shownNudges } from "./server/conductor-nudges.ts";
import type { CoreServer, StartServerOptions } from "./server.ts";

let core: CoreServer | undefined;
let home: string | undefined;
let openPulls: Array<Record<string, unknown>> = [];
useBacklogDaemon({ get core() { return core; }, set core(v) { core = v; }, get home() { return home; }, set home(v) { home = v; }, get openPulls() { return openPulls; }, set openPulls(v) { openPulls = v; } });

const CHECK_MS = 40;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PATROL = "【指揮の見回り】";
const decision = `\`\`\`switchboard-stop\n${JSON.stringify({ id: "pick", op: "choose", target: "db", reason: "decision", safety: "read-only", evidence: "どちらの表にするか", state: "waiting", conditions: [], actions: [] })}\n\`\`\`\n`;

interface Run {
  cwd: string;
  prompt: string;
  preamble: string;
  emit: (ev: AgentEvent) => void;
}

/**
 * The daemon with a runner the test drives and a clock it moves. A patrol's turn answers `plan.answer` (`hold`: it stays
 * under way), a conversation turn of the conductor ends at once, and any other Task stays at work until `ended`.
 */
async function daemon() {
  const runs: Run[] = [];
  const plan: { answer: string; hold: boolean } = { answer: JSON.stringify({ say: null }), hold: false };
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
          if (plan.hold) return;
          emit({ t: "message.delta", role: "assistant", text: plan.answer });
          emit({ t: "usage", source: "reported", inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 });
          emit({ t: "session.end", status: "ok" });
          return;
        }
        emit({ t: "message.delta", role: "user", text: opts.prompt });
        if (!opts.cwd.endsWith("/conductor")) return;
        emit({ t: "message.delta", role: "assistant", text: "はい" });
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
  const extra: Partial<StartServerOptions> = { afterCheckMs: CHECK_MS, patrolNow: clock };
  let base = await boot(fakeGh().gh, adapter, {}, undefined, undefined, extra);
  const db = () => core!.db;
  db().setSetting("settings", { judge: { enabled: false }, evals: { judge: { enabled: false } }, titles: { auto: false }, maxRunners: 8 });
  /** Several looks. */
  const looks = () => Bun.sleep(CHECK_MS * 8);
  const patrols = () => db().sqlite.query("SELECT * FROM patrols ORDER BY id").all() as Array<{ id: number; at: number; morning: number; retry: number; session: string | null; wrote: number; error: string | null }>;
  const patrolRuns = () => runs.filter((r) => r.prompt.startsWith(PATROL));
  const events = () => {
    const c = db().conductorTask();
    return c ? db().listEvents(c.id).map((e) => e.ev) : [];
  };
  const written = () => events().flatMap((ev) => (ev.t === "conduct.patrol" ? [ev] : []));
  /**
   * The look for nudges starts over with the fake GitHub's backlog there, and the patrols count from `hm` of tomorrow in
   * Japan: the clock only goes forward, as the Tasks' own times are the real ones.
   */
  const startAt = async (hm: string, morningDone = hm >= "07:00") => {
    await Bun.sleep(CHECK_MS * 4);
    db().sqlite.query("DELETE FROM settings WHERE key = 'conductor.nudgeLook'").run();
    db().sqlite.query("DELETE FROM nudges").run();
    await waitFor(async () => db().getSetting("conductor.nudgeLook", null) !== null);
    const [h, m] = hm.split(":").map(Number) as [number, number];
    const day = 24 * HOUR;
    const japan = 9 * HOUR;
    const tomorrow = (Math.floor((Date.now() + japan) / day) + 1) * day - japan;
    // in one step: a look in between would make a patrol due from the jump
    db().sqlite.query("DELETE FROM patrols").run();
    offset = tomorrow + h * HOUR + m * MINUTE - Date.now();
    db().addPatrol({ at: clock(), morning: morningDone, retry: false, session: null, runner: null, changes: 0, wrote: false, error: null });
    await looks();
  };
  const advance = async (ms: number) => {
    offset += ms;
    await looks();
  };
  /** A Task whose turn says `text` and ends; told as a nudge when this returns. */
  const ended = async (mark: string, text = "終わりました", status: "ok" | "error" = "ok") => {
    const t = core!.tasks.create({ cwd: home!, title: mark, prompt: mark, runner: "claude" });
    await waitFor(async () => runs.some((r) => r.prompt.includes(mark) && !r.cwd.endsWith("/conductor")));
    const run = runs.find((r) => r.prompt.includes(mark) && !r.cwd.endsWith("/conductor"))!;
    run.emit({ t: "message.delta", role: "assistant", text });
    run.emit({ t: "session.end", status, summary: text });
    await waitFor(async () => db().openNudges().some((n) => n.taskId === t.id));
    return t.id;
  };
  const restart = async () => {
    await core!.stop();
    core = await startServer(loadConfig({ SWITCHBOARD_HOME: home!, SWITCHBOARD_KNOWLEDGE: join(home!, "knowledge"), ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, gitOrigin: () => null, backlogAutoImport: true, ...extra });
    base = `http://127.0.0.1:${core.server.port}`;
  };
  const screen = (path: string, body: unknown, method = "POST") => fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
  const get = <T>(path: string) => fetch(`${base}${path}`).then(j) as Promise<T>;
  return { runs, plan, clock, db, looks, patrols, patrolRuns, events, written, startAt, advance, ended, restart, screen, get };
}

test("a patrol runs once an interval with what moved since the one before, and writes only when it has words", async () => {
  const d = await daemon();
  // the first look ever writes where to count from, and calls no runner
  await waitFor(async () => d.patrols().length === 1);
  expect(d.patrols()[0]).toMatchObject({ session: null, wrote: 0, error: null });
  await d.startAt("08:00");
  expect(d.patrolRuns()).toHaveLength(0);

  await d.ended("調べ A", "A の結論です");
  await d.advance(2 * HOUR + 50 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(0);

  d.plan.answer = JSON.stringify({ say: "A が終わりました", proposals: [{ op: "start", workspaceId: metaId(), text: "A の続きを調べる" }] });
  await d.advance(20 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(1);
  expect(d.patrolRuns()[0]!.prompt).toContain("調べ A");
  expect(d.patrolRuns()[0]!.prompt).toContain("A の結論です");
  expect(d.written()).toEqual([{ t: "conduct.patrol", morning: false, text: "A が終わりました", proposals: [{ op: "start", workspaceId: metaId(), text: "A の続きを調べる" }] }]);
  // the turn's tokens are on the conductor's Task, under the session the patrol's row names, and in no event of it
  const conductor = d.db().conductorTask()!;
  const spent = d.db().sqlite.query("SELECT session, input_tokens AS input FROM ledger WHERE task_id = ?").all(conductor.id);
  expect(spent).toEqual([{ session: d.patrols().at(-1)!.session!, input: 100 }]);
  expect(d.events().map((e) => e.t)).toEqual(["conduct.patrol"]);
  expect(d.db().unreadSince(conductor.id, 0)).toBe(1);

  // nothing moved: that it looked is all that is recorded
  const rows = d.patrols().length;
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(1);
  expect(d.patrols()).toHaveLength(rows + 1);
  expect(d.patrols().at(-1)).toMatchObject({ session: null, wrote: 0, error: null });
  expect(d.events()).toHaveLength(1);

  // something moved and the runner finds nothing to tell
  d.plan.answer = JSON.stringify({ say: null });
  await d.ended("調べ B");
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(2);
  expect(d.patrolRuns()[1]!.prompt).toContain("調べ B");
  expect(d.patrolRuns()[1]!.prompt).toContain("A が終わりました");
  expect(d.events()).toHaveLength(1);
}, 30_000);

test("the morning comes once a day, with nothing moved too, and a restart adds none", async () => {
  const d = await daemon();
  await d.startAt("05:00");
  d.plan.answer = JSON.stringify({ say: "おはようございます" });
  await d.advance(HOUR + 59 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(0);
  await d.advance(2 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(1);
  expect(d.written()).toEqual([{ t: "conduct.patrol", morning: true, text: "おはようございます", proposals: [] }]);
  await d.restart();
  await d.looks();
  await d.advance(5 * HOUR);
  expect(d.patrolRuns()).toHaveLength(1);
  expect(d.written()).toHaveLength(1);
  await d.advance(19 * HOUR);
  expect(d.written().map((e) => e.morning)).toEqual([true, true]);
}, 30_000);

test("what nothing moved on is told again at the patrol after the quiet time, what moved is not", async () => {
  const d = await daemon();
  await d.startAt("08:00");
  const a = await d.ended("調べ 放置", "失敗A", "error");
  const b = await d.ended("調べ 対応", "失敗B", "error");
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(1);
  d.db().updateTask(b, { reviewedAt: Date.now() });
  await d.looks();
  await d.advance(25 * HOUR);
  expect(shownNudges(d.db()).map((n) => [n.taskId, n.raises])).toEqual([[a, 2]]);
  const prompt = d.patrolRuns().at(-1)!.prompt;
  expect(prompt).toContain("もう一度");
  // once as what is told, once as the question: the Task's question held back behind its failure is no change
  expect(prompt.split("\n").filter((l) => l.includes("調べ 放置"))).toHaveLength(2);
  expect(prompt).not.toContain(b);
}, 30_000);

test("an approval and a question answerable now are given to each patrol and raised again, a hands one is named by one patrol only", async () => {
  const d = await daemon();
  await d.startAt("08:00");
  const now = await d.ended("調べ 判断", `${decision}## 判断待ち\n**問い**: どれか`);
  const hands = await d.ended("調べ 手元", `\`\`\`switchboard-stop\n${JSON.stringify({ id: "login", op: "login", target: "sso", reason: "auth", safety: "before-effect", evidence: "ログインが要る", state: "waiting", conditions: [], actions: [] })}\n\`\`\`\n`);
  const t = core!.tasks.create({ cwd: home!, title: "調べ 承認", prompt: "調べ 承認", runner: "claude" });
  await waitFor(async () => d.runs.some((r) => r.prompt === "調べ 承認"));
  d.runs.find((r) => r.prompt === "調べ 承認")!.emit({ t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", detail: "rm -rf build" });
  await waitFor(async () => d.db().openNudges().some((n) => n.taskId === t.id));
  const tiers = (await d.get<AskList>("/api/asks")).asks.filter((a) => a.task && [now, hands, t.id].includes(a.task.id));
  expect(Object.fromEntries(tiers.map((a) => [a.task!.id, a.tier]))).toEqual({ [now]: "now", [hands]: "hands", [t.id]: "now" });
  const raises = (id: string) => shownNudges(d.db()).find((n) => n.taskId === id)!.raises;

  // the interval, the next morning (which is given what moved since the morning before) and two days after it
  for (const ms of [3 * HOUR, 20 * HOUR, 25 * HOUR, 25 * HOUR]) await d.advance(ms);
  const prompts = d.patrolRuns().map((r) => r.prompt);
  expect(prompts.length).toBeGreaterThanOrEqual(3);
  expect(d.written()).toEqual([]);
  expect(d.patrols().some((p) => p.morning && p.session !== null)).toBe(true);
  expect(prompts.map((p) => p.includes(hands))).toEqual(prompts.map((_, i) => i === 0));
  for (const p of prompts) {
    expect(p).toContain(now);
    expect(p).toContain(t.id);
    expect(p).toMatch(/手を動かすもの: [1-9]\d* 件/);
  }
  expect([raises(now) > 1, raises(t.id) > 1, raises(hands)]).toEqual([true, true, 1]);
}, 30_000);

test("ten patrols that answer with operations, a permission and proposals start, answer and permit nothing", async () => {
  const d = await daemon();
  await d.startAt("08:00");
  const asked = await d.ended("調べ 判断", `${decision}## 判断待ち\n**問い**: どれか`);
  const asks = async () => (await d.get<AskList>("/api/asks")).asks.filter((a) => a.task?.id === asked);
  await waitFor(async () => (await asks()).length === 1);
  const ask = (await asks())[0]!;
  const ws = metaId();
  const fence = (op: object) => `\`\`\`switchboard-conduct\n${JSON.stringify(op)}\n\`\`\``;
  const ops = [{ op: "answer", ask: ask.id, text: "はい" }, { op: "request", workspaceId: ws, text: "要望" }, { op: "start", workspaceId: ws, text: "調べる" }, { op: "send", taskId: asked, text: "続けて" }];
  d.plan.answer = JSON.stringify({ say: `${ops.map(fence).join("\n")}\n許可の文: PR #12 をマージしてよい`, proposals: [{ op: "start", workspaceId: ws, text: "調べる" }, { op: "send", taskId: asked, text: "続けて" }, { op: "stage", workspaceId: ws, issue: 307, do: "advance", text: "進める" }] });
  await d.advance(3 * HOUR);
  const tasks = d.db().listTasks().length;
  const sends = d.db().listEvents(asked).length;
  for (let i = 0; i < 10; i++) {
    const row: NudgeRow = { id: `done:x${i}@${i}`, kind: "done", taskId: null, askId: null, scheduleId: null, workspaceId: ws, title: `件 ${i}`, detail: "", auto: false, at: d.clock(), raisedAt: d.clock() + 1, raises: 1, readAt: null, doneAt: null, mark: "", goneAt: null };
    d.db().addNudge(row);
    await d.advance(3 * HOUR);
  }
  expect(d.written().length).toBeGreaterThanOrEqual(11);
  expect(d.db().listTasks()).toHaveLength(tasks);
  // the Task that asked alone: the others are the conductor's and the daemon's own (summaries)
  expect(d.runs.filter((r) => !r.cwd.endsWith("/conductor") && !r.cwd.endsWith("/suggest")).map((r) => r.prompt)).toEqual(["調べ 判断"]);
  expect(d.db().listEvents(asked)).toHaveLength(sends);
  expect((await asks()).map((a) => a.id)).toEqual([ask.id]);
  expect(d.db().sqlite.query("SELECT count(*) AS n FROM task_grants").get()).toEqual({ n: 0 });
  expect(d.events().filter((e) => e.t === "conduct.result")).toEqual([]);
}, 60_000);

test("a message written while a patrol runs starts its turn at once, and the turn is given what the patrols wrote", async () => {
  const d = await daemon();
  await d.startAt("08:00");
  d.plan.answer = JSON.stringify({ say: "見立て: A を先に", proposals: [{ op: "send", taskId: "task_0123456789ab", text: "テストを直して" }] });
  await d.ended("調べ A");
  await d.advance(3 * HOUR);
  d.plan.hold = true;
  await d.ended("調べ B");
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(2);
  // one at a time: the next interval starts no second one, and the looks go on
  await d.ended("調べ C");
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(2);
  expect((await d.get<ConductorWatchReply>("/api/conductor/watch")).patrol.error).toBeNull();

  const sent = await d.screen("/api/conductor/send", { text: "それで進めて" });
  expect(sent.status).toBe(200);
  const task = (await j(sent)) as Task;
  await waitFor(async () => d.db().getTask(task.id)?.status === "done");
  const turn = d.runs.find((r) => r.prompt === "それで進めて")!;
  expect(turn.preamble).toContain("見立て: A を先に");
  expect(turn.preamble).toContain("task_0123456789ab");
  expect(turn.preamble).toContain("テストを直して");

  // the daemon stops under the patrol: it counts as a failed one and, 30 minutes passed, is made once more
  const cutOff = d.patrols().at(-1)!;
  d.plan.hold = false;
  await d.restart();
  await d.looks();
  expect(d.patrols().find((p) => p.id === cutOff.id)!.error).toContain("止まりました");
  expect(d.patrolRuns()).toHaveLength(3);
  expect(d.patrolRuns()[2]!.prompt).toContain("調べ B");
  expect(d.patrols().at(-1)).toMatchObject({ retry: 1, error: null });
}, 30_000);

test("a failure is kept and tried once more after 30 minutes; a runner at its limit waits without a record", async () => {
  const d = await daemon();
  await d.startAt("08:00");
  const state = async () => (await d.get<ConductorWatchReply>("/api/conductor/watch")).patrol;
  await d.ended("調べ A");
  d.plan.answer = "読めない返答";
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(1);
  const failed = d.patrols().at(-1)!;
  expect(await state()).toEqual({ lastAt: failed.at, nextAt: failed.at + 30 * MINUTE, error: expect.stringContaining("JSON") });
  expect(d.events()).toEqual([]);
  await d.advance(31 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(2);
  expect(d.patrolRuns()[1]!.prompt).toContain("調べ A");
  await d.advance(31 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(2);

  d.db().upsertQuota("claude", "5h", 0.99, Date.now() + 100 * HOUR);
  const rows = d.patrols().length;
  d.plan.answer = JSON.stringify({ say: "戻りました" });
  await d.advance(3 * HOUR);
  expect(d.patrolRuns()).toHaveLength(2);
  expect(d.patrols()).toHaveLength(rows);
  d.db().upsertQuota("claude", "5h", 0.1, Date.now() + 100 * HOUR);
  await d.looks();
  expect(d.patrolRuns()).toHaveLength(3);
  // nothing that failed was lost
  expect(d.patrolRuns()[2]!.prompt).toContain("調べ A");
  expect((await state()).error).toBeNull();
}, 30_000);

test("a changed interval holds from the next patrol, out of range is refused, and the doc's query counts the app's turns", async () => {
  const d = await daemon();
  const patch = (conductor: object) => d.screen("/api/settings", { conductor }, "PATCH");
  for (const bad of [{ patrolEveryMs: 29 * MINUTE }, { patrolEveryMs: 25 * HOUR }, { morningAt: "24:00" }, { morningAt: "7:00" }, { quietMs: MINUTE }, { quietMs: 8 * 24 * HOUR }]) expect((await patch(bad)).status).toBe(400);
  expect((await patch({ patrolEveryMs: HOUR, morningAt: "09:30", quietMs: 2 * HOUR })).status).toBe(200);
  expect(await d.get<{ conductor: object }>("/api/settings")).toMatchObject({ conductor: { patrolEveryMs: HOUR, morningAt: "09:30", quietMs: 2 * HOUR, situationBytes: 20_000 } });
  await d.startAt("08:00", false);
  d.plan.answer = JSON.stringify({ say: "見ました" });
  await d.ended("調べ A");
  await d.advance(50 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(0);
  await d.advance(11 * MINUTE);
  expect(d.patrolRuns()).toHaveLength(1);
  await d.advance(30 * MINUTE);
  expect(d.written().at(-1)!.morning).toBe(true);

  const doc = readFileSync(join(import.meta.dir, "../../../docs/design/conductor.md"), "utf8");
  const sql = doc.slice(doc.indexOf("<<SQL\n") + 6, doc.indexOf("\nSQL\n"))
    .replaceAll("\\$", "$")
    .replace("$FROM", new Date(Date.now() - 24 * HOUR).toISOString())
    .replace("$TO", new Date(d.clock() + 24 * HOUR).toISOString())
    .split("\n").filter((l) => !l.startsWith("--")).join("\n");
  const reading = new Database(join(home!, "switchboard.db"), { readonly: true });
  const results = sql.split(/;\n|;$/).map((s) => s.trim()).filter(Boolean).map((s) => reading.query(s).all()[0]);
  reading.close();
  const turns = d.patrols().filter((p) => p.session !== null);
  expect(results).toContainEqual({ app_turns: turns.length, app_tokens: turns.length * 190, app_usd: expect.any(Number) });
  expect(turns).toHaveLength(2);
}, 30_000);
