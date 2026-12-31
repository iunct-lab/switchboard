// The usage-log scan without a server: the real readers of the two runners over fixture record files, a Db, and a context
// made by hand (only the fields the scan reads). No daemon, no port, no runner.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClaudeAdapter } from "@switchboard/adapter-claude";
import { createCodexAdapter } from "@switchboard/adapter-codex";
import type { AgentEvent, LoggedResponse, RunnerAdapter, RunnerId } from "@switchboard/protocol";
import { PricingTable, UNNAMED_TASK_ID } from "@switchboard/protocol";
import { fakeAdapter, NO_HISTORY, startServer, waitFor } from "../api-test-harness.ts";
import { loadConfig } from "../config.ts";
import { abortOrphanedTasks, Db } from "../db.ts";
import { HistoryImporter } from "../history.ts";
import { readBuiltinModel } from "../model-id.ts";
import { runSuggestionTurn } from "../suggest-llm.ts";
import { TaskManager } from "../tasks/manager.ts";
import { bookLoggedResponses, bookRunningTotal, type RunningTotals } from "../usage-log.ts";
import type { ServerContext } from "./context.ts";
import { bookCutTurns, ledgerSessions, savedTotalOf, scanAndFile, scanUsageLogs, startUsageLog, type UsageLogScanDeps } from "./usage-log.ts";

let dir: string;
let db: Db;
let live: Set<string>;
let projects: string;
let codexSessions: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard.usagelog.test."));
  db = new Db(join(dir, "switchboard.db"));
  live = new Set();
  projects = join(dir, "claude", "projects");
  codexSessions = join(dir, "codex", "sessions");
  mkdirSync(projects, { recursive: true });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const PRICING = PricingTable.parse({ version: 1, billing: {}, models: { "claude-opus-5-5": { input: 5, output: 25 } }, aliases: {} });
const T = "2026-12-01T10:00:00.000Z";

// one Claude record line: an assistant response (`msg` is its message.id)
function claude(o: { session: string; msg: string; input?: number; output?: number; cwd?: string; entrypoint?: string; sidechain?: boolean; requestSessionId?: string; ts?: string }) {
  return JSON.stringify({
    type: "assistant",
    sessionId: o.session,
    timestamp: o.ts ?? T,
    cwd: o.cwd ?? "/outside/none",
    entrypoint: o.entrypoint ?? "sdk-cli",
    isSidechain: o.sidechain ?? false,
    requestSessionId: o.requestSessionId,
    message: { id: o.msg, model: "claude-opus-5-5", usage: { input_tokens: o.input ?? 1, output_tokens: o.output ?? 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  });
}

const writeFile = (path: string, lines: string[]) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n");
};

// the runners' readers, as the daemon has them; `reads` counts each path's reads (the since test)
function contextFor(reads: Map<string, number> = new Map()): UsageLogScanDeps {
  const claudeUsageLog = createClaudeAdapter().usageLog!;
  const codexUsageLog = createCodexAdapter().usageLog!;
  const counted = (reader: typeof claudeUsageLog) => ({
    files: reader.files,
    read: (path: string, from: number, state: string) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return reader.read(path, from, state);
    },
  });
  const adapterMap = new Map<RunnerId, { usageLog: typeof claudeUsageLog }>([
    ["claude", { usageLog: counted(claudeUsageLog) }],
    ["codex", { usageLog: counted(codexUsageLog) }],
  ]);
  return {
    db,
    cfg: { home: dir, runnerLogDirs: { claude: projects, codex: codexSessions } },
    adapterMap,
    tasks: { isLive: (id: string) => live.has(id) },
    pricingTable: () => PRICING,
    readModel: readBuiltinModel,
    loginKindOf: () => "console",
  } as unknown as UsageLogScanDeps;
}

// the scan's context with the one fake of the filing: the start of the request Task
type Request = Parameters<ServerContext["startRequestTask"]>[0];
type Answer = Awaited<ReturnType<ServerContext["startRequestTask"]>>;
function filingContext(requests: Request[], answer: () => Answer | Promise<Answer> = () => ({ task: { id: `task-request-${requests.length}` } }) as Answer) {
  return {
    ...contextFor(),
    startRequestTask: async (input: Request) => {
      requests.push(input);
      return answer();
    },
  };
}
const filed = () => db.getSetting<{ since: number; scannedAt?: number; filed?: Record<string, { at: number; taskId?: string }> }>("usageLog", { since: 0 });
const pass = async (sc: ReturnType<typeof filingContext>, now: number) => {
  const r = scanAndFile(sc, now);
  await r.filed;
  return r.scan;
};
// one Claude record from a folder with a random suffix, in a session of its own
const run = (session: string, suffix: string, entrypoint = "sdk-cli") =>
  writeFile(join(projects, "p", `${session}.jsonl`), [claude({ session, msg: `${session}-m`, input: 100, output: 7, cwd: `/outside/run.${suffix}`, entrypoint })]);

const rows = () =>
  db.sqlite
    .query("SELECT task_id AS taskId, runner, session, response_id AS responseId, input_tokens AS input, output_tokens AS output, source FROM ledger WHERE response_id IS NOT NULL ORDER BY id")
    .all() as Array<{ taskId: string; runner: string; session: string; responseId: string; input: number; output: number; source: string }>;
const responseIds = () => rows().map((r) => r.responseId).sort();

function rawTask(id: string, cwd: string, session: string | null) {
  db.sqlite
    .query("INSERT INTO tasks (id, title, runner, cwd, scope, status, runner_session_id, status_at, created_at, updated_at) VALUES (?1, ?1, 'claude', ?2, '[]', 'running', ?3, 1, 1, 1)")
    .run(id, cwd, session);
}

// the fixture of the Task 8355 acceptance check: A has a row the app wrote, B has none, C is B's fork, B has a subagent,
// and Codex has two responses and repeated token counts
function fixture() {
  // A: its session is covered by an app's row (a live row); D is a fork of A, copying A's response
  writeFile(join(projects, "p", "sess-a.jsonl"), [claude({ session: "sess-a", msg: "a1", input: 500, output: 5 })]);
  writeFile(join(projects, "p", "sess-d.jsonl"), [claude({ session: "sess-d", msg: "a1", input: 500, output: 5, requestSessionId: "sess-a" })]);
  db.insertLedger({ taskId: UNNAMED_TASK_ID, runner: "claude", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 1, billing: "console", source: "reported", ts: 1, session: "sess-a" });
  // B: one response over three lines of the same message.id; a subagent's response
  writeFile(join(projects, "p", "sess-b.jsonl"), [
    claude({ session: "sess-b", msg: "b1", input: 1000, output: 10 }),
    claude({ session: "sess-b", msg: "b1", input: 1000, output: 10 }),
    claude({ session: "sess-b", msg: "b1", input: 1000, output: 10 }),
  ]);
  writeFile(join(projects, "p", "sess-b", "subagents", "agent-1.jsonl"), [claude({ session: "sess-b", msg: "bs1", input: 200, output: 20, sidechain: true })]);
  // C: a fork of B: B's response copied (requestSessionId names B) and its own response
  writeFile(join(projects, "p", "sess-c.jsonl"), [
    claude({ session: "sess-c", msg: "b1", input: 1000, output: 10, requestSessionId: "sess-b" }),
    claude({ session: "sess-c", msg: "c1", input: 300, output: 30 }),
  ]);
  writeFile(join(codexSessions, "2026", "12", "01", "rollout-1.jsonl"), [
    JSON.stringify({ type: "session_meta", timestamp: T, payload: { session_id: "cx-1", cwd: "/outside/none", originator: "codex-tui", source: "cli" } }),
    JSON.stringify({ type: "token_usage_record", timestamp: T, payload: { response_id: "cr-1", model: "gpt-6-luna", usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 2 } } }),
    JSON.stringify({ type: "token_count", timestamp: T, payload: { info: null } }),
    JSON.stringify({ type: "token_usage_record", timestamp: T, payload: { response_id: "cr-2", model: "gpt-6-luna", usage: { input_tokens: 60, cached_input_tokens: 0, output_tokens: 3 } } }),
    JSON.stringify({ type: "token_count", timestamp: T, payload: { info: null } }),
  ]);
}

test("the scan books each response once: a subagent's, a fork's own, a copied fork response only in its source, and Codex's two; a session with an app's row is left out", () => {
  fixture();
  const s = scanUsageLogs(contextFor(), 1_000);
  expect(s.booked).toBe(5);
  expect(s.skipped["live-session"]).toBe(1);
  expect(responseIds()).toEqual(["b1", "bs1", "c1", "cr-1", "cr-2"].sort());
  expect(rows().find((r) => r.responseId === "b1")!.session).toBe("sess-b");
  // the token sums are the fixture's: B 1000 + subagent 200 + C 300 + Codex 40 + 60 input; 10 + 20 + 30 + 2 + 3 output
  const sum = (k: "input" | "output") => rows().reduce((a, r) => a + r[k], 0);
  expect(sum("input")).toBe(1_600);
  expect(sum("output")).toBe(65);
  expect(rows().find((r) => r.responseId === "bs1")!.session).toBe("sess-b");
  expect(rows().find((r) => r.responseId === "c1")!.session).toBe("sess-c");
});

