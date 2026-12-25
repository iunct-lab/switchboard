import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggedResponse, RunnerId } from "@switchboard/protocol";
import { APP_JOB_TASK, PricingTable, UNNAMED_TASK_ID } from "@switchboard/protocol";
import { Db } from "./db.ts";
import type { LedgerSessionRows, LoggedSessionTotals } from "./db/usage-log.ts";
import { attributeCwd, attributionContext, bookLoggedResponses, compareSessions, type AttributionContext, type CompareOptions } from "./usage-log.ts";
import { readBuiltinModel } from "./model-id.ts";

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-usage-log-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const folder = (...parts: string[]) => {
  const p = join(dir, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};

// a Task row as the tests need it: its folder, runner session, and the time it was made and last moved
function task(o: { id: string; cwd: string; runner?: RunnerId; session?: string | null; createdAt?: number; updatedAt?: number; workspaceId?: string | null }) {
  db.sqlite
    .query(
      "INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, runner_session_id, status_at, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, ?4, '[]', 'done', ?5, 1, ?6, ?7)",
    )
    .run(o.id, o.workspaceId ?? null, o.runner ?? "claude", o.cwd, o.session ?? null, o.createdAt ?? 1, o.updatedAt ?? 1);
}

const response = (o: Partial<LoggedResponse> = {}): LoggedResponse => ({
  runner: "claude",
  session: "s-other",
  responseId: `msg_${Math.random().toString(36).slice(2)}`,
  ts: 5_000,
  model: "claude-opus-5-5",
  cwd: null,
  entrypoint: "sdk-cli",
  interactive: false,
  subagent: false,
  usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 },
  ...o,
});

// the price of 1M input tokens of claude-opus-5-5 is $5; billed under the console login
const PRICING = PricingTable.parse({ version: 1, billing: {}, models: { "claude-opus-5-5": { input: 5, output: 25 } }, aliases: {} });
const book = (rs: LoggedResponse[], ctx: AttributionContext, since = 0) =>
  bookLoggedResponses(db, rs, { since, ctx, pricing: PRICING, readModel: readBuiltinModel, loginKind: () => "console" });
const rows = () => db.sqlite.query("SELECT task_id AS taskId, runner, session, response_id AS responseId, model, cost_usd AS costUsd, source, ts, billing FROM ledger ORDER BY id").all() as Array<{ taskId: string; runner: string; session: string; responseId: string | null; model: string; costUsd: number; source: string; ts: number; billing: string }>;

test("attributeCwd: a session of a Task's runner session names that Task; a folder names the Task whose folder it is in (the longest), else unnamed", () => {
  const a = folder("work", "a");
  const b = folder("work", "b");
  const bn = folder("work", "b", "nested");
  task({ id: "task-a", cwd: a, session: "sess-a" });
  task({ id: "task-b", cwd: b });
  task({ id: "task-c", cwd: bn });
  const ctx = attributionContext(db, dir);
  const at = (o: Partial<LoggedResponse>) => attributeCwd({ runner: "claude", session: "x", cwd: null, ts: 5_000, ...o }, ctx);
  // the session wins over the folder
  expect(at({ session: "sess-a", cwd: b })).toBe("task-a");
  // inside a Task's folder
  expect(at({ cwd: join(a, "src") })).toBe("task-a");
  // the longest folder wins
  expect(at({ cwd: join(bn, "deep") })).toBe("task-c");
  expect(at({ cwd: join(b, "x") })).toBe("task-b");
  // a path that only starts with a Task's folder's name is not inside it
  expect(at({ cwd: `${b}-other` })).toBe(UNNAMED_TASK_ID);
  // nowhere, or no folder at all
  expect(at({ cwd: "/nowhere" })).toBe(UNNAMED_TASK_ID);
  expect(at({ cwd: null })).toBe(UNNAMED_TASK_ID);
  // another runner's session is not this Task's
  expect(at({ runner: "codex", session: "sess-a", cwd: null })).toBe(UNNAMED_TASK_ID);
});

