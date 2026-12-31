/**
 * Books the API responses read from the runners' own session records into the ledger, and names the Task each one
 * belongs to (`attributeCwd`). A response no Task can be named for is booked under `UNNAMED_TASK_ID`, so the ledger's
 * Task list shows it as one line. Only INSERTs: a row already in the ledger is never changed here.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { AgentEvent, Job, LedgerRow, LedgerSessionCompare, LedgerSessionRow, LedgerTokens, LoggedResponse, LoginKind, PricingTable, RunnerId, SavedTotal, Task } from "@switchboard/protocol";
import { UNNAMED_TASK_ID } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import type { LedgerSessionRows, LoggedSessionTotals, UnnamedLog } from "./db/usage-log.ts";
import type { ModelReader } from "./model-id.ts";
import { ledgerRowFor, type ReportedTotal, usageSince } from "./pricing.ts";

/**
 * What a scan reads once and uses for every response it books: the Tasks and the jobs (listed once, not per response),
 * the Workspaces' folders, and the folders' real paths (`realpathSync` cached per path).
 */
export interface AttributionContext {
  jobsDir: string;
  /** The folder each Task's private temporary folder is in (`<privateTmpRoot>/<Task id>`). */
  privateTmpRoot: string;
  tasks: Task[];
  /** The ids of `tasks`, for the job rule's check that a job's Task is one of them. */
  taskIds: Set<string>;
  jobs: Job[];
  workspaces: string[];
  real: (path: string) => string;
}

/** The context of one scan: the jobs' folders and the Tasks' private temporary folders are under the daemon's `home`. */
export function attributionContext(db: Db, home: string): AttributionContext {
  const cache = new Map<string, string>();
  const real = (path: string): string => {
    let r = cache.get(path);
    if (r === undefined) {
      try {
        r = realpathSync(path);
      } catch {
        r = path; // a folder that is gone names itself
      }
      cache.set(path, r);
    }
    return r;
  };
  // this machine's records go to this machine's Tasks only: a Task brought from a work machine ran there
  const tasks = [...db.listTasks(false), ...db.listTasks(true)].filter((t) => !t.machine);
  return {
    jobsDir: join(home, "jobs"),
    privateTmpRoot: join(home, "tmp"),
    tasks,
    taskIds: new Set(tasks.map((t) => t.id)),
    jobs: db.listJobs(0),
    workspaces: db.listWorkspaces().map((w) => real(w.path)),
    real,
  };
}

/** Whether `path` is `root` or inside it (a path boundary, not a prefix of the name). */
export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

/**
 * The Task whose private temporary folder `cwd` is or is under: what that Task's shell started. The name directly under
 * the root has to be a Task's id; the folder itself may be gone, as it is only named here. null = no Task's.
 */
export function shellTask(cwd: string | null, ctx: AttributionContext): string | null {
  if (!cwd) return null;
  const root = ctx.real(ctx.privateTmpRoot);
  const path = ctx.real(cwd);
  if (!within(root, path)) return null;
  const name = relative(root, path).split("/")[0]!;
  return ctx.taskIds.has(name) ? name : null;
}

/**
 * The Task a response belongs to, in this order: (1) its session is a Task's runner session; (2) its folder is a job's
 * folder or a job's checkout, and the response was written while that job ran (the job's Task); (3) its folder is in a
 * Task's private temporary folder (`shellTask`); (4) its folder is under
 * a Task's folder: the longest such folder wins; among folders of the same length, the Task the response's time falls in
 * (`createdAt`..`updatedAt`), else the last Task that moved before it. Anything else = `UNNAMED_TASK_ID`.
 */