test("the cutoff is written once by the first pass; a second pass, a pass after a restart (the same database) books nothing; a new line is booked once", () => {
  fixture();
  scanUsageLogs(contextFor(), 1_000);
  expect(db.usageSince()).toBe(1_000);
  expect(scanUsageLogs(contextFor(), 2_000).booked).toBe(0);
  expect(db.usageSince()).toBe(1_000);
  expect(scanUsageLogs(contextFor(), 3_000).booked).toBe(0);
  expect(rows().length).toBe(5);
  appendFileSync(join(projects, "p", "sess-b.jsonl"), claude({ session: "sess-b", msg: "b2", input: 7, output: 1 }) + "\n");
  const s = scanUsageLogs(contextFor(), 4_000);
  expect(s.booked).toBe(1);
  expect(rows().length).toBe(6);
  expect(rows().find((r) => r.responseId === "b2")!.input).toBe(7);
});

test("the response_id index: a position lost (the offsets deleted) reads the files again, and the books are not doubled", () => {
  fixture();
  scanUsageLogs(contextFor(), 1_000);
  db.sqlite.run("DELETE FROM usage_log_files");
  const s = scanUsageLogs(contextFor(), 2_000);
  expect(s.booked).toBe(0);
  expect(s.skipped.already).toBe(5);
  expect(rows().length).toBe(5);
});

// Codex rollout lines: the head names the folder, a response line does not
const codexMeta = (session: string, cwd: string, originator: string) => JSON.stringify({ type: "session_meta", timestamp: T, payload: { session_id: session, cwd, originator, source: "exec" } });
const codexResponse = (id: string, input: number, ts = T) =>
  JSON.stringify({ type: "token_usage_record", timestamp: ts, payload: { response_id: id, model: "gpt-6-luna", usage: { input_tokens: input, output_tokens: 1 } } });

test("a file last written before the cutoff is not read; once it grows it is read from its head, so the new response goes to its folder's Task and the old one is left out", () => {
  const since = Date.parse(T);
  const work = join(dir, "work");
  mkdirSync(work);
  rawTask("task-work", work, null);
  const file = join(codexSessions, "2026", "11", "30", "rollout-old.jsonl");
  writeFile(file, [codexMeta("cx-old", work, "codex_exec"), codexResponse("old-1", 9, "2026-11-30T10:00:00.000Z")]);
  utimesSync(file, since / 1000 - 60, since / 1000 - 60);
  const reads = new Map<string, number>();
  const s = scanUsageLogs(contextFor(reads), since);
  expect(reads.get(file) ?? 0).toBe(0);
  expect(s.booked).toBe(0);
  appendFileSync(file, codexResponse("old-2", 4, "2026-12-01T10:05:00.000Z") + "\n");
  utimesSync(file, since / 1000 + 300, since / 1000 + 300);
  const s2 = scanUsageLogs(contextFor(reads), since + 600_000);
  expect(s2.booked).toBe(1);
  expect(s2.skipped["before-since"]).toBe(1);
  expect(rows().map((r) => [r.responseId, r.taskId])).toEqual([["old-2", "task-work"]]);
});

test("a terminal session booked before its folder was registered is not booked again: the import's Task takes the session's rows over (a subagent's and a folder Task's too), and a fork imported first takes none", () => {
  const ws = join(dir, "repo");
  mkdirSync(ws);
  rawTask("task-folder", ws, null); // the scan books the session under this Task, by the folder
  const file = join(projects, "p", "sess-late.jsonl");
  const cli = (session: string, msg: string, input: number, extra: object = {}) => claude({ session, msg, cwd: ws, entrypoint: "cli", input, ...extra });
  writeFile(file, [cli("sess-late", "t1", 100)]);
  writeFile(join(projects, "p", "sess-late", "subagents", "agent-1.jsonl"), [cli("sess-late", "s1", 7, { sidechain: true })]);
  expect(scanUsageLogs(contextFor(), 1_000).booked).toBe(2);
  expect(rows().map((r) => r.taskId)).toEqual(["task-folder", "task-folder"]);
  db.upsertWorkspace({ path: ws, name: "repo", kind: "repo" });
  appendFileSync(file, cli("sess-late", "t2", 20) + "\n");
  // listed before the source's file, so it is imported first
  writeFile(join(projects, "a", "sess-fork.jsonl"), [cli("sess-fork", "t1", 100, { requestSessionId: "sess-late" })]);
  const importer = new HistoryImporter(db, { projectsDir: join(dir, "claude", "projects"), pollMs: 0 });
  expect(importer.scan().created).toBe(2);
  expect(scanUsageLogs(contextFor(), 2_000).booked).toBe(0);
  const taskId = db.listTasksBySession("claude", "sess-late")[0]!.id;
  const all = db.sqlite.query("SELECT task_id AS taskId, input_tokens AS input, response_id AS responseId FROM ledger ORDER BY input_tokens").all();
  expect(all).toEqual([{ taskId, input: 7, responseId: "s1" }, { taskId, input: 20, responseId: null }, { taskId, input: 100, responseId: "t1" }]);
});

test("a terminal file with no cwd in its records is booked by the scan, and stays counted once when a cwd under a Workspace is logged later", () => {
  const ws = join(dir, "repo");
  mkdirSync(ws);
  db.upsertWorkspace({ path: ws, name: "repo", kind: "repo" });
  const file = join(projects, "p", "sess-nocwd.jsonl");
  const { cwd: _cwd, ...noCwd } = JSON.parse(claude({ session: "sess-nocwd", msg: "w1", entrypoint: "cli", input: 100 }));
  writeFile(file, [JSON.stringify(noCwd)]);
  const s = scanUsageLogs(contextFor(), 1_000);
  expect([s.booked, s.deferred]).toEqual([1, 0]);
  appendFileSync(file, claude({ session: "sess-nocwd", msg: "w2", cwd: ws, entrypoint: "cli", input: 20 }) + "\n");
  new HistoryImporter(db, { projectsDir: projects, pollMs: 0 }).scan();
  expect(scanUsageLogs(contextFor(), 2_000).booked).toBe(0);
  const taskId = db.listTasksBySession("claude", "sess-nocwd")[0]!.id;
  expect(db.sqlite.query("SELECT task_id AS taskId, input_tokens AS input FROM ledger ORDER BY id").all()).toEqual([{ taskId, input: 100 }, { taskId, input: 20 }]);
});