test("attributeCwd: a folder in a Task's private temporary folder names that Task, gone or not; a name that is no Task's is unnamed; a running job's checkout comes first", () => {
  task({ id: "task-shell", cwd: folder("work", "shell") });
  task({ id: "task-asker", cwd: folder("work", "asker") });
  const tmp = join(dir, "tmp");
  const checkout = folder("tmp", "task-shell", "checkout");
  const job = db.insertJob({ kind: "outline", taskId: "task-asker", pr: 0, runner: "claude", cwd: checkout, startedAt: 1_000, repo: "", head: null, as: null, kinds: [] });
  db.finishJob(job.id, { status: "fail", exitCode: 1, summary: "killed", endedAt: 2_000 });
  const ctx = attributionContext(db, dir);
  const at = (cwd: string, ts = 5_000) => attributeCwd({ runner: "claude", session: "x", cwd, ts }, ctx);
  expect(at(join(tmp, "task-shell"))).toBe("task-shell");
  // folders that were never made
  expect(at(join(tmp, "task-shell", "gone", "deeper"))).toBe("task-shell");
  expect(at(join(tmp, "task-gone", "x"))).toBe(UNNAMED_TASK_ID);
  expect(at(tmp)).toBe(UNNAMED_TASK_ID);
  expect(at(join(tmp, "task-shell-other"))).toBe(UNNAMED_TASK_ID);
  expect(at(checkout, 1_500)).toBe("task-asker");
});

test("attributeCwd: among Tasks of the same folder, the one the response's time falls in; else the last one that moved before it", () => {
  const shared = folder("work", "shared");
  task({ id: "old", cwd: shared, createdAt: 100, updatedAt: 200 });
  task({ id: "new", cwd: shared, createdAt: 300, updatedAt: 400 });
  const ctx = attributionContext(db, dir);
  const at = (ts: number) => attributeCwd({ runner: "claude", session: "x", cwd: shared, ts }, ctx);
  expect(at(150)).toBe("old");
  expect(at(350)).toBe("new");
  // after both, and before both: the last that moved before the time; before any: unnamed
  expect(at(900)).toBe("new");
  expect(at(50)).toBe(UNNAMED_TASK_ID);
});

test("attributeCwd: a response in a job's folder or checkout, while the job ran, names the job's Task", () => {
  const jobs = join(dir, "jobs");
  const checkout = folder("checkouts", "outline");
  task({ id: "task-outline", cwd: folder("main-repo") });
  const job = db.insertJob({ kind: "outline", taskId: "task-outline", pr: 0, runner: "claude", cwd: checkout, startedAt: 1_000, repo: "", head: null, as: null, kinds: [] });
  db.finishJob(job.id, { status: "fail", exitCode: 1, summary: "killed", endedAt: 2_000 });
  const ctx = attributionContext(db, dir);
  const at = (cwd: string, ts: number) => attributeCwd({ runner: "claude", session: "x", cwd, ts }, ctx);
  expect(at(join(checkout, "sub"), 1_500)).toBe("task-outline");
  expect(at(join(jobs, String(job.id), "tmp"), 1_500)).toBe("task-outline");
  // the same folder after the job ended: not the job's any more
  expect(at(checkout, 2_500)).toBe(UNNAMED_TASK_ID);
});

test("bookLoggedResponses: a response before the cutoff is not booked, one at the cutoff is", () => {
  task({ id: "task-a", cwd: folder("work", "a") });
  const ctx = attributionContext(db, dir);
  const cwd = join(dir, "work", "a");
  const r = book([response({ cwd, ts: 999, responseId: "before" }), response({ cwd, ts: 1000, responseId: "at" })], ctx, 1000);
  expect(r).toEqual({ booked: 1, skipped: { "before-since": 1, "live-session": 0, already: 0, history: 0 } });
  expect(rows().map((x) => x.responseId)).toEqual(["at"]);
});

