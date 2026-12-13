/**
 * The read-only query behind `POST /api/reports/query`: one SELECT, run on a connection opened read-only, that may read only the
 * tables and columns of `REPORT_READABLE`. The check is SQLite's own: `reportAuthorizer` is called for every table and column the
 * statement resolves (aliases, subqueries, CTEs and views all resolve to the real names), so a word of the query cannot hide a read.
 * The query runs in a child process (`report-query-child.ts`): SQLite's calls are synchronous, and a slow query must not hold the
 * daemon's other answers.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CoreConfig } from "./config.ts";

/**
 * The tables a report may read, with the columns each may read. This is the one place the list is kept. A table or column
 * not listed is refused whatever the query calls it. Left out on purpose: the settings, passkeys, grants and their heads, merge
 * grants, the answers to asks, staged writes, attachments (their paths), Task diffs, the backlog operations not yet sent, and
 * the columns that hold a runner or cloud session, a secret key, a prompt not yet sent, or queued attachments. The judge's
 * result column is left out too: the places that may read it are fixed by a test (judge-readers.test.ts).
 */
export const REPORT_READABLE: Readonly<Record<string, readonly string[]>> = {
  workspaces: ["id", "name", "path", "kind", "created_at", "backlog_source", "upstream", "issue_artifacts", "sweep_implement", "sweep_plan", "alloc_share", "alloc_mode", "dev_flow", "queue_created", "local_changes"],
  tasks: ["id", "workspace_id", "title", "runner", "cwd", "scope", "status", "model", "routing", "budget_usd", "schedule_id", "permission_mode", "effort", "subagent_effort", "subagent_model", "origin", "resume_at", "resume_reason", "resume_window", "resume_since", "resume_planned_at", "queued_at", "shadow_of", "fork_of", "fork_seq", "fork_turn", "shadow_stopped", "workspace_reason", "outcome", "reviewed_at", "archived_at", "judged_reason", "judged_by", "judging_at", "stage_issue", "stage_action", "status_at", "title_pending", "created_at", "updated_at", "provenance", "execution_mode", "background", "waits", "events_archived_at", "events_archived_count", "events_archived_max_seq", "machine", "queued_resume", "stage_auto", "artifact_refusals", "judged_ask", "stop_unread"],
  events: ["task_id", "seq", "ts", "json"],
  ledger: ["id", "task_id", "runner", "model", "input_tokens", "output_tokens", "cache_read", "cache_write", "cache_write_1h", "cost_usd", "billed_usd", "source", "ts", "reported_total", "billing", "src_id"],
  jobs: ["id", "kind", "task_id", "pr", "runner", "cwd", "pid", "boot_id", "status", "exit_code", "started_at", "ended_at", "summary", "repo", "head", "base", "as_reason", "kinds", "result", "model", "effort"],
  backlog_records: ["service", "host", "repository", "object_kind", "external_id", "remote", "fetched_at", "fetch_state"],
  schedules: ["id", "title", "cron", "workspace_id", "runner", "prompt", "budget_usd", "enabled", "last_run_at", "last_task_id", "next_run_at", "created_at", "action", "model", "effort", "last_result"],
  schedule_log: ["ts", "schedule_id", "text"],
  quota: ["runner", "window", "utilization", "resets_at", "ts"],
  quota_by_account: ["runner", "account", "window", "utilization", "resets_at", "ts"],
  quota_windows: ["runner", "window", "resets_at", "peak", "first_ts", "last_ts"],
  artifacts: ["id", "task_id", "title", "kind", "source", "entry", "mime", "size", "removed_at", "created_at", "updated_at", "app_days", "app_last_day", "app_request_task_id"],
  routing_log: ["id", "task_id", "workspace_id", "cwd", "suggested", "rule_id", "reason", "chosen", "ts", "suggested_by", "suggested_model", "chosen_model", "src_id"],
  task_evals: ["task_id", "source", "by", "rubric", "json", "ts"],
  request_evals: ["workspace_id", "issue", "json", "ts"],
  task_summaries: ["task_id", "seq", "at", "by", "json", "error", "error_at"],
  check_runs: ["task_id", "ok", "json", "ts"],
  daemon_runs: ["id", "started_at", "ended_at", "end_reason", "end_detail", "clean_exit", "version", "boot_id", "interrupted_task_ids"],
  promotion_decisions: ["sha", "kind", "tag", "first_at", "last_at", "times", "tasks", "reason", "files", "file_count"],
  ops_load: ["ts", "mem_current", "mem_max", "swap_current", "events_max", "cpu_pct", "pressure_some", "pressure_full", "docker_mem", "top"],
  ops_load_groups: ["ts", "task_id", "owner", "kind", "rss", "cpu_ms", "procs"],
  api_requests: ["ts", "method", "route", "status", "ms", "bytes"],
  github_calls: ["at", "op", "kind", "host", "repo", "trigger", "task_id", "ok", "failure", "cost", "remaining", "resource", "reset_at"],
  perf_samples: ["ts", "journey", "device", "build", "ms", "task_id", "bytes", "events"],
  cli_updates: ["id", "runner", "at", "from_version", "to_version", "outcome", "sha256", "reason", "by"],
  experiments: ["id", "question", "branch_a", "branch_b", "metric", "window_days", "registered_at", "decided_at", "changed", "note"],
};