test("a suggestion turn still running is left for the next pass; its own row then keeps the scan out, and a turn that ended without a row is booked", async () => {
  // the runner of the turn: it names its session, writes its record, and reports usage only when the test says so
  let emit!: (ev: AgentEvent) => void;
  const adapter = {
    id: "codex",
    start: (_o: unknown, e: (ev: AgentEvent) => void) => {
      emit = e;
      return { exited: new Promise<number | null>(() => {}), close: async () => {} };
    },
  } as unknown as RunnerAdapter;
  const turn = (session: string, signal: AbortSignal) => {
    const p = runSuggestionTurn(
      { adapter, cwd: dir, onUsage: (ev, s) => db.insertLedger({ taskId: UNNAMED_TASK_ID, runner: "codex", model: "gpt-6-luna", inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "subscription", source: "unpriced", ts: 1_500, session: s }) },
      "q",
      signal,
    );
    emit({ t: "session.start", runner: "codex", runnerSessionId: session, cwd: dir });
    writeFile(join(codexSessions, "2026", "12", "01", `rollout-${session}.jsonl`), [codexMeta(session, dir, "switchboard"), codexResponse(`${session}-r`, 10)]);
    return p;
  };

  const answered = turn("cx-turn", new AbortController().signal);
  const first = scanUsageLogs(contextFor(), 1_000);
  expect([first.booked, first.deferred]).toEqual([0, 1]);
  emit({ t: "message.delta", role: "assistant", text: "ok" });
  emit({ t: "usage", source: "reported", inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
  emit({ t: "session.end", status: "ok" });
  await answered;
  await Bun.sleep(0); // the turn's session is closed
  const second = scanUsageLogs(contextFor(), 2_000);
  expect([second.booked, second.deferred, second.skipped["live-session"]]).toEqual([0, 0, 1]);

  const stop = new AbortController();
  const killed = turn("cx-killed", stop.signal);
  expect(scanUsageLogs(contextFor(), 3_000).deferred).toBe(1);
  stop.abort(new Error("timeout"));
  await expect(killed).rejects.toThrow("timeout");
  await Bun.sleep(0);
  expect(scanUsageLogs(contextFor(), 4_000).booked).toBe(1);
  expect(responseIds()).toEqual(["cx-killed-r"]);
});

test("the timer scans every `everyMs`; a daemon that decides nothing (a candidate) has no timer", async () => {
  fixture();
  db.startUsageLogScan(1_000); // the fixture's records are after the cutoff
  const requests: Request[] = [];
  const sc = filingContext(requests);
  Object.assign(sc.cfg, { uplink: { mode: null }, candidate: true });
  expect(startUsageLog(sc, 5)).toBeNull();
  Object.assign(sc.cfg, { candidate: false });
  const timer = startUsageLog(sc, 5)!;
  try {
    for (let i = 0; i < 200 && rows().length < 5; i++) await Bun.sleep(5);
    expect(rows().length).toBe(5);
    expect(requests.length).toBeGreaterThan(0); // the timer's pass files the origins too
  } finally {
    clearInterval(timer);
  }
});

test("a session started under a Workspace and moved outside is the terminal import's in full; one started outside and moved inside is booked in full", () => {
  const ws = join(dir, "repo");
  mkdirSync(ws, { recursive: true });
  db.upsertWorkspace({ path: ws, name: "repo", kind: "repo" });
  const outside = join(dir, "elsewhere");
  // the first record is under the Workspace: the import takes the whole file, both of its responses are its
  writeFile(join(projects, "p", "sess-move.jsonl"), [
    claude({ session: "sess-move", msg: "m1", cwd: ws, entrypoint: "cli", input: 100 }),
    claude({ session: "sess-move", msg: "m2", cwd: outside, entrypoint: "cli", input: 200 }),
  ]);
  // the first record is outside: the import does not take it, so both are booked here (the second is under the Workspace)
  writeFile(join(projects, "p", "sess-in.jsonl"), [
    claude({ session: "sess-in", msg: "n1", cwd: outside, entrypoint: "cli", input: 300 }),
    claude({ session: "sess-in", msg: "n2", cwd: ws, entrypoint: "cli", input: 400 }),
  ]);
  const s = scanUsageLogs(contextFor(), 1_000);
  expect(s.booked).toBe(2);
  expect(s.skipped.history).toBe(2);
  expect(responseIds()).toEqual(["n1", "n2"]);
});

test("a response whose owner is running (a Task's live session, or a running job's folder) is left for the next pass, and the offset does not move", () => {
  const checkout = join(dir, "work", "live");
  mkdirSync(checkout, { recursive: true });
  rawTask("task-live", checkout, "sess-live");
  live.add("task-live");
  const file = join(projects, "p", "sess-live.jsonl");
  writeFile(file, [claude({ session: "sess-live", msg: "l1", cwd: checkout, input: 50, output: 5 })]);
  const first = scanUsageLogs(contextFor(), 1_000);
  expect(first.booked).toBe(0);
  expect(first.deferred).toBe(1);
  expect(db.usageLogFile(file)).toMatchObject({ offset: 0, session: "sess-live", totals: { input: 0 } });
  // the Task ends and writes its own row; the next pass finds that row and books nothing of the session
  live.delete("task-live");
  db.insertLedger({ taskId: "task-live", runner: "claude", model: "claude-opus-5-5", inputTokens: 50, outputTokens: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0.5, billedUsd: 0.5, billing: "console", source: "reported", ts: 2_000, session: "sess-live" });
  const second = scanUsageLogs(contextFor(), 2_000);
  expect(second.booked).toBe(0);
  expect(second.skipped["live-session"]).toBe(1);
  expect(responseIds()).toEqual([]);
  expect(db.usageLogFile(file)!.offset).toBeGreaterThan(0);
});

test("a failing book saves neither the rows nor the offset: a row it inserted before failing is rolled back, and the next pass books the file", () => {
  fixture();
  const failing: typeof bookLoggedResponses = (d, rs, o) => {
    bookLoggedResponses(d, rs.slice(0, 1), o);
    throw new Error("boom");
  };
  const s = scanUsageLogs(contextFor(), 1_000, failing);
  expect(s.booked).toBe(0);
  expect(rows()).toEqual([]);
  expect(db.usageLogFile(join(projects, "p", "sess-b.jsonl"))).toMatchObject({ offset: 0, state: "", totals: { input: 0 } });
  // the same files are booked by a pass that works
  expect(scanUsageLogs(contextFor(), 2_000).booked).toBe(5);
});

test("each origin is filed as a request once: not again by a later pass, after a restart or once its Task is done; another origin adds one", async () => {
  const requests: Request[] = [];
  db.startUsageLogScan(1_000);
  run("s1", "Ab12Cd34");
  await pass(filingContext(requests), 2_000);
  expect(requests.length).toBe(1);
  expect(requests[0]!.auto).toEqual({ what: "ランナーの記録から拾った利用量" });
  expect(requests[0]!.text.split("\n")[0]).toBe("Ledger の数え漏れ: claude sdk-cli /outside/run.*");
  expect(requests[0]!.text).toContain("- 応答: 1\n- トークン: 入力 100 / 出力 7 / キャッシュ読み 0 / キャッシュ書き 0\n- セッションの例: s1");
  expect(filed()).toEqual({ since: 1_000, scannedAt: 2_000, filed: { "claude|sdk-cli|名指せない|/outside/run.*": { at: 2_000, taskId: "task-request-1" } } });

  // the daemon starts again (the same database), and the same kind of start is seen with another random folder
  db.close();
  db = new Db(join(dir, "switchboard.db"));
  run("s2", "Zz98Yy76");
  expect((await pass(filingContext(requests), 3_000)).booked).toBe(1);
  expect(requests.length).toBe(1);

  run("s3", "Qq11Ww22", "sdk-ts");
  await pass(filingContext(requests), 4_000);
  expect(requests.length).toBe(2);

  // the filed request's Task is over: the record alone decides
  rawTask("task-request-1", dir, null);
  db.sqlite.run("UPDATE tasks SET status = 'done' WHERE id = 'task-request-1'");
  run("s4", "Ee33Rr44");
  expect((await pass(filingContext(requests), 5_000)).booked).toBe(1);
  expect(requests.length).toBe(2);
});

test("what a Task's shell started (a folder in its private temporary folder) is booked on the Task and not filed; another origin of the same pass is", async () => {
  rawTask("task-shell", join(dir, "work"), null);
  db.startUsageLogScan(1);
  writeFile(join(projects, "p", "sess-shell.jsonl"), [claude({ session: "sess-shell", msg: "shell-m", input: 100, output: 7, cwd: join(dir, "tmp", "task-shell") })]);
  run("sess-out", "aaaaaa");
  const requests: Request[] = [];
  await pass(filingContext(requests), Date.now());
  expect(rows().find((r) => r.responseId === "shell-m")!.taskId).toBe("task-shell");
  expect(requests.length).toBe(1);
  expect(Object.keys(filed().filed!)).toEqual([expect.stringContaining("名指せない")]);
});

test("the record is saved before the start, and a start that fails is logged once and not tried again", async () => {
  const requests: Request[] = [];
  const atStart: unknown[] = [];
  const sc = filingContext(requests, () => {
    atStart.push(filed().filed?.["claude|sdk-cli|名指せない|/outside/run.*"]);
    throw new Error("no runner");
  });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    db.startUsageLogScan(1_000);
    run("s1", "Ab12Cd34");
    await pass(sc, 2_000);
    run("s2", "Zz98Yy76");
    await pass(sc, 3_000);
    expect(atStart).toEqual([{ at: 2_000 }]);
    expect(requests.length).toBe(1);
    expect(errors.mock.calls).toEqual([["usage-log: the request for claude|sdk-cli|名指せない|/outside/run.* did not start: no runner"]]);
  } finally {
    errors.mockRestore();
  }
});

test("where the request goes upstream no Task is made and the origin is only recorded; writing the cutoff keeps the record", async () => {
  const requests: Request[] = [];
  db.startUsageLogScan(1_000);
  run("s1", "Ab12Cd34");
  await pass(filingContext(requests, () => ({ upstream: { url: null, text: "x" } })), 2_000);
  const record = { "claude|sdk-cli|名指せない|/outside/run.*": { at: 2_000 } };
  expect(filed()).toEqual({ since: 1_000, scannedAt: 2_000, filed: record });
  db.startUsageLogScan(9_000);
  expect(filed()).toEqual({ since: 9_000, scannedAt: 2_000, filed: record });
});

// the sums a record file's row holds, and whether they are all of the file
const summed = (path: string) => {
  const f = db.usageLogFile(path)!;
  return { whole: f.whole, session: f.session, ...f.totals };
};
const ledgerRows = () => db.sqlite.query("SELECT * FROM ledger ORDER BY id").all();
const NOW = Date.parse("2026-12-01T12:00:00.000Z");

test("the sums of a file grow with each read and start over when it shrinks; every response counts, booked or not; the ledger is as the books alone leave it", () => {
  fixture();
  scanUsageLogs(contextFor(), 1_000);
  const b = join(projects, "p", "sess-b.jsonl");
  // one message over three lines is one response; the app's session is summed though nothing of it is booked
  expect(summed(b)).toEqual({ whole: true, session: "sess-b", input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 });
  expect(summed(join(projects, "p", "sess-b", "subagents", "agent-1.jsonl"))).toEqual({ whole: true, session: "sess-b", input: 200, output: 20, cacheRead: 0, cacheWrite: 0 });
  expect(summed(join(projects, "p", "sess-a.jsonl"))).toMatchObject({ whole: true, session: "sess-a", input: 500, output: 5 });
  expect(summed(join(codexSessions, "2026", "12", "01", "rollout-1.jsonl"))).toEqual({ whole: true, session: "cx-1", input: 100, output: 5, cacheRead: 0, cacheWrite: 0 });
  appendFileSync(b, claude({ session: "sess-b", msg: "b2", input: 7, output: 1 }) + "\n");
  scanUsageLogs(contextFor(), 2_000);
  expect(summed(b)).toMatchObject({ whole: true, input: 1007, output: 11 });
  expect(responseIds()).toEqual(["b1", "b2", "bs1", "c1", "cr-1", "cr-2"].sort());
  writeFile(b, [claude({ session: "sess-b", msg: "b3", input: 3, output: 1 })]);
  scanUsageLogs(contextFor(), 3_000);
  expect(summed(b)).toMatchObject({ whole: true, input: 3, output: 1 });
  // the sums change no row: the ledger is the app's one row and the responses booked
  expect(ledgerRows().length).toBe(1 + 7);
});

test("a file read before the sums were kept stays not whole, and so does one with two sessions: neither session is compared", () => {
  const old = join(projects, "p", "sess-old.jsonl");
  writeFile(old, [claude({ session: "sess-old", msg: "o1", input: 5 })]);
  db.startUsageLogScan(1_000);
  scanUsageLogs(contextFor(), 2_000);
  // the row as the migration leaves it: a position, no sums
  db.sqlite.run("UPDATE usage_log_files SET whole = 0, session = NULL, first_ts = NULL, last_ts = NULL, input_tokens = 0, output_tokens = 0, cache_read = 0, cache_write = 0");
  appendFileSync(old, claude({ session: "sess-old", msg: "o2", input: 7 }) + "\n");
  const mixed = join(projects, "p", "sess-mixed.jsonl");
  writeFile(mixed, [claude({ session: "sess-mixed", msg: "x1" }), claude({ session: "sess-other", msg: "x2" })]);
  scanUsageLogs(contextFor(), 3_000);
  expect(summed(old)).toMatchObject({ whole: false, session: "sess-old", input: 7 });
  expect(summed(mixed).whole).toBe(false);
  const got = ledgerSessions(contextFor(), 7, NOW);
  // sess-other has rows but no file of its own name
  expect(got).toMatchObject({ rows: [], skipped: { noRecord: 1, pending: 0, partial: 2 } });
});

test("a session is not compared while its files are left unread, or while the app's row is newer than the last complete pass", () => {
  const file = join(projects, "p", "sess-w.jsonl");
  writeFile(file, [claude({ session: "sess-w", msg: "w1", input: 100 })]);
  db.startUsageLogScan(1_000);
  const live1 = (ts: number) =>
    db.insertLedger({ taskId: UNNAMED_TASK_ID, runner: "claude", model: "claude-opus-5-5", inputTokens: 100, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source: "reported", ts, session: "sess-w" });
  const at = Date.parse(T);
  live1(at);
  scanUsageLogs(contextFor(), at + 1_000);
  expect(ledgerSessions(contextFor(), 7, NOW)).toMatchObject({ compared: 1, differing: 0, rows: [{ session: "sess-w", taskId: null, live: { input: 100 }, log: { input: 100 } }] });

  // a second turn's row, written after the pass
  live1(at + 2_000);
  expect(ledgerSessions(contextFor(), 7, NOW).skipped.pending).toBe(1);

  // the pass after it cannot read the file: the position stays and the size says there is more
  appendFileSync(file, claude({ session: "sess-w", msg: "w2", input: 100 }) + "\n");
  const broken = contextFor();
  broken.adapterMap.get("claude")!.usageLog!.read = () => {
    throw new Error("unreadable");
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(scanUsageLogs(broken, at + 3_000).deferred).toBe(1);
  } finally {
    errors.mockRestore();
  }
  expect(db.usageScannedAt()).toBe(at + 3_000);
  expect(ledgerSessions(contextFor(), 7, NOW)).toMatchObject({ rows: [], skipped: { pending: 1 } });

  // read to its end, it is compared again
  scanUsageLogs(contextFor(), at + 4_000);
  expect(ledgerSessions(contextFor(), 7, NOW)).toMatchObject({ compared: 1, differing: 0 });
});

test("a new file that cannot be read, or not booked, keeps its session out of the comparison, and no other", () => {
  writeFile(join(projects, "p", "sess-ok.jsonl"), [claude({ session: "sess-ok", msg: "ok1", input: 10 })]);
  writeFile(join(projects, "p", "sess-n.jsonl"), [claude({ session: "sess-n", msg: "n1", input: 100 })]);
  writeFile(join(projects, "p", "sess-n", "subagents", "agent-1.jsonl"), [claude({ session: "sess-n", msg: "n2", input: 30, sidechain: true })]);
  db.startUsageLogScan(1_000);
  const at = Date.parse(T);
  // the app's row of sess-n holds both files
  for (const [session, inputTokens] of [["sess-ok", 10], ["sess-n", 130]] as const) db.insertLedger({ taskId: UNNAMED_TASK_ID, runner: "claude", model: "claude-opus-5-5", inputTokens, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source: "reported", ts: at, session });
  const unreadable = contextFor();
  const reader = unreadable.adapterMap.get("claude")!.usageLog!;
  const read = reader.read;
  reader.read = (path, from, state) => {
    if (path.includes("subagents")) throw new Error("unreadable");
    return read(path, from, state);
  };
  const unbooked: typeof bookLoggedResponses = (d, responses, o) => {
    if (responses.some((r) => r.subagent)) throw new Error("boom");
    return bookLoggedResponses(d, responses, o);
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const pass of [() => scanUsageLogs(unreadable, at + 1_000), () => scanUsageLogs(contextFor(), at + 2_000, unbooked)]) {
      expect(pass().deferred).toBe(1);
      expect(ledgerSessions(contextFor(), 7, NOW)).toMatchObject({ compared: 1, differing: 0, rows: [{ session: "sess-ok" }], skipped: { pending: 1 } });
    }
  } finally {
    errors.mockRestore();
  }
  scanUsageLogs(contextFor(), at + 3_000);
  expect(ledgerSessions(contextFor(), 7, NOW)).toMatchObject({ compared: 2, differing: 0 });
});