test("bookLoggedResponses: the same response twice is one row; a session with a row the app wrote is left out, but an interactive subagent response is booked", () => {
  task({ id: "task-a", cwd: folder("work", "a") });
  const ctx = attributionContext(db, dir);
  const cwd = join(dir, "work", "a");
  db.insertLedger({ taskId: "task-a", runner: "claude", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 1, billing: "console", source: "reported", ts: 5_000, session: "live-s" });
  const r1 = book([response({ cwd, responseId: "m1" }), response({ cwd, responseId: "m1", usage: { inputTokens: 9, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 } })], ctx);
  expect(r1.booked).toBe(1);
  expect(r1.skipped.already).toBe(1);
  expect(rows().find((x) => x.responseId === "m1")!.costUsd).toBe(5);
  // a response of a session the app wrote is left out; an interactive subagent's of it is booked (the terminal import reads one level only)
  const r2 = book([response({ session: "live-s", cwd, responseId: "live-1" }), response({ session: "live-s", cwd, responseId: "sub-1", interactive: true, subagent: true })], ctx);
  expect(r2).toEqual({ booked: 1, skipped: { "before-since": 0, "live-session": 1, already: 0, history: 0 } });
  expect(rows().map((x) => x.responseId)).toEqual([null, "m1", "sub-1"]);
});

test("bookLoggedResponses: a person's terminal response under a Workspace is the terminal import's, not this one's", () => {
  const ws = folder("repo");
  db.upsertWorkspace({ path: ws, name: "repo", kind: "repo" });
  task({ id: "task-a", cwd: ws });
  const ctx = attributionContext(db, dir);
  const r = book([response({ cwd: ws, interactive: true, responseId: "term" }), response({ cwd: ws, interactive: false, responseId: "host" })], ctx);
  expect(r).toEqual({ booked: 1, skipped: { "before-since": 0, "live-session": 0, already: 0, history: 1 } });
  expect(rows().map((x) => x.responseId)).toEqual(["host"]);
});

test("bookLoggedResponses: each response is booked under the Task it belongs to, unnamed ones as UNNAMED_TASK_ID; the price and billing are the ledger's own", () => {
  task({ id: "task-a", cwd: folder("work", "a") });
  const ctx = attributionContext(db, dir);
  book(
    [
      response({ session: "sess-x", cwd: join(dir, "work", "a", "x"), responseId: "in-a", ts: 6_000 }),
      response({ session: "sess-x", cwd: "/nowhere", responseId: "nowhere", ts: 7_000, model: "zz-unpriced" }),
    ],
    ctx,
  );
  expect(rows()).toEqual([
    { taskId: "task-a", runner: "claude", session: "sess-x", responseId: "in-a", model: "claude-opus-5-5", costUsd: 5, source: "log", ts: 6_000, billing: "console" },
    { taskId: UNNAMED_TASK_ID, runner: "claude", session: "sess-x", responseId: "nowhere", model: "zz-unpriced", costUsd: 0, source: "unpriced", ts: 7_000, billing: "console" },
  ]);
});

test("bookLoggedResponses: it only inserts: a row written before is not changed", () => {
  task({ id: "task-a", cwd: folder("work", "a") });
  db.insertLedger({ taskId: "task-a", runner: "claude", model: "claude-opus-5-5", inputTokens: 7, outputTokens: 7, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 0.5, billedUsd: 0.5, billing: "console", source: "reported", ts: 5_000, session: "live-s" });
  const before = rows();
  book([response({ session: "live-s", cwd: join(dir, "work", "a"), responseId: "x" })], attributionContext(db, dir));
  expect(rows().slice(0, 1)).toEqual(before);
});

const rawTask = (id: string, cwd: string, updatedAt: number, machine: string | null = null) =>
  db.sqlite
    .query("INSERT INTO tasks (id, title, runner, cwd, scope, status, status_at, created_at, updated_at, machine) VALUES (?1, ?1, 'claude', ?2, '[]', 'done', 1, 1, ?3, ?4)")
    .run(id, cwd, updatedAt, machine);

