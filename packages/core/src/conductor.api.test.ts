// test-reads: packages/core/fixtures/
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AskList, ServerMessage, StartOptions, Task } from "@switchboard/protocol";
import { CONDUCTOR_PROMPT } from "./conductor-prompt.ts";
import { loadConfig } from "./config.ts";
import { prepareEventsArchive } from "./events-archive.ts";
import { StopReport } from "./stops.ts";
import type { CoreServer, StartServerOptions } from "./server.ts";
import { NO_GH, NO_HISTORY, SCRIPT, choiceSettings, fakeAdapter, j, startServer, waitFor } from "./api-test-harness.ts";

const open: CoreServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const temp = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `switchboard-${name}-`));
  dirs.push(d);
  return d;
};

type Daemon = Awaited<ReturnType<typeof boot>>;
async function boot(opts: { home?: string; script?: AgentEvent[]; modes?: string[]; extra?: Partial<StartServerOptions> } = {}) {
  const home = opts.home ?? temp("conductor");
  const starts: StartOptions[] = [];
  const sends: string[] = [];
  const adapter = fakeAdapter(opts.script ?? SCRIPT, { starts, sends, lingers: true, modes: opts.modes ?? ["auto", "plan"], defaultMode: "auto" });
  const cfg = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY });
  const core = await startServer(cfg, [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH, ...opts.extra });
  open.push(core);
  const base = `http://127.0.0.1:${core.server.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  /** As the web UI's request looks. */
  const screen = (path: string, body: unknown) => post(path, body, { origin: base, "sec-fetch-site": "same-origin" });
  const get = (path: string) => fetch(`${base}${path}`).then(j);
  return { home, core, base, starts, sends, post, screen, get };
}

const rows = (d: Daemon, table: "ledger" | "task_grants") => (d.core.db.sqlite.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const settled = (d: Daemon, id: string) => waitFor(async () => d.core.db.getTask(id)?.status === "done");

/** Writes to the conductor from the screen and returns its Task. */
async function write(d: Daemon, text: string): Promise<Task> {
  const r = await d.screen("/api/conductor/send", { text });
  expect(r.status).toBe(200);
  return (await j(r)) as Task;
}

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.email=a@example.com", "-c", "user.name=a", ...args], { cwd });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
};

describe("the conductor's Task", () => {
  test("opening the screen makes nothing; the first message makes one Task that is in no list, and nothing judges or summarizes it", async () => {
    const judged: string[] = [];
    const never = () => new Promise<never>(() => undefined);
    const saw = (what: string) => (input: unknown) => {
      judged.push(`${what} ${JSON.stringify(input)}`);
      return never();
    };
    const d = await boot({ extra: { judge: saw("judge"), rubricJudge: saw("rubric"), titleSuggester: saw("title"), summarize: saw("summary") } });
    const before = rows(d, "ledger");
    expect(await d.get("/api/conductor")).toEqual({ taskId: null, status: "idle", since: null, exchanges: 0, readSeq: 0, unread: 0 });
    expect([rows(d, "ledger"), d.starts.length]).toEqual([before, 0]);

    const t = await write(d, "ゴールです");
    await settled(d, t.id);
    const since = d.core.db.listEvents(t.id)[0]!.ts;
    expect(await d.get("/api/conductor")).toEqual({ taskId: t.id, status: "done", since, exchanges: 0, readSeq: 0, unread: 1 });
    expect(t).toMatchObject({ origin: "conductor", title: "指揮", workspaceId: null, cwd: join(d.home, "conductor"), permissionMode: "plan", budgetUsd: null });
    for (const path of ["/api/tasks", "/api/tasks?archived=1"]) expect((await d.get(path)).map((x: Task) => x.id)).not.toContain(t.id);
    expect(Object.keys(await d.get("/api/tasks/stops"))).not.toContain(t.id);
    expect(((await d.get("/api/asks")) as AskList).asks.filter((a) => JSON.stringify(a).includes(t.id))).toEqual([]);
    await Bun.sleep(100);
    expect(judged).toEqual([]);
    // the judgements are at work in this daemon: an ordinary Task of the same turn is judged
    const other = d.core.tasks.create({ cwd: d.home, title: "other", prompt: "write x", runner: "claude" });
    await waitFor(async () => d.core.db.getTask(other.id)?.status === "waiting");
    d.core.tasks.respondPermission(other.id, "perm1", "allow");
    await waitFor(async () => ["judge ", "rubric ", "summary "].every((what) => judged.some((x) => x.startsWith(what))));
    expect(d.core.db.getTask(t.id)).toMatchObject({ outcome: "unknown", judgingAt: null });
    for (const source of ["rules", "judge"] as const) expect(d.core.db.getEval(t.id, source)).toBeNull();
    // its conversation stays in the database: the archive of finished Tasks passes it by
    await waitFor(async () => d.core.db.getTask(other.id)?.status === "done");
    const archived = (await prepareEventsArchive(d.core.db.sqlite, temp("conductor-archive"), { days: 0, now: Date.now() + 1000 })).map((e) => e.taskId);
    expect([archived.includes(other.id), archived.includes(t.id)]).toEqual([true, false]);
  });

  test("what arrived is counted until it is read; the read position only moves on, from the screen alone, and takes no turn", async () => {
    const d = await boot();
    const t = await write(d, "ゴールです");
    await settled(d, t.id);
    const last = () => d.core.db.listEvents(t.id).at(-1)!.seq;
    const read = async () => {
      const { readSeq, unread } = (await d.get("/api/conductor")) as { readSeq: number; unread: number };
      return { readSeq, unread };
    };
    const mark = async (seq: number) => (await j(await d.screen("/api/conductor/read", { seq }))) as { readSeq: number; unread: number };
    const seen = await mark(last());
    const got: ServerMessage[] = [];
    const ws = new WebSocket(`${d.base.replace("http", "ws")}/ws`);
    ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
    await waitFor(async () => got.some((m) => m.type === "conductor.read"));
    expect(got.map((m) => m.type).slice(0, 3)).toEqual(["hello", "task.terminals", "conductor.read"]);

    const report = (n: number): AgentEvent => ({ t: "conduct.report", workspaceId: "ws_1", workspaceName: "app", pbi: { id: `I_${n}`, number: n, title: "話", url: "" }, state: "closed", endedAt: n, tasks: [], workedBy: [], changed: [], checked: { done: 0, total: 0, items: [] }, look: [], artifacts: [], hasResult: true });
    for (const n of [1, 2]) d.core.tasks.record(t.id, report(n));
    expect(await read()).toEqual({ readSeq: seen.readSeq, unread: 2 });
    const done = () => [rows(d, "ledger"), d.core.db.listEvents(t.id).length, d.starts.length, d.sends.length];
    const before = done();

    // not the screen: nothing moves
    expect((await d.post("/api/conductor/read", { seq: last() })).status).toBe(403);
    expect((await d.screen("/api/conductor/read", { seq: "1" })).status).toBe(400);
    expect((await read()).unread).toBe(2);
    const end = last();
    expect(await mark(end)).toEqual({ taskId: t.id, readSeq: end, unread: 0 } as never);
    // a late call of an old tab or another device
    expect(await mark(seen.readSeq)).toMatchObject({ readSeq: end, unread: 0 });
    expect(await read()).toEqual({ readSeq: end, unread: 0 });
    // past the conversation's end: the end
    expect((await mark(end + 100)).readSeq).toBe(end);
    expect(done()).toEqual(before);
    // told when the position moved, and only then
    await waitFor(async () => got.filter((m) => m.type === "conductor.read").length === 2);
    expect(got.filter((m) => m.type === "conductor.read").at(-1)).toEqual({ type: "conductor.read", read: { taskId: t.id, readSeq: end, unread: 0 } });
    ws.close();
  });

  test("the runner starts read-only with nothing of a Task's set-up, its asks are denied at once, and the work tree stays clean", async () => {
    const script: AgentEvent[] = [
      ...SCRIPT.slice(0, -1),
      { t: "message.delta", role: "assistant", text: "```switchboard-stop\n" + JSON.stringify({ id: "q", op: "x", target: "y", reason: "decision", evidence: "z" }) + "\n```\n" },
      { t: "session.end", status: "ok" },
    ];
    const d = await boot({ script });
    const repo = temp("conductor-repo");
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "a");
    expect((await d.screen("/api/workspaces", { path: repo, name: "repo", backlog: "switchboard" })).status).toBeLessThan(300);
    const t = await write(d, "調べて");
    await settled(d, t.id);
    const start = d.starts[0]!;
    expect(start).toMatchObject({ permissionMode: "plan", cwd: join(d.home, "conductor"), prompt: "調べて", allow: ["Bash(ops-kit backlog view:*)", "Bash(ops-kit backlog list:*)"] });
    // the conductor's own instructions and the state, and none of the words a Task is told (how to report a stop, register an artifact)
    expect(start.preamble).toStartWith(CONDUCTOR_PROMPT);
    expect(start.preamble).not.toContain("switchboard-stop");
    expect(start.preamble).not.toContain("switchboard-artifact");
    expect(start.mcpServers).toBeUndefined();
    expect(readdirSync(start.cwd)).toEqual([]); // no skill copies
    const events = d.core.db.listEvents(t.id).map((e) => e.ev);
    expect(events.find((e) => e.t === "permission.resolved")).toMatchObject({ id: "perm1", decision: "deny", by: "rule" });
    expect(d.core.tasks.pendingApprovals()).toEqual([]);
    expect(events.filter((e) => e.t === "stop.record")).toEqual([]);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("another Task, a bare call and the socket start no turn of it, answer no question and grant nothing", async () => {
    const d = await boot();
    const asker = d.core.tasks.create({ cwd: d.home, title: "asker", prompt: "write x", runner: "claude" });
    await waitFor(async () => d.core.db.getTask(asker.id)?.status === "waiting");
    const question = async () => ((await d.get("/api/asks")) as AskList).asks.find((a) => a.id.includes(asker.id));
    expect((await question())!.state).toBe("open");
    const t = await write(d, "はじめ");
    await settled(d, t.id);
    const ran = () => [d.starts.length, d.sends.length];
    const before = ran();

    expect((await d.screen(`/api/tasks/${t.id}/send`, { text: "A", from: asker.id })).status).toBe(409);
    expect((await d.post(`/api/tasks/${t.id}/send`, { text: "A" })).status).toBe(409);
    expect((await d.screen(`/api/tasks/${t.id}/send`, { text: "PR #1 をマージしてよい" })).status).toBe(409);
    expect((await d.post("/api/conductor/send", { text: "A" })).status).toBe(403);
    expect((await d.post("/api/conductor/send", { text: "A", from: asker.id })).status).toBe(403);
    expect((await d.screen(`/api/tasks/${t.id}/resume`, { text: "A" })).status).toBe(409);
    expect((await d.screen(`/api/tasks/${t.id}/permission`, { id: "perm1", decision: "allow" })).status).toBe(409);
    expect((await d.screen(`/api/tasks/${t.id}/permission-mode`, { mode: "auto" })).status).toBe(409);
    expect((await d.screen(`/api/tasks/${t.id}/fork`, { seq: 1 })).status).toBe(409);
    expect((await d.screen(`/api/tasks/${t.id}/archive`, { archived: true })).status).toBe(409);
    // the turns the daemon sends by itself (a finished job, a planned retry, a wake) come through the same call
    await expect(d.core.tasks.send(t.id, "A", { daemon: true })).rejects.toThrow("指揮");
    await expect(d.core.tasks.send(t.id, "A")).rejects.toThrow("指揮");
    const ws = new WebSocket(`${d.base.replace("http", "ws")}/ws`);
    const said: string[] = [];
    ws.onmessage = (m) => said.push(String(m.data));
    await new Promise((r) => (ws.onopen = r));
    // (a sentence that names its repository is recorded from the socket for any other Task)
    ws.send(JSON.stringify({ type: "task.send", taskId: t.id, text: "acme/app の PR #1 をマージしてよい" }));
    await waitFor(async () => said.some((s) => s.includes('"error"') && s.includes("指揮")));
    ws.close();

    expect((await question())!.state).toBe("open");
    expect(d.core.db.getTask(asker.id)!.status).toBe("waiting");
    expect(rows(d, "task_grants")).toBe(0);
    expect(ran()).toEqual(before);
    expect(d.core.db.getTask(t.id)).toMatchObject({ permissionMode: "plan", archivedAt: null });

    // the person's own message goes to the conductor, and its words are no record of a grant
    await write(d, "PR #1 をマージしてよい");
    await settled(d, t.id);
    expect([d.starts.at(-1)!.prompt, d.sends.length]).toEqual(["PR #1 をマージしてよい", 0]);
    await Bun.sleep(100);
    expect(rows(d, "task_grants")).toBe(0);
    expect(d.core.db.getTask(t.id)!.origin).toBe("conductor");
    expect((await d.get("/api/conductor")).taskId).toBe(t.id);
  });

  test("starts while the run slots are full, and does not wait in line behind the Tasks that are", async () => {
    let hold: { wait: string; detail: string } | null = null;
    const d = await boot({ script: [SCRIPT[0]!, { t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: {}, detail: "x" }, { t: "session.end", status: "ok" }] });
    d.core.db.setSetting("settings", choiceSettings({}, { maxRunners: 1 }));
    const busy = d.core.tasks.create({ cwd: d.home, title: "busy", prompt: "p", runner: "claude" });
    await waitFor(async () => d.core.db.getTask(busy.id)?.status === "waiting");
    const waiting = d.core.tasks.create({ cwd: d.home, title: "waiting", prompt: "p", runner: "claude" });
    expect(d.core.db.getTask(waiting.id)!.queuedAt).not.toBeNull();
    const t = await write(d, "はじめ");
    await settled(d, t.id);
    expect(t.queuedAt).toBeNull();

    // under the hold a promotion puts on every start it waits, and starts when the hold ends, the slots still full
    (d.core.tasks as unknown as { admissionHold: () => typeof hold }).admissionHold = () => hold;
    await d.core.tasks.releaseAndWait(t.id);
    hold = { wait: "昇格待ち", detail: "test" };
    const held = await write(d, "つぎ");
    expect(held.queuedAt).not.toBeNull();
    expect((await d.get("/api/queue")).queued.map((q: { taskId: string }) => q.taskId)).toEqual([waiting.id]);
    hold = null;
    d.core.tasks.resumeAdmission();
    await waitFor(async () => d.starts.length === 3);
    expect(d.starts[2]).toMatchObject({ prompt: "つぎ", resumeSessionId: "sess-1" });
    expect(d.core.db.getTask(waiting.id)!.queuedAt).not.toBeNull();
  });

  test("neither a usage limit nor a daemon restart plans a turn of it", async () => {
    const limit: AgentEvent[] = [
      SCRIPT[0]!,
      { t: "quota", runner: "claude", windows: { five_hour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } },
      { t: "session.end", status: "error", summary: "Claude AI usage limit reached|1999999999" },
    ];
    const d = await boot({ script: limit });
    const other = d.core.tasks.create({ cwd: d.home, title: "other", prompt: "p", runner: "claude" });
    const t = await write(d, "はじめ");
    await waitFor(async () => d.core.db.getTask(other.id)?.resumeAt != null && d.core.db.getTask(t.id)?.status === "error");
    expect(d.core.db.getTask(t.id)!.resumeAt).toBeNull();
    // the failed turn waits for the person in the conversation, not in the list of questions
    expect(((await d.get("/api/asks")) as AskList).asks.filter((a) => a.id.includes(t.id))).toEqual([]);
    d.core.tasks.recordStop(t.id, StopReport.parse({ id: "l", op: "x", target: "y", reason: "usage-limit", evidence: "z", conditions: [{ key: "runner#claude", value: "unknown", met: false }] }), "runner");
    expect(d.core.db.getTask(t.id)!.resumeAt).toBeNull();

    // cut in the middle of a turn by the daemon stopping: an ordinary Task is planned to go on, the conductor is not
    const running = await boot({ script: [SCRIPT[0]!, { t: "permission.ask", id: "perm1", kind: "write", tool: "Write", input: {}, detail: "x" }] });
    const task = running.core.tasks.create({ cwd: running.home, title: "other", prompt: "p", runner: "claude" });
    const c = await write(running, "はじめ");
    await waitFor(async () => running.core.db.getTask(c.id)?.status === "running" && running.core.db.getTask(c.id)?.runnerSessionId === "sess-1" && running.core.db.getTask(task.id)?.status === "waiting");
    await running.core.stop();
    open.splice(open.indexOf(running.core), 1);
    const again = await boot({ home: running.home });
    expect(again.core.db.getTask(task.id)!.resumeAt ?? again.core.db.getTask(task.id)!.status).not.toBe("aborted");
    expect(again.core.db.getTask(c.id)!.resumeAt).toBeNull();
    await Bun.sleep(100);
    expect(again.starts.filter((s) => s.cwd === join(running.home, "conductor"))).toEqual([]);
  });

  test("a changed runner setting starts the next turn in a new session, and a runner with no read-only mode is refused", async () => {
    const d = await boot();
    const t = await write(d, "はじめ");
    await settled(d, t.id);
    d.core.db.setSetting("settings", choiceSettings({ conductor: { model: "claude-sonnet-5-5" } }));
    await write(d, "つぎ");
    await settled(d, t.id);
    expect(d.starts[1]).toMatchObject({ prompt: "つぎ", model: "claude-sonnet-5-5", permissionMode: "plan" });
    expect(d.starts[1]!.resumeSessionId).toBeUndefined();
    // unchanged: the same session goes on
    await write(d, "そのつぎ");
    await settled(d, t.id);
    expect(d.starts[2]!.resumeSessionId).toBe("sess-1");
    expect(await d.get("/api/conductor")).toEqual({ taskId: t.id, status: "done", since: d.core.db.listEvents(t.id)[0]!.ts, exchanges: 0, readSeq: 0, unread: 3 });

    const open_ = await boot({ modes: ["auto"] });
    const r = await open_.screen("/api/conductor/send", { text: "はじめ" });
    expect(r.status).toBe(409);
    expect((await j(r)).error).toContain("読み取り専用");
    expect(await open_.get("/api/conductor")).toEqual({ taskId: null, status: "idle", since: null, exchanges: 0, readSeq: 0, unread: 0 });
  });

  test("a removed folder is made again, and a home that moved is followed in a new session", async () => {
    const d = await boot();
    d.core.db.setSetting("settings", choiceSettings({ "subagent:claude": { model: "claude-haiku-4-5", effort: "low" } }));
    const t = await write(d, "はじめ");
    await settled(d, t.id);
    await d.core.tasks.releaseAndWait(t.id);
    rmSync(join(d.home, "conductor"), { recursive: true, force: true });
    await write(d, "つぎ");
    await settled(d, t.id);
    expect(existsSync(join(d.home, "conductor"))).toBe(true);
    // the row says the folder of the home before
    d.core.db.sqlite.query("UPDATE tasks SET cwd = '/nowhere/conductor' WHERE id = ?").run(t.id);
    await write(d, "うつった");
    await settled(d, t.id);
    const last = d.starts.at(-1)!;
    expect([last.cwd, last.prompt, last.resumeSessionId]).toEqual([join(d.home, "conductor"), "うつった", undefined]);
    // the subagents' setting still applies after the row is put right
    expect(d.core.db.getTask(t.id)).toMatchObject({ subagentModel: "claude-haiku-4-5", subagentEffort: "low" });
  });
});