describe("a file left unread keeps its session from being compared, however it was left", () => {
  const at = Date.parse(T);
  const app = (runner: RunnerId, session: string, inputTokens: number) =>
    db.insertLedger({ taskId: UNNAMED_TASK_ID, runner, model: runner === "claude" ? "claude-opus-5-5" : "gpt-6-luna", inputTokens, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source: "reported", ts: at, session });
  /** A file as last written at the time of its records (the time a session of no known name is told by). */
  const put = (path: string, lines: string[]) => {
    writeFile(path, lines);
    utimesSync(path, at / 1000, at / 1000);
  };
  const meta = (id: string, session: string) => JSON.stringify({ type: "session_meta", timestamp: T, payload: { id, session_id: session, cwd: "/nowhere", originator: "switchboard", source: id === session ? "exec" : { subagent: {} } } });
  const used = (response: string, input: number) => JSON.stringify({ type: "token_usage_record", timestamp: T, payload: { response_id: response, model: "gpt-6-luna", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0 } } });
  /** A pass where the files of these names: cannot be read / fail to be booked / come after the byte budget is spent. */
  const pass = (now: number, how: "unread" | "unbooked" | "cut" | "ok", name = "") => {
    const sc = contextFor();
    for (const a of sc.adapterMap.values()) {
      const reader = a.usageLog!;
      const { files, read } = reader;
      reader.files = (d) => files(d).sort((x, y) => Number(x.path.includes(name)) - Number(y.path.includes(name)));
      reader.read = (path, from, state) => {
        if (how === "unread" && path.includes(name)) throw new Error("unreadable");
        const r = read(path, from, state);
        return how === "cut" ? { ...r, offset: from + 64 * 1024 * 1024 } : r;
      };
    }
    const book: typeof bookLoggedResponses = (d, rs, o) => {
      if (how === "unbooked" && rs.some((r) => r.responseId.startsWith(name))) throw new Error("boom");
      return bookLoggedResponses(d, rs, o);
    };
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      return scanUsageLogs(sc, now, book);
    } finally {
      errors.mockRestore();
    }
  };
  const answer = () => ledgerSessions(contextFor(), 7, NOW);
  let day: string;
  beforeEach(() => {
    db.startUsageLogScan(1_000);
    day = join(codexSessions, "2026", "12", "01");
  });

  test("a new Codex subagent's that cannot be read: its path does not name the parent", () => {
    put(join(day, "rollout-parent.jsonl"), [meta("cx", "cx"), used("r1", 40)]);
    put(join(day, "rollout-child.jsonl"), [meta("cx-child", "cx"), used("r2", 60)]);
    app("codex", "cx", 100);
    expect(pass(at + 1_000, "unread", "child").deferred).toBe(1);
    expect(answer()).toMatchObject({ differing: 0, skipped: { pending: 1 } });
    pass(at + 2_000, "ok");
    expect(answer()).toMatchObject({ compared: 1, differing: 0 });
  });

  // cut, its lines were not seen: the other session active then waits with it
  test.each([["cut", 2], ["unbooked", 1]] as const)("a Codex subagent's read before it had a response, then %s", (how, pending) => {
    const child = join(day, "rollout-child.jsonl");
    put(join(day, "rollout-parent.jsonl"), [meta("cx", "cx"), used("r1", 40)]);
    put(child, [meta("cx-child", "cx")]);
    app("codex", "cx", 100);
    pass(at + 1_000, "ok");
    put(child, [meta("cx-child", "cx"), used("child-r2", 60)]);
    put(join(day, "rollout-other.jsonl"), [meta("other", "other"), used("o1", 1)]);
    app("codex", "other", 1);
    expect(pass(at + 2_000, how, "child").deferred).toBe(1);
    expect(answer()).toMatchObject({ differing: 0, skipped: { pending } });
  });

  test("a file that shrank, or a new one, after the byte budget is spent", () => {
    const file = join(projects, "p", "sess-s.jsonl");
    put(file, [claude({ session: "sess-s", msg: "s1", input: 100 }), claude({ session: "sess-s", msg: "s2", input: 100 })]);
    put(join(projects, "p", "sess-n.jsonl"), [claude({ session: "sess-n", msg: "n1", input: 40 })]);
    app("claude", "sess-s", 100);
    app("claude", "sess-n", 100);
    pass(at + 1_000, "ok");
    expect(answer().differing).toBe(2);
    put(file, [claude({ session: "sess-s", msg: "s1", input: 100 })]);
    put(join(projects, "p", "sess-n", "subagents", "agent-1.jsonl"), [claude({ session: "sess-n", msg: "n2", input: 60, sidechain: true })]);
    put(join(projects, "p", "first.jsonl"), [claude({ session: "first", msg: "f1", input: 1 })]);
    app("claude", "first", 1);
    // "sess-" sorts both after the file that takes the budget
    expect(pass(at + 2_000, "cut", "sess-").deferred).toBe(2);
    expect(answer()).toMatchObject({ differing: 0, skipped: { pending: 2 } });
    pass(at + 3_000, "ok");
    expect(answer()).toMatchObject({ differing: 0, skipped: { pending: 0 } });
  });

  test("a Codex one that shrank and cannot be read: its row still says whose it was, however late it was replaced", () => {
    const parent = join(day, "rollout-parent.jsonl");
    put(parent, [meta("cx", "cx"), used("r1", 40)]);
    put(join(day, "rollout-child.jsonl"), [meta("cx-child", "cx"), used("r2", 60)]);
    app("codex", "cx", 100);
    pass(at + 1_000, "ok");
    expect(answer()).toMatchObject({ compared: 1, differing: 0 });
    put(parent, [meta("cx", "cx")]);
    utimesSync(parent, at / 1000 + 3_600, at / 1000 + 3_600);
    expect(pass(at + 2_000, "unread", "parent").deferred).toBe(1);
    expect(answer()).toMatchObject({ differing: 0, skipped: { pending: 1 } });
  });

  test("a Claude one cut off before its first response holds back its own session only: the path says whose it is", () => {
    put(join(projects, "p", "sess-b.jsonl"), [claude({ session: "sess-b", msg: "b1", input: 40 })]);
    app("claude", "sess-b", 100);
    app("claude", "sess-a", 100);
    const cut = join(projects, "p", "sess-a.jsonl");
    writeFileSync(cut, '{"type":"user"}\n{"type":"assis');
    utimesSync(cut, at / 1000, at / 1000);
    pass(at + 1_000, "ok");
    expect(answer()).toMatchObject({ compared: 1, differing: 1, rows: [{ session: "sess-b" }], skipped: { pending: 1 } });
  });

  test("a failed one whose lines name two sessions is neither's: both wait", () => {
    put(join(projects, "p", "two.jsonl"), [claude({ session: "two", msg: "t1", input: 40 })]);
    put(join(projects, "p", "one.jsonl"), [claude({ session: "one", msg: "mixed-1", input: 1 }), claude({ session: "two", msg: "mixed-2", input: 60 })]);
    app("claude", "two", 100);
    pass(at + 1_000, "unbooked", "mixed");
    expect(answer()).toMatchObject({ differing: 0, skipped: { pending: 1 } });
  });

  test("a running job's new one: its session is not one with no record", () => {
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true });
    put(join(projects, "p", "sess-j.jsonl"), [claude({ session: "sess-j", msg: "j1", cwd: work, input: 100 })]);
    app("claude", "sess-j", 100);
    const jobs = spyOn(db, "listJobs").mockImplementation(() => [{ id: 1, taskId: "t", status: "running", cwd: work, startedAt: 0, endedAt: null }] as never);
    try {
      expect(pass(at + 1_000, "ok").deferred).toBe(1);
      expect(answer().skipped).toMatchObject({ pending: 1, noRecord: 0 });
    } finally {
      jobs.mockRestore();
    }
  });

  test("one whose row cannot be written does not end the pass", () => {
    put(join(projects, "p", "bad.jsonl"), [claude({ session: "bad", msg: "b1", input: 1 })]);
    put(join(day, "rollout-ok.jsonl"), [meta("ok", "ok"), used("r1", 40)]);
    db.sqlite.run("CREATE TRIGGER no_bad BEFORE INSERT ON usage_log_files WHEN NEW.path LIKE '%bad.jsonl' BEGIN SELECT RAISE(ABORT, 'full'); END");
    expect(pass(at + 1_000, "ok")).toMatchObject({ read: 1, deferred: 1 });
  });
});