export type ReportParam = string | number | null;
export type ReportResult = { status: number; body: unknown };
/** A refusal the authorizer made: a table or column not readable here (403), or an operation other than a read (400). */
export type ReportDenial = { kind: "unreadable" | "operation"; name: string };

// SQLite's action codes and return values (sqlite3.h), as node:sqlite passes them to the authorizer.
const SQLITE_OK = 0;
const SQLITE_DENY = 1;
const SQLITE_READ = 20;
const SQLITE_SELECT = 21;
const SQLITE_FUNCTION = 31;
const SQLITE_RECURSIVE = 33;
const SQLITE_ACTION_NAMES: Record<number, string> = { 1: "CREATE INDEX", 2: "CREATE TABLE", 8: "CREATE VIEW", 9: "DELETE", 11: "DROP TABLE", 18: "INSERT", 19: "PRAGMA", 22: "TRANSACTION", 23: "UPDATE", 24: "ATTACH", 25: "DETACH", 26: "ALTER TABLE", 27: "REINDEX", 28: "ANALYZE", 32: "SAVEPOINT" };

/**
 * The authorizer for a report query's connection: a column read is allowed when its table is in `readable` and the column is
 * listed for it (or the column is empty, which SQLite passes for `count(*)`). A SELECT and a recursive CTE are allowed, and so
 * is a function other than `load_extension`. Everything else is denied, and each refusal is pushed onto `denials` so the
 * caller can tell a 403 from a 400.
 *
 * `stored` says whether a name is a table or view kept in the database. SQLite also reports a read with an empty column
 * for a CTE or subquery that no column is taken from (`WITH c AS (…) SELECT count(*) FROM c`), under the CTE's own name;
 * that name holds no rows of its own (what its body reads is checked on its own), so it is allowed when nothing stored
 * has the name. A CTE named like a stored table that is not listed stays refused. Without `stored`, every name counts as stored.
 */
export function reportAuthorizer(readable: Readonly<Record<string, readonly string[]>>, denials: ReportDenial[] = [], stored: (name: string) => boolean = () => true) {
  return (action: number, arg1: string | null, arg2: string | null): number => {
    if (action === SQLITE_READ) {
      const table = arg1 ?? "";
      const column = arg2 ?? "";
      if (Object.hasOwn(readable, table) && (column === "" || readable[table]!.includes(column))) return SQLITE_OK;
      if (column === "" && !stored(table)) return SQLITE_OK;
      denials.push({ kind: "unreadable", name: column === "" ? table : `${table}.${column}` });
      return SQLITE_DENY;
    }
    if (action === SQLITE_SELECT || action === SQLITE_RECURSIVE) return SQLITE_OK;
    // the function's name is the second argument
    if (action === SQLITE_FUNCTION && (arg2 ?? "").toLowerCase() !== "load_extension") return SQLITE_OK;
    denials.push({ kind: "operation", name: SQLITE_ACTION_NAMES[action] ?? `action ${action}` });
    return SQLITE_DENY;
  };
}