test("a Codex terminal response under a Workspace is booked: the terminal import reads Claude Code's records only", () => {
  const ws = folder("codex-ws");
  db.upsertWorkspace({ path: ws, name: "codex-ws", kind: "repo" });
  const r: LoggedResponse = {
    runner: "codex", session: "s-codex-tui", responseId: "resp_tui_1", ts: 5_000, model: "gpt-6-luna", cwd: ws,
    entrypoint: "codex-tui", interactive: true, subagent: false,
    usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 },
  };
  const out = bookLoggedResponses(db, [r], { since: 0, ctx: attributionContext(db, dir), pricing: PricingTable.parse({ version: 1, billing: {}, models: {}, aliases: {} }), readModel: readBuiltinModel, loginKind: () => undefined });
  expect(out.booked).toBe(1);
  expect(out.skipped.history).toBe(0);
});

test("a job asked by no Task (the app's own tag CI) names no Task: the response is unnamed", () => {
  const repo = folder("tag-ci-repo");
  db.insertJob({ kind: "tag-ci", taskId: APP_JOB_TASK, pr: 0, runner: null, cwd: repo, startedAt: 1_000, repo: "", head: "abc", as: null, kinds: [] });
  expect(attributeCwd({ runner: "claude", session: "x", cwd: repo, ts: 2_000 }, attributionContext(db, dir))).toBe(UNNAMED_TASK_ID);
});

test("a response on this machine is not attributed to a work machine's Task with the same folder", () => {
  const repo = folder("shared-path");
  rawTask("local", repo, 100);
  rawTask("remote", repo, 200, "pc1");
  expect(attributeCwd({ runner: "claude", session: "x", cwd: repo, ts: 300 }, attributionContext(db, dir))).toBe("local");
});