test("ledgerSessions: the Task's title, a job's mark and the tokens booked from the records come from the ledger; another machine's Task is left out", () => {
  rawTask("task-a", dir, "sess-t");
  rawTask("task-away", dir, "sess-away");
  db.sqlite.run("UPDATE tasks SET machine = 'other' WHERE id = 'task-away'");
  const row = (taskId: string, session: string, source: string) =>
    db.insertLedger({ taskId, runner: "claude", model: "claude-opus-5-5", inputTokens: 10, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source, ts: Date.parse(T), session });
  row("task-a", "sess-t", "job");
  row("task-away", "sess-away", "reported");
  // sess-t's record holds a subagent's response the app's row has not: the terminal subagent is booked from it
  writeFile(join(projects, "p", "sess-t.jsonl"), [claude({ session: "sess-t", msg: "t1", input: 10 })]);
  writeFile(join(projects, "p", "sess-t", "subagents", "agent-1.jsonl"), [claude({ session: "sess-t", msg: "ts1", input: 30, entrypoint: "cli", sidechain: true })]);
  db.startUsageLogScan(1_000);
  scanUsageLogs(contextFor(), Date.parse(T) + 1_000);
  expect(ledgerSessions(contextFor(), 7, NOW)).toEqual({
    rows: [{ runner: "claude", session: "sess-t", taskId: "task-a", title: "task-a", job: true, live: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 }, log: { input: 40, output: 0, cacheRead: 0, cacheWrite: 0 }, pickedTokens: 30, lastTs: Date.parse(T) }],
    compared: 1,
    differing: 1,
    skipped: { noRecord: 0, pending: 0, partial: 0 },
  });
  // a Task still running is not compared
  live.add("task-a");
  expect(ledgerSessions(contextFor(), 7, NOW).skipped.pending).toBe(1);
});