/**
 * Runs `sql` (one SELECT) on `dbPath` read-only, with the authorizer above. The statement is wrapped as a subquery, so anything
 * that is not a SELECT is a syntax error. A `;` left inside the text is refused outright: a query closing the wrapper early
 * could otherwise leave a second statement that `prepare` ignores. (A `;` inside a string literal is refused too; the query
 * takes its values as parameters instead.) Refused reads answer 403; other refusals, syntax errors and runtime errors answer 400.
 * Opens the database here: the caller is the child process, not the daemon.
 *
 * The answer holds at most `maxRows` rows: the wrapper takes `maxRows + 1` so the query stops there, and one row more than
 * the limit answers 422 with `limit: "rows"`. Sorting spills into memory rather than a temporary file (`temp_store`), so the
 * parent's memory watch sees what the sort holds. SQLite's heap cannot be capped from here (`hard_heap_limit` does not
 * take effect in this runtime), so the parent kills the child when it grows past its memory limit.
 */
export function readReport(dbPath: string, sql: string, params: readonly ReportParam[], maxRows: number): ReportResult {
  const body = sql.replace(/[\s;]+$/, "");
  if (body.includes(";")) return { status: 400, body: { error: "a report query is one statement: no ';' inside it" } };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const denials: ReportDenial[] = [];
  try {
    db.exec("PRAGMA temp_store = MEMORY");
    const names = new Set((db.prepare("SELECT name FROM sqlite_schema").all() as { name: string }[]).map((r) => r.name.toLowerCase()));
    db.setAuthorizer(reportAuthorizer(REPORT_READABLE, denials, (name) => names.has(name.toLowerCase()) || name.toLowerCase().startsWith("sqlite_")));
    const text = `SELECT * FROM (\n${body}\n) LIMIT ${maxRows + 1}`;
    let stmt: ReturnType<DatabaseSync["prepare"]>;
    try {
      stmt = db.prepare(text);
    } catch (e) {
      const denied = denials[0];
      if (denied?.kind === "unreadable") return { status: 403, body: { error: `not readable in a report: ${denied.name}` } };
      if (denied) return { status: 400, body: { error: `not allowed in a report: ${denied.name}` } };
      return { status: 400, body: { error: String((e as Error).message ?? e) } };
    }
    try {
      const columns = stmt.columns().map((c) => c.name);
      stmt.setReturnArrays(true);
      const rows = stmt.all(...(params as ReportParam[]));
      if (rows.length > maxRows) return { status: 422, body: { error: `the report query gave more than ${maxRows} rows`, limit: "rows" } };
      return { status: 200, body: { columns, rows } };
    } catch (e) {
      return { status: 400, body: { error: String((e as Error).message ?? e) } };
    }
  } finally {
    db.close();
  }
}

// The daemon's root (the folder with the root bunfig.toml), as `jobs.ts` finds it.
const DAEMON_ROOT = resolve(import.meta.dir, "../../..");
const CHILD = join(import.meta.dir, "report-query-child.ts");

/** The limits a report query runs under (from `loadConfig`). */
export type ReportLimits = Pick<CoreConfig, "dbPath" | "reportQueryMs" | "reportQueryRows" | "reportQueryBytes" | "reportQueryMemMb">;

/** The most queries that may wait for the one running: a query that arrives with this many already waiting answers 429. */
const MAX_WAITING = 20;
// Queries run one at a time: each starts when the one before it has ended. `waiting` counts the arrived ones not yet started.
let waiting = 0;
let turn: Promise<unknown> = Promise.resolve();

// How often the parent reads the child's resident memory.
const MEMORY_POLL_MS = 100;