export function attributeCwd(r: Pick<LoggedResponse, "runner" | "session" | "cwd" | "ts">, ctx: AttributionContext): string {
  const bySession = ctx.tasks.find((t) => t.runner === r.runner && t.runnerSessionId === r.session);
  if (bySession) return bySession.id;
  if (!r.cwd) return UNNAMED_TASK_ID;
  const cwd = ctx.real(r.cwd);

  // a job asked by no Task (the app's own, such as a tag CI run) names no Task: the response falls through to the folders
  const job = ctx.jobs.find(
    (j) => r.ts >= j.startedAt && (j.endedAt === null || r.ts <= j.endedAt) && ctx.taskIds.has(j.taskId) && (within(ctx.real(join(ctx.jobsDir, String(j.id))), cwd) || (j.cwd !== "" && within(ctx.real(j.cwd), cwd))),
  );
  if (job) return job.taskId;

  const shell = shellTask(r.cwd, ctx);
  if (shell) return shell;

  const under = ctx.tasks.filter((t) => t.cwd !== "" && within(ctx.real(t.cwd), cwd));
  if (under.length === 0) return UNNAMED_TASK_ID;
  const longest = Math.max(...under.map((t) => ctx.real(t.cwd).length));
  const same = under.filter((t) => ctx.real(t.cwd).length === longest);
  if (same.length === 1) return same[0]!.id;
  const during = same.find((t) => t.createdAt <= r.ts && r.ts <= t.updatedAt);
  if (during) return during.id;
  const before = same.filter((t) => t.updatedAt <= r.ts).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return before ? before.id : UNNAMED_TASK_ID;
}

/** Whether a folder is a registered Workspace's or inside one. */
export function inWorkspace(ctx: AttributionContext, cwd: string | null): boolean {
  if (!cwd) return false;
  const real = ctx.real(cwd);
  return ctx.workspaces.some((w) => within(w, real));
}

export interface BookOptions {
  /** The cutoff (epoch ms): a response written before it is not booked (the records before the reader existed). */
  since: number;
  ctx: AttributionContext;
  pricing: PricingTable | undefined;
  readModel: ModelReader;
  loginKind: (runner: RunnerId) => LoginKind | undefined;
  /**
   * Whether the terminal import (history.ts) takes this response's file, so the response is its job. Unset = the response's
   * own cwd decides (`inWorkspace`). The reader passes the file's first record's cwd (the import's rule): a session that
   * started under a Workspace and moved outside is the import's in full, not half of it.
   */
  terminal?: (r: LoggedResponse) => boolean;
  /**
   * The responses are of turns a daemon died in: a session with a row of the app's is not left out whole, only the
   * responses this says a row of the app's holds. Set at a daemon's start only, before anything resumes.
   */
  covered?: (r: LoggedResponse) => boolean;
  /** Called for each response this call booked, inside its transaction: what it gathers counts once the call has returned. */
  onBooked?: (r: LoggedResponse, taskId: string) => void;
}

/** What is kept of one runner process's cumulative reports, in memory: a new process starts from what the runner saved. */
export interface RunningTotals {
  /** The total the runner had saved, once read from its record. */
  saved?: { usage: SavedTotal["usage"] | undefined };
  /** The total this process last reported, per model: its next report grows from it. */
  last: Map<string | null, ReportedTotal>;
}

const TOKEN_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

/**
 * Books what a cumulative report (Claude's `result`) grew by. A process's next report of a model grows from its last one.
 * Its first grows from the older of the Task's last row of this model and session, and the total the runner had `saved`
 * when it last exited by itself, as that is where a resume starts: saved is older where a token count of it is below the
 * row's (the cost is not compared: it wavers by rounding), and newer where it holds what was used after the last report.
 * After a turn booked from the records the row does not count, and it grows from the saved total. Empty = the runner never
 * saved one, so the resume started from 0; undefined = not known, and the last row stays the start. False when nothing grew.
 */
export function bookRunningTotal(
  db: Db,
  pricing: PricingTable | undefined,
  readModel: ModelReader,
  task: Task,
  ev: Extract<AgentEvent, { t: "usage" }>,
  ts: number,
  login: LoginKind | undefined,
  running: RunningTotals,
  saved?: (task: Task) => SavedTotal["usage"] | undefined,
): boolean {
  const session = task.runnerSessionId ?? null;
  const model = ev.model ?? null;
  const own = running.last.get(model);
  let prev = own?.session === session ? own : null;
  let credit = 0;
  if (!prev) {
    const cut = session !== null && db.bookedSinceTotal(task.runner, session, task.id, model);
    prev = db.lastReportedTotal(task.id, model);
    credit = prev ? 0 : db.migratedCredit(task.id, session);
    const from = cut || (session !== null && prev?.session === session) ? saved?.(task) : undefined;
    if (from) {
      const of = from.find((u) => (u.model ?? null) === model);
      const start = of ? { session, inputTokens: of.inputTokens, outputTokens: of.outputTokens, cacheReadTokens: of.cacheReadTokens, cacheWriteTokens: of.cacheWriteTokens, costUsd: of.costUsd ?? 0 } : null;
      if (cut || TOKEN_KEYS.some((k) => (start?.[k] ?? 0) < (prev?.[k] ?? 0))) {
        prev = start;
        credit = 0;
      } else if (prev && of?.costUsd !== undefined && of.costUsd < prev.costUsd) {
        // below by rounding only: from the row's cost, `usageSince` would read a total that went down
        prev = { ...prev, costUsd: of.costUsd };
      }
    }
  }
  const turn = usageSince(prev, ev, session, credit);
  if (turn) db.insertLedger(ledgerRowFor(pricing, readModel, task, turn.usage, ts, { session, login }), turn.total);
  // after the write: a report whose row failed is in the next one's difference
  running.last.set(model, { session, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, cacheReadTokens: ev.cacheReadTokens, cacheWriteTokens: ev.cacheWriteTokens, costUsd: ev.costUsd ?? 0 });
  return turn !== null;
}

