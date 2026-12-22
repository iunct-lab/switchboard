// The usage-log scan without a server: the real readers of the two runners over fixture record files, a Db, and a context
// made by hand (only the fields the scan reads). No daemon, no port, no runner.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClaudeAdapter } from "@switchboard/adapter-claude";
import { createCodexAdapter } from "@switchboard/adapter-codex";
import type { AgentEvent, LoggedResponse, RunnerAdapter, RunnerId } from "@switchboard/protocol";
import { PricingTable, UNNAMED_TASK_ID } from "@switchboard/protocol";
import { Db } from "../db.ts";
import { HistoryImporter } from "../history.ts";
import { readBuiltinModel } from "../model-id.ts";
import { runSuggestionTurn } from "../suggest-llm.ts";
import { bookLoggedResponses } from "../usage-log.ts";
import { scanUsageLogs, startUsageLog, type UsageLogScanDeps } from "./usage-log.ts";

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
  const sc = contextFor();
  Object.assign(sc.cfg, { uplink: { mode: null }, candidate: true });
  expect(startUsageLog(sc, 5)).toBeNull();
  Object.assign(sc.cfg, { candidate: false });
  const timer = startUsageLog(sc, 5)!;
  try {
    for (let i = 0; i < 200 && rows().length < 5; i++) await Bun.sleep(5);
    expect(rows().length).toBe(5);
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
  expect(db.usageLogFile(file)).toBeNull();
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
  expect(db.usageLogFile(join(projects, "p", "sess-b.jsonl"))).toBeNull();
  // the same files are booked by a pass that works
  expect(scanUsageLogs(contextFor(), 2_000).booked).toBe(5);
});