/** The resident memory of `pid` in bytes, or undefined when it cannot be read (the child has ended, or there is no /proc). */
function residentBytes(pid: number): number | undefined {
  try {
    // `VmRSS: <n> kB`: in kB whatever the kernel's page size is
    const m = /^VmRSS:\s+(\d+)\s*kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

/** Reads a stream up to `max` bytes. Past the limit it stops reading (the caller kills the child) and reports `over`. */
async function readUpTo(stream: ReadableStream<Uint8Array>, max: number): Promise<{ text: string; over: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return { text: "", over: true };
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), over: false };
}

function limitAnswer(limit: "time" | "bytes" | "memory", cfg: ReportLimits): ReportResult {
  const error = {
    time: `the report query ran longer than ${cfg.reportQueryMs} ms`,
    bytes: `the report query's answer is larger than ${cfg.reportQueryBytes} bytes`,
    memory: `the report query used more than ${cfg.reportQueryMemMb} MB of memory`,
  }[limit];
  return { status: 422, body: { error, limit } };
}

/**
 * One query in its own child process, under the limits: the time from its start, the size of its answer, and the child's
 * resident memory. A child that is over a limit is killed (SIGKILL) and the answer names the limit. The child is always
 * ended and its timers cleared before this returns.
 */
async function runOne(cfg: ReportLimits, q: { sql: string; params: ReportParam[] }): Promise<ReportResult> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", `--config=${join(DAEMON_ROOT, "bunfig.toml")}`, CHILD], {
    stdin: new Blob([JSON.stringify({ dbPath: cfg.dbPath, sql: q.sql, params: q.params, maxRows: cfg.reportQueryRows })]),
    stdout: "pipe",
    stderr: "ignore",
  });
  // An object, not `let` variables: the closures below set these, and TypeScript would narrow a plain `let` to its first value.
  const run: { limit?: "time" | "bytes" | "memory"; exited: boolean } = { exited: false };
  const done = proc.exited.then((code) => {
    run.exited = true;
    return code;
  });
  const kill = (why: "time" | "bytes" | "memory") => {
    if (run.limit === undefined && !run.exited) {
      run.limit = why;
      proc.kill("SIGKILL");
    }
  };
  const timer = setTimeout(() => kill("time"), cfg.reportQueryMs);
  const memMax = cfg.reportQueryMemMb * 1024 * 1024;
  const watch = setInterval(() => {
    const rss = residentBytes(proc.pid);
    if (rss !== undefined && rss > memMax) kill("memory");
  }, MEMORY_POLL_MS);
  try {
    const read = await readUpTo(proc.stdout, cfg.reportQueryBytes);
    if (read.over) {
      // the answer is over the limit even when the child has already ended: its output was not read to the end
      run.limit ??= "bytes";
      if (!run.exited) proc.kill("SIGKILL");
    }
    const code = await done;
    if (run.limit !== undefined) return limitAnswer(run.limit, cfg);
    try {
      const r = JSON.parse(read.text) as ReportResult;
      if (Number.isInteger(r.status)) return r;
    } catch {
      // not an answer: reported below
    }
    return { status: 500, body: { error: `the report query gave no answer (exit ${code})` } };
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    if (!run.exited) {
      proc.kill("SIGKILL");
      await done;
    }
  }
}

/**
 * Runs a report query in a child process and returns its answer, one query at a time. A query that arrives while
 * `MAX_WAITING` others already wait answers 429 without starting. A child that gives no answer (it died, or printed what is
 * not JSON) answers 500 with the exit code. The daemon's event loop is not held while the child runs.
 */
export function runReportQuery(cfg: ReportLimits, q: { sql: string; params: ReportParam[] }): Promise<ReportResult> {
  if (waiting >= MAX_WAITING) return Promise.resolve({ status: 429, body: { error: `${MAX_WAITING} report queries are already waiting: one runs at a time` } });
  waiting++;
  const run = turn.then(() => {
    waiting--;
    return runOne(cfg, q);
  });
  turn = run.catch(() => undefined);
  return run;
}