// the two sides of one session, as the queries of db/usage-log.ts give them: the app's rows and the records' totals
const tokens = (input: number, output = 0, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const liveSide = (session: string, o: Partial<LedgerSessionRows> = {}): LedgerSessionRows => ({ runner: "claude", session, taskId: "t", title: "T", job: false, live: tokens(10, 2, 3, 4), liveTs: 500, pickedTokens: 0, lastTs: 500, ...o });
const logSide = (session: string, o: Partial<LoggedSessionTotals> = {}): LoggedSessionTotals => ({ runner: "claude", session, log: tokens(10, 2, 3, 4), firstTs: 200, lastTs: 400, whole: true, read: true, ...o });
const compareWith: CompareOptions = { from: 100, since: 100, scannedAt: 1_000, owned: () => false, unnamed: [], slack: 10, limit: 50 };

test("compareSessions: the differing sessions come first, the largest difference first, then the equal ones newest first", () => {
  const got = compareSessions(
    [liveSide("same-old", { lastTs: 450, liveTs: 450 }), liveSide("same-new"), liveSide("app-more", { live: tokens(15, 2, 3, 4) }), liveSide("log-more", { pickedTokens: 7 })],
    // the last one only in the records: the app wrote nothing of it
    [logSide("same-old"), logSide("same-new"), logSide("app-more"), logSide("log-more", { log: tokens(10, 2, 3, 104) }), logSide("log-only", { log: tokens(1) })],
    compareWith,
  );
  expect(got.rows.map((r) => r.session)).toEqual(["log-more", "app-more", "log-only", "same-new", "same-old"]);
  expect([got.compared, got.differing]).toEqual([5, 3]);
  expect(got.skipped).toEqual({ noRecord: 0, pending: 0, partial: 0 });
  expect(got.rows[0]).toEqual({ runner: "claude", session: "log-more", taskId: "t", title: "T", job: false, live: tokens(10, 2, 3, 4), log: tokens(10, 2, 3, 104), pickedTokens: 7, lastTs: 500 });
  expect(got.rows[2]).toMatchObject({ taskId: null, title: null, live: tokens(0), log: tokens(1), lastTs: 400 });
  // the two caps are apart; the counts are of all of them
  const capped = compareSessions([liveSide("a"), liveSide("b")], [logSide("a"), logSide("b"), logSide("c", { log: tokens(1) }), logSide("d", { log: tokens(2) })], { ...compareWith, limit: 1 });
  expect(capped.rows.map((r) => r.session)).toEqual(["d", "a"]);
  expect([capped.compared, capped.differing]).toEqual([4, 2]);
});

test("compareSessions: differences the rows taken from the records explain come after the others, however large", () => {
  const got = compareSessions(
    [
      liveSide("taken", { live: tokens(0), liveTs: null, pickedTokens: 1_000 }),
      liveSide("app-more", { live: tokens(11, 2, 3, 4) }),
      liveSide("part-taken", { live: tokens(0), pickedTokens: 4 }),
      // one count each way: the taken tokens cover the records' side, not the app's
      liveSide("both-ways", { live: tokens(12, 0, 3, 4), pickedTokens: 2 }),
    ],
    [logSide("taken", { log: tokens(1_000) }), logSide("app-more"), logSide("part-taken", { log: tokens(5) }), logSide("both-ways")],
    { ...compareWith, limit: 3 },
  );
  expect(got.rows.map((r) => r.session)).toEqual(["part-taken", "both-ways", "app-more"]);
  expect(got.differing).toBe(4);
});

test("compareSessions: a session with no record, not read yet, or not read from its start is counted, not listed", () => {
  const got = compareSessions(
    [
      liveSide("no-record"),
      liveSide("no-response"),
      liveSide("no-record-owned"),
      liveSide("no-record-newer-than-scan", { liveTs: 1_001, lastTs: 1_001 }),
      liveSide("owned"),
      liveSide("newer-than-scan", { liveTs: 1_001, lastTs: 1_001 }),
      liveSide("unread"),
      liveSide("part-read"),
      liveSide("older-than-scan"),
      liveSide("out-of-period", { liveTs: 99, lastTs: 99 }),
    ],
    [
      logSide("no-response", { log: tokens(0), firstTs: null, lastTs: null }),
      logSide("owned"),
      logSide("newer-than-scan"),
      logSide("unread", { read: false }),
      logSide("part-read", { whole: false }),
      logSide("older-than-scan", { firstTs: 99 }),
    ],
    { ...compareWith, owned: (_runner, session) => session.endsWith("owned") },
  );
  expect(got).toEqual({ rows: [], compared: 0, differing: 0, skipped: { noRecord: 2, pending: 5, partial: 2 } });
});

test("compareSessions: an unread file of no known session holds back its runner's sessions active when it was last written, and no other", () => {
  const list = (mtime: number | null, runner: RunnerId = "claude") =>
    // records 200..400, the app's row at 500, 10 ms of slack; the other session is over before
    compareSessions([liveSide("at"), liveSide("before", { liveTs: 160, lastTs: 160 })], [logSide("at"), logSide("before", { firstTs: 150, lastTs: 160 })], { ...compareWith, unnamed: [{ runner, mtime }] });
  for (const mtime of [200, 510]) expect(list(mtime)).toMatchObject({ rows: [{ session: "before" }], skipped: { pending: 1 } });
  for (const mtime of [199, 511]) expect(list(mtime)).toMatchObject({ compared: 2, skipped: { pending: 0 } });
  expect(list(300, "codex").compared).toBe(2);
  expect(list(null).skipped.pending).toBe(2);
});

test("a session of an unpriced model has every response booked: its own rows from the records do not count as the app's", () => {
  const ctx = attributionContext(db, dir);
  const got = book([1, 2, 3].map((n) => response({ session: "s-unpriced", responseId: `u${n}`, model: "model-nobody-priced" })), ctx);
  expect(got.booked).toBe(3);
  expect(rows().map((r) => r.source)).toEqual(["unpriced", "unpriced", "unpriced"]);
});