/**
 * The responses of one subagent's file that the app's rows hold: a row is the sum of one turn of it, so a run of responses
 * that adds up to a row is that turn. A row found is taken out of `rows`; what adds up to none was never reported.
 * The app's row counts the written tokens in its input too (the Codex adapter takes only the cached ones off).
 */
export function heldByRows(responses: readonly LoggedResponse[], rows: LedgerTokens[]): Set<LoggedResponse> {
  const held = new Set<LoggedResponse>();
  let first = 0; // after the last turn found
  for (let end = 0; end < responses.length && rows.length > 0; end++) {
    const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (let start = end; start >= first; start--) {
      const u = responses[start]!.usage;
      sum.input += u.inputTokens + u.cacheWriteTokens;
      sum.output += u.outputTokens;
      sum.cacheRead += u.cacheReadTokens;
      sum.cacheWrite += u.cacheWriteTokens;
      const at = rows.findIndex((w) => w.input === sum.input && w.output === sum.output && w.cacheRead === sum.cacheRead && w.cacheWrite === sum.cacheWrite);
      if (at < 0) continue;
      rows.splice(at, 1);
      for (const r of responses.slice(start, end + 1)) held.add(r);
      first = end + 1;
      break;
    }
  }
  return held;
}

export interface BookResult {
  booked: number;
  skipped: Record<"before-since" | "live-session" | "already" | "history", number>;
}

/**
 * Books the responses as ledger rows, one transaction for the whole call. A response is left out when it is before the
 * cutoff; when its session already has a row the app wrote (with `covered`, when that says a row holds the
 * response; a subagent's response of an interactive session is booked anyway: the terminal import reads one level only); when a person's Claude Code terminal session under a Workspace is the
 * terminal import's (`history`). The rest is booked under the Task `attributeCwd` names, priced as the app's own rows are, with
 * `(runner, response_id)` as the duplicate check.
 */
export function bookLoggedResponses(db: Db, responses: readonly LoggedResponse[], o: BookOptions): BookResult {
  const skipped: BookResult["skipped"] = { "before-since": 0, "live-session": 0, already: 0, history: 0 };
  let booked = 0;
  db.sqlite.transaction(() => {
    for (const r of responses) {
      if (r.ts < o.since) {
        skipped["before-since"]++;
        continue;
      }
      if (!(r.interactive && r.subagent) && (o.covered ? o.covered(r) : db.sessionHasLiveRow(r.runner, r.session))) {
        skipped["live-session"]++;
        continue;
      }
      // the terminal import (history.ts) reads Claude Code's records only; any other runner's terminal session is booked here
      const terminal = o.terminal ? o.terminal(r) : r.runner === "claude" && r.interactive && !r.subagent && inWorkspace(o.ctx, r.cwd);
      if (terminal) {
        skipped.history++;
        continue;
      }
      const taskId = attributeCwd(r, o.ctx);
      const ev: Extract<AgentEvent, { t: "usage" }> = {
        t: "usage",
        source: "turn",
        model: r.model ?? undefined,
        inputTokens: r.usage.inputTokens,
        outputTokens: r.usage.outputTokens,
        cacheReadTokens: r.usage.cacheReadTokens,
        cacheWriteTokens: r.usage.cacheWriteTokens,
        cacheWrite1hTokens: r.usage.cacheWrite1hTokens,
      };
      const row = ledgerRowFor(o.pricing, o.readModel, { id: taskId, runner: r.runner, model: r.model }, ev, r.ts, { session: r.session, login: o.loginKind(r.runner) });
      const logged: LedgerRow = { ...row, session: r.session, responseId: r.responseId, source: row.source === "unpriced" ? "unpriced" : "log" };
      if (db.insertLedgerOnce(logged)) {
        booked++;
        o.onBooked?.(r, taskId);
      } else skipped.already++;
    }
  })();
  return { booked, skipped };
}