test("a pass that the byte budget cuts short is not a complete one, and the file left unread says there is more", () => {
  const one = join(projects, "p", "sess-1.jsonl");
  const two = join(projects, "p", "sess-2.jsonl");
  writeFile(one, [claude({ session: "sess-1", msg: "f1" })]);
  writeFile(two, [claude({ session: "sess-2", msg: "f2" })]);
  db.startUsageLogScan(1_000);
  scanUsageLogs(contextFor(), 2_000);
  appendFileSync(one, claude({ session: "sess-1", msg: "g1" }) + "\n");
  appendFileSync(two, claude({ session: "sess-2", msg: "g2" }) + "\n");
  // the first file read takes the whole budget
  const sc = contextFor();
  const reader = sc.adapterMap.get("claude")!.usageLog!;
  const read = reader.read;
  reader.read = (path, from, state) => ({ ...read(path, from, state), offset: from + 64 * 1024 * 1024 });
  expect(scanUsageLogs(sc, 3_000).deferred).toBe(1);
  expect(db.usageScannedAt()).toBe(2_000);
  const left = [one, two].map((p) => db.usageLogFile(p)!).filter((f) => f.offset < f.size);
  expect(left.length).toBe(1);
});

// a turn's report as the daemon writes it at the turn's end: a row of the app's, with no response id and the running total
const appRow = (taskId: string, session: string, ts: number, input: number) =>
  db.insertLedger({ taskId, runner: "claude", model: "claude-opus-5-5", inputTokens: input, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source: "reported", ts, session }, { session, inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });
const at = (seconds: number) => new Date(Date.parse(T) + seconds * 1000).toISOString();
const ledgerInput = (session: string) => (db.sqlite.query("SELECT COALESCE(SUM(input_tokens), 0) AS n FROM ledger WHERE session = ?").get(session) as { n: number }).n;

test("a turn the daemon died in is booked at the next start: with the ended turn's and the resumed turn's rows, each response is counted once and no request is filed for it", async () => {
  db.startUsageLogScan(1);
  rawTask("task-cut", join(dir, "work"), "sess-cut");
  const file = join(projects, "p", "sess-cut.jsonl");
  const line = (msg: string, input: number, seconds: number, o: { sidechain?: boolean } = {}) => claude({ session: "sess-cut", msg, input, ts: at(seconds), ...o });
  writeFile(file, [line("ended", 100, 1)]);
  appRow("task-cut", "sess-cut", Date.parse(at(2)), 100);
  appendFileSync(file, line("cut", 20, 3) + "\n");
  writeFile(join(projects, "p", "sess-cut", "subagents", "agent-1.jsonl"), [line("cut-sub", 3, 4, { sidechain: true })]);
  const requests: Request[] = [];
  const sc = filingContext(requests);

  expect(bookCutTurns(sc, ["task-cut"])).toBe(2);
  appendFileSync(file, line("resumed", 7, 10) + "\n");
  appRow("task-cut", "sess-cut", Date.parse(at(11)), 7);
  await pass(sc, Date.parse(at(20)));
  await pass(sc, Date.parse(at(30)));

  expect(ledgerInput("sess-cut")).toBe(100 + 20 + 3 + 7);
  expect(rows().map((r) => [r.responseId, r.taskId]).sort()).toEqual([["cut", "task-cut"], ["cut-sub", "task-cut"]]);
  expect(requests.length).toBe(0);
  // another origin is still filed, once
  run("sess-other", "Ab12Cd34");
  await pass(sc, Date.parse(at(40)));
  await pass(sc, Date.parse(at(50)));
  expect(requests.length).toBe(1);
});

test("a first turn the daemon died in, with no row of the app's yet, is booked once, however often the start's booking and the scan run", async () => {
  db.startUsageLogScan(1);
  rawTask("task-first", join(dir, "work"), "sess-first");
  const file = join(projects, "p", "sess-first.jsonl");
  writeFile(file, [claude({ session: "sess-first", msg: "cut", input: 20, ts: at(1) })]);
  const sc = filingContext([]);

  expect(bookCutTurns(sc, ["task-first"])).toBe(1);
  expect(bookCutTurns(sc, ["task-first"])).toBe(0);
  appendFileSync(file, claude({ session: "sess-first", msg: "resumed", input: 7, ts: at(10) }) + "\n");
  appRow("task-first", "sess-first", Date.parse(at(11)), 7);
  await pass(sc, Date.parse(at(20)));
  await pass(sc, Date.parse(at(30)));

  expect(ledgerInput("sess-first")).toBe(27);
});

test("a cut turn in a record file whose path names no session is found by the session an earlier pass kept", () => {
  db.startUsageLogScan(1);
  rawTask("task-codex", join(dir, "work"), "cx-cut");
  db.sqlite.run("UPDATE tasks SET runner = 'codex' WHERE id = 'task-codex'");
  writeFile(join(codexSessions, "2026", "12", "01", "rollout-cut.jsonl"), [codexMeta("cx-cut", join(dir, "work"), "switchboard"), codexResponse("cx-r", 10)]);
  live.add("task-codex");
  expect(scanUsageLogs(contextFor(), 1_000).deferred).toBe(1);

  expect(bookCutTurns(contextFor(), ["task-codex"])).toBe(1);
  expect(rows().map((r) => [r.responseId, r.taskId])).toEqual([["cx-r", "task-codex"]]);
});

const codexTask = (id: string, session: string) => {
  rawTask(id, join(dir, "work"), session);
  db.sqlite.run("UPDATE tasks SET runner = 'codex' WHERE id = ?", [id]);
};

test("a cut turn in a record file no pass has read, whose path names no session, is found by the session in its records", () => {
  db.startUsageLogScan(1);
  codexTask("task-codex", "cx-cut");
  writeFile(join(codexSessions, "2026", "12", "01", "rollout-new.jsonl"), [codexMeta("cx-cut", join(dir, "work"), "switchboard"), codexResponse("cx-r", 10)]);
  writeFile(join(codexSessions, "2026", "12", "01", "rollout-other.jsonl"), [codexMeta("cx-other", join(dir, "work"), "switchboard"), codexResponse("cx-o", 10)]);

  expect(bookCutTurns(contextFor(), ["task-codex"])).toBe(1);
  expect(rows().map((r) => [r.responseId, r.taskId])).toEqual([["cx-r", "task-codex"]]);
});

// a Codex Task whose first turn ended (its row and its session.end), and whose second was cut after `mid` wrote its row
function codexCut(mid: { input: number; seconds: number; cacheWrite?: number }) {
  db.startUsageLogScan(1);
  codexTask("task-codex", "cx-cut");
  const reported = (input: number, seconds: number, cacheWrite = 0) =>
    db.insertLedger({ taskId: "task-codex", runner: "codex", model: "gpt-6-luna", inputTokens: input, outputTokens: 1, cacheRead: 0, cacheWrite, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source: "reported", ts: Date.parse(at(seconds)), session: "cx-cut" });
  reported(100, 2);
  db.sqlite.query("INSERT INTO events (task_id, seq, ts, json) VALUES ('task-codex', 1, ?, ?)").run(Date.parse(at(2)), JSON.stringify({ t: "session.end", status: "ok", summary: "" }));
  reported(mid.input, mid.seconds, mid.cacheWrite);
}
const rollout = (name: string, source: unknown, lines: string[]) =>
  writeFile(join(codexSessions, "2026", "12", "01", `rollout-${name}.jsonl`), [JSON.stringify({ type: "session_meta", timestamp: T, payload: { session_id: "cx-cut", cwd: join(dir, "work"), originator: "switchboard", source } }), ...lines]);

test("a row a subagent's end wrote inside the cut turn holds that subagent's responses only: not the parent's before it, nor a sibling's", () => {
  codexCut({ input: 3, seconds: 6 });
  rollout("parent", "exec", [codexResponse("ended", 100, at(1)), codexResponse("before", 20, at(4)), codexResponse("after", 7, at(7))]);
  rollout("sub", { subagent: {} }, [codexResponse("sub", 3, at(5))]);
  rollout("sibling", { subagent: {} }, [codexResponse("sibling", 40, at(5))]);

  expect(bookCutTurns(contextFor(), abortOrphanedTasks(db))).toBe(3);
  expect(responseIds()).toEqual(["after", "before", "sibling"]);
  expect(ledgerInput("cx-cut")).toBe(100 + 20 + 3 + 7 + 40);
});

test("a record file of another session that cannot be read does not keep a cut turn out", () => {
  codexCut({ input: 3, seconds: 6 });
  rollout("mine", "exec", [codexResponse("mine", 20, at(4))]);
  const locked = join(codexSessions, "2026", "12", "01", "rollout-locked.jsonl");
  writeFile(locked, [codexMeta("cx-other", join(dir, "work"), "switchboard"), codexResponse("theirs", 1)]);
  chmodSync(locked, 0);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(bookCutTurns(contextFor(), ["task-codex"])).toBe(1);
    expect(responseIds()).toEqual(["mine"]);
    expect(errors.mock.calls.length).toBe(1);
  } finally {
    errors.mockRestore();
    chmodSync(locked, 0o600);
  }
});

// one Claude session of the Task "task-s": record lines, the runner's saved total, and a `result`'s running total
const S = "sess-s";
const sessionFile = () => join(projects, "p", `${S}.jsonl`);
const line = (msg: string, input: number, seconds: number, entrypoint?: string) => claude({ session: S, msg, input, cwd: join(dir, "work"), entrypoint, ts: at(seconds) });
const savedLine = (input: number, costUSD = 0) => JSON.stringify({ type: "cost-state", modelUsage: { "claude-opus-5-5": { inputTokens: input, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD } } });
const append = (...lines: string[]) => appendFileSync(sessionFile(), lines.join("\n") + "\n");
// what the daemon keeps of the runner's process that reports: a killed or resumed runner is a new one
let running: RunningTotals;
const restart = () => (running = { last: new Map() });
const daemonStarted = (seconds: number) => {
  restart();
  db.sqlite.query("INSERT INTO daemon_runs (started_at) VALUES (?)").run(Date.parse(at(seconds)));
};
const report = (input: number, seconds: number, model = "claude-opus-5-5", costUsd = 0) =>
  bookRunningTotal(db, PRICING, readBuiltinModel, db.getTask("task-s")!, { t: "usage", source: "reported", model, inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd, cumulative: true }, Date.parse(at(seconds)), "console", running, (t) => (running.saved ??= { usage: savedTotalOf(contextFor(), t) }).usage);
const importTerminal = () => new HistoryImporter(db, { projectsDir: projects, pollMs: 0 }).scan();
// a terminal's response as the import reads a turn's end from it
const terminal = (msg: string, input: number, seconds: number) => {
  const rec = JSON.parse(line(msg, input, seconds, "cli"));
  return JSON.stringify({ ...rec, message: { ...rec.message, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } });
};
const terminalEnd = (seconds: number) => JSON.stringify({ type: "system", subtype: "turn_duration", sessionId: S, timestamp: at(seconds), cwd: join(dir, "work"), entrypoint: "cli", durationMs: 1000 });
function claudeTask() {
  db.startUsageLogScan(1);
  rawTask("task-s", join(dir, "work"), S);
  restart();
}

test.each([["saved its total before the next start", true], ["still ran at the next start, and saved its total after it", false]] as const)("a cut turn whose runner %s is counted once, before a resume and after it", async (_how, early) => {
  claudeTask();
  writeFile(sessionFile(), [line("ended", 100, 1)]);
  report(100, 2);
  append(line("unreported", 20, 3));
  if (early) append(savedLine(120));
  daemonStarted(5);
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  if (!early) append(savedLine(120));
  await pass(filingContext([]), Date.parse(at(8)));
  expect(ledgerInput(S)).toBe(120); // never resumed: counted all the same

  append(line("resumed", 7, 10));
  expect(report(127, 11)).toBe(true); // the resume goes on from the saved total
  append(line("next", 3, 12));
  expect(report(130, 13)).toBe(true); // the same process: from its own last report
  expect(ledgerInput(S)).toBe(130);
});

test("a killed turn's runner saved nothing: the resumed report grows from the older saved total, though it is above the last reported one", () => {
  claudeTask();
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2);
  append(savedLine(100), line("second", 5, 3));
  report(105, 4);
  append(line("killed", 20, 5));
  daemonStarted(6);
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  append(line("resumed", 30, 10));
  report(130, 11); // 100 saved + 30: neither "second" nor "killed" is in it
  expect(ledgerInput(S)).toBe(100 + 5 + 20 + 30);
});

test("a runner killed before it ever saved a total: the resumed report grew from 0; where the record cannot be read, the last reported total stays the start", () => {
  claudeTask();
  writeFile(sessionFile(), [line("ended", 100, 1)]);
  report(100, 2);
  append(line("killed", 20, 3));
  daemonStarted(5);
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  append(line("resumed", 130, 10));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  chmodSync(sessionFile(), 0);
  try {
    db.sqlite.run("SAVEPOINT unread");
    report(130, 11);
    expect(ledgerInput(S)).toBe(100 + 20 + 30);
    db.sqlite.run("ROLLBACK TO unread");
    db.sqlite.run("RELEASE unread");
  } finally {
    errors.mockRestore();
    chmodSync(sessionFile(), 0o600);
  }
  restart(); // the rolled-back report never happened
  report(130, 11);
  expect(ledgerInput(S)).toBe(100 + 20 + 130);
  expect(savedTotalOf(contextFor(), db.getTask("task-s")!)).toEqual([]);
  rmSync(sessionFile());
  expect(savedTotalOf(contextFor(), db.getTask("task-s")!)).toBeUndefined(); // no record: not known
});

// no turn is cut: the runner is killed between two turns, and the resumed one goes on from the total it last saved
test.each([
  ["saved before its last report: the resumed report is above it", 100, 105, 130, 100 + 5 + 30],
  ["never saved: the resumed report is above the last one", null, null, 130, 100 + 130],
  ["saved before its last report: the resumed report is below it", 100, 150, 130, 100 + 50 + 30],
  ["saved after its last report, with what it used in between", 120, null, 127, 127],
] as const)("a runner killed after its turn ended, having %s", (_how, saved, second, resumed, total) => {
  claudeTask();
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2);
  if (saved !== null) append(savedLine(saved));
  if (second !== null) report(second, 3);
  restart();
  report(resumed, 10);
  expect(ledgerInput(S)).toBe(total);
});

test("a saved cost below the reported one by its rounding only does not book the total again", () => {
  const model = "claude-opus-5-5";
  claudeTask();
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2, model, 0.1 + 0.2);
  append(savedLine(100, 0.3));
  restart();
  expect(report(100, 10, model, 0.3)).toBe(false);
  expect(report(110, 11, model, 0.35)).toBe(true);
  expect(ledgerInput(S)).toBe(110);
  expect(db.sqlite.query<{ usd: number }, []>("SELECT SUM(cost_usd) AS usd FROM ledger").get()!.usd).toBeCloseTo(0.35, 9);
});

test("a report whose row could not be written is not the start of the process's next one", () => {
  claudeTask();
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2);
  const insert = spyOn(db, "insertLedger").mockImplementationOnce(() => {
    throw new Error("disk full");
  });
  try {
    expect(() => report(150, 3)).toThrow("disk full");
  } finally {
    insert.mockRestore();
  }
  report(180, 4);
  expect(ledgerInput(S)).toBe(180);
});

test("a model that did not grow in a resumed process's first report grows from that report in the next one", () => {
  const other = "claude-haiku-5-5";
  const counts = (input: number) => ({ inputTokens: input, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
  claudeTask();
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2);
  report(40, 2, other);
  append(JSON.stringify({ type: "cost-state", modelUsage: { "claude-opus-5-5": counts(100), [other]: counts(40) } }));
  report(105, 3);
  report(50, 3, other);
  restart();
  report(130, 10);
  expect(report(40, 10, other)).toBe(false);
  report(135, 11);
  report(45, 11, other);
  expect(ledgerInput(S)).toBe(100 + 5 + 30 + 5 + (40 + 10 + 5));
});

test("a resumed runner whose record cannot be read grows from its last reported total", () => {
  claudeTask();
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2);
  append(savedLine(100));
  report(105, 3);
  restart();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  chmodSync(sessionFile(), 0);
  try {
    report(130, 10);
    expect(ledgerInput(S)).toBe(130);
  } finally {
    errors.mockRestore();
    chmodSync(sessionFile(), 0o600);
  }
});