const NO_TOKENS: LedgerTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const difference = (r: Pick<LedgerSessionRow, "live" | "log">) =>
  Math.abs(r.live.input - r.log.input) + Math.abs(r.live.output - r.log.output) + Math.abs(r.live.cacheRead - r.log.cacheRead) + Math.abs(r.live.cacheWrite - r.log.cacheWrite);

/** Whether a differing session's difference is not just what the ledger took from its records: the app wrote more, or the records hold more than was taken. */
function unexplained(r: Pick<LedgerSessionRow, "live" | "log" | "pickedTokens">): boolean {
  const over = (Object.keys(NO_TOKENS) as Array<keyof LedgerTokens>).map((k) => r.live[k] - r.log[k]);
  return over.some((n) => n > 0) || -over.reduce((a, n) => a + n, 0) > r.pickedTokens;
}

export interface CompareOptions {
  /** The start of the period (epoch ms): a session whose last row or response is older is left out. */
  from: number;
  /** The scan's cutoff: a session that started before it was not all booked from its records. */
  since: number;
  /** When the last complete scan started: a row the app wrote after it may have records not read yet. */
  scannedAt: number;
  /** Whether the session's owner is still running. */
  owned: (runner: RunnerId, session: string) => boolean;
  /** The unread record files of no known session: any session of that runner active when one was last written may be its. */
  unnamed: readonly UnnamedLog[];
  /** How far past a session's last row or response such a write still counts as within it (ms). */
  slack: number;
  /** The most differing rows, and the most equal rows, returned. */
  limit: number;
}

/**
 * Per session, the rows the app wrote beside the totals of the runner's own records. A session is compared only when both
 * sides are complete; the others are counted by why not. The differing ones come first (those the rows taken from the
 * records do not explain before those they do, else they would fill the limit; each the largest difference first), then the
 * equal ones (the newest first).
 */
export function compareSessions(live: readonly LedgerSessionRows[], logs: readonly LoggedSessionTotals[], o: CompareOptions): LedgerSessionCompare {
  const sessions = new Map<string, { rows?: LedgerSessionRows; log?: LoggedSessionTotals }>();
  for (const rows of live) sessions.set(`${rows.runner} ${rows.session}`, { rows });
  for (const log of logs) {
    const key = `${log.runner} ${log.session}`;
    sessions.set(key, { ...sessions.get(key), log });
  }

  const skipped = { noRecord: 0, pending: 0, partial: 0 };
  const differing: LedgerSessionRow[] = [];
  const equal: LedgerSessionRow[] = [];
  for (const { rows, log } of sessions.values()) {
    const { runner, session } = (rows ?? log)!;
    const lastTs = Math.max(rows?.lastTs ?? 0, log?.lastTs ?? 0);
    if (lastTs < o.from) continue;
    const firstTs = log?.firstTs ?? rows?.liveTs ?? lastTs;
    const maybeUnread = o.unnamed.some((f) => f.runner === runner && (f.mtime === null || (f.mtime >= firstTs && f.mtime <= lastTs + o.slack)));
    if (log?.read === false || maybeUnread || (rows?.liveTs ?? -Infinity) > o.scannedAt || o.owned(runner, session)) skipped.pending++;
    else if (!log || log.firstTs === null) skipped.noRecord++; // no file, or files with no response in them
    else if (!log.whole || firstTs < o.since) skipped.partial++;
    else {
      const row: LedgerSessionRow = {
        runner,
        session,
        taskId: rows?.taskId ?? null,
        title: rows?.title ?? null,
        job: rows?.job ?? false,
        live: rows?.live ?? NO_TOKENS,
        log: log.log,
        pickedTokens: rows?.pickedTokens ?? 0,
        lastTs,
      };
      (difference(row) === 0 ? equal : differing).push(row);
    }
  }
  differing.sort((a, b) => Number(unexplained(b)) - Number(unexplained(a)) || difference(b) - difference(a) || b.lastTs - a.lastTs);
  equal.sort((a, b) => b.lastTs - a.lastTs);
  return { rows: [...differing.slice(0, o.limit), ...equal.slice(0, o.limit)], compared: differing.length + equal.length, differing: differing.length, skipped };
}