test("a reply to a done Task whose runner was killed: the daemon's new process grows from the saved total, and its next report from its own last one", async () => {
  claudeTask();
  mkdirSync(join(dir, "work"));
  db.updateTask("task-s", { status: "done" });
  writeFile(sessionFile(), [line("first", 100, 1)]);
  report(100, 2);
  append(savedLine(100));
  report(105, 3);
  const total = (input: number): AgentEvent => ({ t: "usage", source: "reported", model: "claude-opus-5-5", inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, cumulative: true });
  const resumed: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: S, cwd: dir }, total(130), total(133), { t: "session.end", status: "ok", summary: "" }];
  const cfg = loadConfig({ SWITCHBOARD_HOME: dir, SWITCHBOARD_PORT: "0", ...NO_HISTORY, SWITCHBOARD_CLAUDE_PROJECTS: projects, SWITCHBOARD_CODEX_HOME: join(dir, "codex") });
  const adapter = { ...fakeAdapter(resumed, { hasSession: () => true }), usageLog: createClaudeAdapter().usageLog! };
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const server = await startServer(cfg, [adapter], { port: 0 });
    try {
      const sent = await fetch(`http://127.0.0.1:${server.server.port}/api/tasks/task-s/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "続けて" }) });
      expect(sent.status).toBe(200);
      await waitFor(async () => db.getTask("task-s")!.status === "done" && ledgerInput(S) !== 105);
      expect(ledgerInput(S)).toBe(100 + 5 + 30 + 3);
    } finally {
      await server.stop();
    }
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
});

test("a turn cut again after its runner saved a total that holds the turn booked before is booked alone", () => {
  claudeTask();
  writeFile(sessionFile(), [line("ended", 100, 1)]);
  report(100, 2);
  append(line("turn1", 20, 3));
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  append(savedLine(120), line("turn2", 5, 30));
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  expect(ledgerInput(S)).toBe(125);
});

test("what a terminal resume used stays the import's, and hides no killed turn before it", () => {
  claudeTask();
  writeFile(sessionFile(), [line("ended", 100, 1)]);
  report(100, 2);
  append(line("killed", 5, 10), terminal("terminal", 20, 20), terminalEnd(21), savedLine(120));
  importTerminal();
  expect(ledgerInput(S)).toBe(120);
  expect(db.lastReply("task-s")).not.toBeNull(); // the import wrote the terminal turn's end
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  expect(responseIds()).toEqual(["killed"]);
});

test("an imported terminal session with no total of the app's yet: only the cut turn is booked, and the next report grows from the terminal's total", () => {
  claudeTask();
  writeFile(sessionFile(), [terminal("terminal", 100, 1), terminalEnd(2), savedLine(100)]);
  importTerminal();
  append(line("cut", 5, 30));
  expect(bookCutTurns(contextFor(), ["task-s"])).toBe(1);
  expect(ledgerInput(S)).toBe(105);
  daemonStarted(31);
  report(107, 41);
  expect(ledgerInput(S)).toBe(112);
});

test("a subagent's row is found with cache writes, and after a response no row holds", () => {
  codexCut({ input: 10, seconds: 6, cacheWrite: 4 });
  const written = JSON.stringify({ type: "token_usage_record", timestamp: at(5), payload: { response_id: "reported", model: "gpt-6-luna", usage: { input_tokens: 10, cache_write_input_tokens: 4, output_tokens: 1 } } });
  rollout("sub", { subagent: {} }, [codexResponse("cut-before", 8, at(3)), written]);
  expect(bookCutTurns(contextFor(), ["task-codex"])).toBe(1);
  expect(responseIds()).toEqual(["cut-before"]);
});

test("a subagent's row is not taken for a response of the same size that an earlier start booked", () => {
  codexCut({ input: 3, seconds: 3 });
  rollout("sub", { subagent: {} }, [codexResponse("cut", 10, at(4))]);
  expect(bookCutTurns(contextFor(), ["task-codex"])).toBe(1);
  // the resumed turn's subagent goes on in the same file, and its end is reported
  rollout("sub", { subagent: {} }, [codexResponse("cut", 10, at(4)), codexResponse("reported", 10, at(8))]);
  db.insertLedger({ taskId: "task-codex", runner: "codex", model: "gpt-6-luna", inputTokens: 10, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0, billedUsd: 0, billing: "console", source: "reported", ts: Date.parse(at(9)), session: "cx-cut" });
  expect(bookCutTurns(contextFor(), ["task-codex"])).toBe(0);
  expect(responseIds()).toEqual(["cut"]);
});

test("a Task whose record cannot be read does not keep the next Task's cut turn out", () => {
  db.startUsageLogScan(1);
  rawTask("task-locked", join(dir, "work"), "sess-locked");
  rawTask("task-next", join(dir, "work"), "sess-next");
  const locked = join(projects, "p", "sess-locked.jsonl");
  writeFile(locked, [claude({ session: "sess-locked", msg: "locked", ts: at(1) })]);
  writeFile(join(projects, "p", "sess-next.jsonl"), [claude({ session: "sess-next", msg: "next", ts: at(1) })]);
  chmodSync(locked, 0);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(bookCutTurns(contextFor(), ["task-locked", "task-next"])).toBe(1);
    expect(responseIds()).toEqual(["next"]);
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining("task-locked")]);
  } finally {
    errors.mockRestore();
    chmodSync(locked, 0o600);
  }
});

test("a daemon start books the cut turn of a Task it finds left running, before anything resumes it", async () => {
  db.startUsageLogScan(1);
  rawTask("task-orphan", dir, "sess-orphan");
  writeFile(join(projects, "p", "sess-orphan.jsonl"), [claude({ session: "sess-orphan", msg: "orphan-r", input: 20, cwd: dir, ts: at(1) }), savedLine(20)]);
  const starts: unknown[] = [];
  // the resumed turn's report: the runner's total goes on from the 20 it saved
  const resumed: AgentEvent[] = [
    { t: "session.start", runner: "claude", runnerSessionId: "sess-orphan", cwd: dir },
    { t: "usage", source: "reported", model: "claude-opus-5-5", inputTokens: 27, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, cumulative: true },
    // a model that did not grow writes no row, and does not read the record again
    { t: "usage", source: "reported", model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, cumulative: true },
    { t: "usage", source: "reported", model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, cumulative: true },
    { t: "session.end", status: "ok", summary: "" },
  ];
  const cfg = loadConfig({ SWITCHBOARD_HOME: dir, SWITCHBOARD_PORT: "0", ...NO_HISTORY, SWITCHBOARD_CLAUDE_PROJECTS: projects, SWITCHBOARD_CODEX_HOME: join(dir, "codex") });
  const usageLog = createClaudeAdapter().usageLog!;
  // what another connection sees of the Task while the records are read: the abort is not committed before the booking is
  const seen: string[] = [];
  const files: typeof usageLog.files = (d) => {
    seen.push(db.getTask("task-orphan")!.status);
    return usageLog.files(d);
  };
  const adapter = { ...fakeAdapter(resumed, { starts: starts as never[], hasSession: () => true }), usageLog: { ...usageLog, files } };
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const server = await startServer(cfg, [adapter], { port: 0 });
    try {
      expect(rows().map((r) => [r.responseId, r.taskId])).toEqual([["orphan-r", "task-orphan"]]);
      expect(starts).toEqual([]);
      expect(seen[0]).toBe("running");
      expect(db.getTask("task-orphan")!.status).toBe("aborted");
      const listed = seen.length;
      const sent = await fetch(`http://127.0.0.1:${server.server.port}/api/tasks/task-orphan/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "続けて" }) });
      expect(sent.status).toBe(200);
      await waitFor(async () => db.getTask("task-orphan")!.status === "done");
      expect(ledgerInput("sess-orphan")).toBe(27);
      expect(seen.length - listed).toBe(1);
    } finally {
      await server.stop();
    }
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
});

test("a Task cut before its runner's first event gets its cut turn, not another Task working in the same folder", async () => {
  db.startUsageLogScan(1);
  const work = join(dir, "work");
  mkdirSync(work);
  const claudeAdapter = createClaudeAdapter();
  const given: (string | undefined)[] = [];
  // the runner as far as its id goes: it takes the one it is given (as the real adapter says it does), else chooses one
  const adapter: RunnerAdapter = {
    id: "claude",
    takesSessionId: claudeAdapter.takesSessionId,
    async detect() {
      return { available: true };
    },
    start(o) {
      given.push(o.sessionId);
      let exit!: (code: null) => void;
      const exited = new Promise<null>((r) => (exit = r));
      return { send: () => undefined, respondPermission: () => undefined, abort: async () => exit(null), close: async () => exit(null), exited };
    },
  };
  const tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 0 });
  const cut = tasks.create({ cwd: work, title: "切れる", prompt: "p", runner: "claude" });
  const other = tasks.create({ cwd: work, title: "同じフォルダ", prompt: "p", runner: "claude" });
  const [cutSession, otherSession] = [given[0] ?? "chosen-by-the-runner-1", given[1] ?? "chosen-by-the-runner-2"];
  db.updateTask(other.id, { runnerSessionId: otherSession }); // the other one's first event had arrived
  writeFile(join(projects, "p", `${cutSession}.jsonl`), [claude({ session: cutSession, msg: "cut-r", input: 20, cwd: work, ts: new Date().toISOString() })]);

  // the next daemon
  const closed = abortOrphanedTasks(db);
  // the other one goes on after the restart: the folder rule picks it for a response it cannot name
  db.updateTask(other.id, { updatedAt: Date.now() + 60_000 });
  bookCutTurns(contextFor(), closed);
  scanUsageLogs(contextFor(), Date.now());
  expect(rows().map((r) => [r.responseId, r.taskId, r.session])).toEqual([["cut-r", cut.id, cutSession]]);
  await tasks.shutdown();
});
