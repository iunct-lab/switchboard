/**
 * The usage-log scan: every few minutes the daemon reads the runners' own session records
 * and books the responses that no write of the app covered (`bookLoggedResponses`). Each file is read from its last offset;
 * the offset and the books are saved in one transaction, so a crash between them books nothing and moves nothing.
 *
 * The scan is synchronous, so one pass never overlaps the next. A pass defers (does not move the offset of) a file whose
 * responses belong to a Task, a job or a suggestion turn that is running now: that owner writes its rows when it ends,
 * and the next pass finds them (`sessionHasLiveRow`), so the file is not counted twice.
 * An owner that died with the daemon wrote no row for its last turn: the next start books that turn's responses itself (`bookCutTurns`).
 * The origins of what a pass booked are then filed as requests, once each (`usage-log-origin.ts`), except what a Task's shell started (`shellTask`).
 * A pass also sums what each file holds (`addFileTotals`), which `ledgerSessions` puts beside the ledger's rows of the session.
 */

import { join } from "node:path";
import type { LedgerSessionCompare, LoggedResponse, RunnerId, SavedTotal, Task, UsageLogReader } from "@switchboard/protocol";
import { firstCwd } from "../history.ts";
import { jstDayStart } from "../db.ts";
import type { UsageLogFileRow } from "../db/usage-log.ts";
import { decidesNothing } from "../machine.ts";
import { suggestionRunning } from "../suggest-llm.ts";
import { fileOrigins, type OriginSummary, summarizeOrigins } from "../usage-log-origin.ts";
import { attributionContext, bookLoggedResponses, compareSessions, heldByRows, inWorkspace, shellTask, within, type AttributionContext, type BookResult } from "../usage-log.ts";
import type { ServerContext } from "./context.ts";

/** How often the record files are scanned (a constant; tests give `opts.usageLogMs`). */
export const USAGE_LOG_MS = 5 * 60_000;
/** The most bytes one pass books from, over all files; the rest waits for the next pass. A file left for its running owner does not count, so it cannot hold the others back. */
const MAX_SCAN_BYTES = 64 * 1024 * 1024;

export type UsageLogScanDeps = Pick<ServerContext, "db" | "cfg" | "adapterMap" | "tasks" | "pricingTable" | "readModel" | "loginKindOf">;

export interface UsageLogScan {
  /** Files read this pass (a file with nothing new is not counted). */
  read: number;
  /** Bytes booked from this pass, over all files. */
  bytes: number;
  booked: number;
  /** The origins of the responses booked this pass, to be filed: those of a Task's shell are left out. */
  origins: OriginSummary[];
  skipped: BookResult["skipped"];
  /** Files left for the next pass: an owner is running, the byte budget is spent, or the read failed. */
  deferred: number;
}

const zeroSkipped = (): BookResult["skipped"] => ({ "before-since": 0, "live-session": 0, already: 0, history: 0 });

/** The most rows of each of the two kinds (differing, equal) `ledgerSessions` returns. */
const SESSION_ROWS = 50;

/** A file's row before anything of it was read: read from here, its sums are all of the file. */
const NOTHING_READ = { offset: 0, state: "", whole: true, session: null, firstTs: null, lastTs: null, totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

/**
 * The file's row with the responses just read added to its totals, whether or not the ledger took them. A file whose
 * responses name more than one session is not whole: its sum is no session's.
 */
function addFileTotals(row: UsageLogFileRow, responses: readonly LoggedResponse[]): UsageLogFileRow {
  const out = { ...row, totals: { ...row.totals } };
  for (const r of responses) {
    out.session ??= r.session;
    if (out.session !== r.session) out.whole = false;
    out.firstTs = Math.min(out.firstTs ?? r.ts, r.ts);
    out.lastTs = Math.max(out.lastTs ?? r.ts, r.ts);
    out.totals.input += r.usage.inputTokens;
    out.totals.output += r.usage.outputTokens;
    out.totals.cacheRead += r.usage.cacheReadTokens;
    out.totals.cacheWrite += r.usage.cacheWriteTokens;
  }
  return out;
}

/** A failure is logged once per file (or Task) and message, not on every pass. */
const reported = new Set<string>();

/** Whether a response belongs to an owner still running: its Task is live, its session is a suggestion turn's, or its folder is a running job's (or under it). */
function ownerRunning(sc: Pick<UsageLogScanDeps, "tasks">, ctx: AttributionContext, r: Pick<LoggedResponse, "runner" | "session" | "cwd">): boolean {
  const task = ctx.tasks.find((t) => t.runner === r.runner && t.runnerSessionId === r.session);
  if (task && sc.tasks.isLive(task.id)) return true;
  if (suggestionRunning(r.runner, r.session)) return true;
  if (!r.cwd) return false;
  const cwd = ctx.real(r.cwd);
  return ctx.jobs.some(
    (j) => j.status === "running" && (within(ctx.real(join(ctx.jobsDir, String(j.id))), cwd) || (j.cwd !== "" && within(ctx.real(j.cwd), cwd))),
  );
}

/**
 * One pass over the record files of every runner that has a reader. The first pass writes the cutoff (`since`): a file last
 * written before it is not read. One that grows later is read from its start, since the reader takes the session's folder
 * from the head of the file; its responses from before the cutoff are left out by `bookLoggedResponses`.
 */
export function scanUsageLogs(sc: UsageLogScanDeps, now = Date.now(), book: typeof bookLoggedResponses = bookLoggedResponses): UsageLogScan {
  const db = sc.db;
  let since = db.usageSince();
  if (since === null) {
    since = now;
    db.startUsageLogScan(now);
  }
  const ctx = attributionContext(db, sc.cfg.home);
  const pricing = sc.pricingTable();
  const out: UsageLogScan = { read: 0, bytes: 0, booked: 0, origins: [], skipped: zeroSkipped(), deferred: 0 };
  const added: Array<{ response: LoggedResponse; taskId: string }> = [];
  let budget = MAX_SCAN_BYTES;
  let cut = false;

  for (const [runner, adapter] of sc.adapterMap) {
    const dir = sc.cfg.runnerLogDirs[runner];
    if (!adapter.usageLog || !dir) continue;
    const listed = adapter.usageLog.files(dir);
    const present = new Set(listed.map((f) => f.path));
    db.forgetUsageLogFiles(db.listUsageLogFiles().filter((f) => f.runner === runner && !present.has(f.path)).map((f) => f.path));

    for (const f of listed) {
      const prev = db.usageLogFile(f.path);
      if (!prev && f.mtimeMs < since) continue; // written before the cutoff: nothing in it is booked
      // a file that shrank was replaced: read it from the start again
      const kept = prev !== null && f.size >= prev.size ? prev : null;
      const from = kept ? kept.offset : 0;
      if (kept && from >= f.size) continue; // nothing new since the last read
      // Every way a file is left for the next pass: its row keeps the position (none = the start) and says there is more,
      // so that its session is not compared meanwhile. `responses` = those read of it and not taken.
      const leave = (responses: readonly LoggedResponse[] = []) => {
        out.deferred++;
        const row = kept ?? { ...NOTHING_READ, session: prev?.session ?? null, path: f.path, runner, scannedAt: now };
        const named = new Set([row.session, ...responses.map((r) => r.session)].filter((s) => s !== null));
        // of two sessions it is neither's, as in addFileTotals
        const own = named.size > 1 ? { whole: false, session: null } : { session: [...named][0] ?? f.session ?? null };
        try {
          db.saveUsageLogFile({ ...row, ...own, size: f.size, mtime: Math.floor(f.mtimeMs) });
        } catch (e) {
          logOnce(f.path, `usage-log: ${f.path} was not marked as unread (${(e as Error).message})`);
        }
      };
      if (budget <= 0) {
        cut = true;
        leave();
        continue;
      }

      let read: ReturnType<typeof adapter.usageLog.read>;
      try {
        read = adapter.usageLog.read(f.path, from, kept ? kept.state : "");
      } catch (e) {
        logOnce(f.path, `usage-log: ${f.path} could not be read (${(e as Error).message}); left for the next pass`);
        leave();
        continue;
      }

      if (read.responses.some((r) => ownerRunning(sc, ctx, r))) {
        leave(read.responses);
        continue;
      }

      // the terminal import's rule for a Claude file: the file's first record's cwd decides, for every record of the file
      const interactive = read.responses.some((r) => r.runner === "claude" && r.interactive && !r.subagent);
      let takenByHistory = false;
      if (runner === "claude" && interactive) {
        let head: string | undefined;
        try {
          head = firstCwd(f.path);
        } catch {
          // gone since the read above: like a file with no cwd
        }
        // a file with no cwd (yet) is not the import's, so it is booked here; if the import takes it later, it takes these rows over
        takenByHistory = inWorkspace(ctx, head ?? null);
      }

      const fresh: typeof added = [];
      try {
        db.sqlite.transaction(() => {
          const b = book(db, read.responses, {
            since,
            ctx,
            pricing,
            readModel: sc.readModel,
            loginKind: (r) => sc.loginKindOf(r),
            terminal: (r) => takenByHistory && r.runner === "claude" && r.interactive && !r.subagent,
            onBooked: (response, taskId) => fresh.push({ response, taskId }),
          });
          // from position 0 the totals start over (a new file, or one that shrank); else they go on from what the row holds
          const sums = from === 0 ? NOTHING_READ : kept!;
          const row = addFileTotals({ ...sums, path: f.path, runner, offset: read.offset, size: f.size, mtime: Math.floor(f.mtimeMs), state: read.state, scannedAt: now }, read.responses);
          // with no response yet the path may still say whose it is
          db.saveUsageLogFile({ ...row, session: row.session ?? f.session ?? null });
          out.booked += b.booked;
          for (const k of Object.keys(b.skipped) as Array<keyof BookResult["skipped"]>) out.skipped[k] += b.skipped[k];
        })();
      } catch (e) {
        logOnce(f.path, `usage-log: ${f.path} was not booked (${(e as Error).message}); left for the next pass`);
        leave(read.responses);
        continue;
      }
      added.push(...fresh); // only what the transaction committed
      out.read++;
      out.bytes += read.offset - from;
      budget -= read.offset - from;
    }
  }
  if (!cut) db.finishUsageLogScan(now);
  // what a Task's shell started is not filed: the app did not start it, so there is no start of its own to fix
  out.origins = summarizeOrigins(added.filter(({ response, taskId }) => shellTask(response.cwd, ctx) !== taskId));
  return out;
}

/**
 * Books the turns a daemon died in, at the next daemon's start and before anything resumes: a resumed session's cumulative
 * report does not hold them, and the scan leaves out a session once it has a row of the app's. Of each Task's session (its
 * subagents' files too) it takes each response written after the app's row of the last ended turn, except a subagent's that
 * a row of its own turn's end holds and what the terminal import takes. Where the runner's own total holds them too (it
 * exited by itself, the daemon alone died), the next report grows from that total (`bookRunningTotal`).
 * Nothing is filed, and no file's read position moves. A file that cannot be read is logged and left out, and so is a Task
 * that fails. Returns how many it booked.
 */
export function bookCutTurns(sc: UsageLogScanDeps, taskIds: readonly string[]): number {
  const db = sc.db;
  const since = db.usageSince();
  const tasks = taskIds.map((id) => db.getTask(id)).filter((t): t is Task => !!t && t.executionMode !== "cloud" && !!t.runnerSessionId);
  if (since === null || tasks.length === 0) return 0;
  let ctx: ReturnType<typeof attributionContext> | undefined;
  const listings = new Map<RunnerId, ReturnType<UsageLogReader["files"]>>();
  let booked = 0;
  for (const task of tasks) {
    const session = task.runnerSessionId!;
    const reader = sc.adapterMap.get(task.runner)?.usageLog;
    const dir = sc.cfg.runnerLogDirs[task.runner];
    if (!reader || !dir) continue;
    try {
      const c = (ctx ??= attributionContext(db, sc.cfg.home));
      let listed = listings.get(task.runner);
      if (!listed) listings.set(task.runner, (listed = reader.files(dir)));
      const files: LoggedResponse[][] = [];
      for (const f of listed) {
        if (f.mtimeMs < since) continue; // nothing in it is booked, as in the scan
        // a file neither its path nor an earlier pass names (a new Codex one) is read: its records name the session
        const named = f.session ?? db.usageLogFile(f.path)?.session;
        if (named && named !== session) continue;
        try {
          files.push(readWhole(reader, f.path).responses.filter((r) => r.session === session));
        } catch (e) {
          logOnce(`${task.id} ${f.path}`, `usage-log: ${f.path} could not be read (${(e as Error).message}); left out of the cut turn of ${task.id}`);
        }
      }
      booked += db.sqlite.transaction(() => {
        const ended = db.lastTurnRowTs(task.runner, session, task.id) ?? -1;
        const imported = db.getHistoryImport(session) !== null;
        const subagentRows = db.liveRowsAfter(task.runner, session, ended);
        // one an earlier start booked is in no row: it must not be taken for a reported one of the same size
        const unbooked = (r: LoggedResponse) => r.subagent && r.ts > ended && !db.responseBooked(r.runner, r.responseId);
        const held = new Set(files.flatMap((rs) => [...heldByRows(rs.filter(unbooked), subagentRows)]));
        const covered = (r: LoggedResponse) => r.ts <= ended || held.has(r) || (imported && r.interactive);
        return bookLoggedResponses(db, files.flat(), { since, ctx: c, pricing: sc.pricingTable(), readModel: sc.readModel, loginKind: (r) => sc.loginKindOf(r), covered }).booked;
      })();
    } catch (e) {
      logOnce(task.id, `usage-log: the cut turn of ${task.id} was not booked (${(e as Error).message})`);
    }
  }
  return booked;
}

/** The newest running total the runner saved in the record of the Task's session, empty where it saved none; undefined where no record can be read. */
export function savedTotalOf(sc: Pick<UsageLogScanDeps, "adapterMap" | "cfg">, task: Task): SavedTotal["usage"] | undefined {
  const reader = sc.adapterMap.get(task.runner)?.usageLog;
  const dir = sc.cfg.runnerLogDirs[task.runner];
  if (!reader || !dir) return undefined;
  let newest: SavedTotal | undefined;
  let found = false;
  try {
    for (const f of reader.files(dir)) {
      if (f.session !== task.runnerSessionId) continue;
      const { saved } = readWhole(reader, f.path);
      found = true;
      if (saved && saved.ts >= (newest?.ts ?? 0)) newest = saved;
    }
  } catch (e) {
    logOnce(task.id, `usage-log: the total saved in the record of ${task.id} could not be read (${(e as Error).message})`);
    return undefined;
  }
  return found ? (newest?.usage ?? []) : undefined;
}

/** A record file from its start to its last complete line. */
function readWhole(reader: UsageLogReader, path: string): { responses: LoggedResponse[]; saved?: SavedTotal } {
  const responses: LoggedResponse[] = [];
  let saved: SavedTotal | undefined;
  let from = 0;
  let state = "";
  for (;;) {
    const read = reader.read(path, from, state);
    for (const r of read.responses) responses.push(r);
    saved = read.saved ?? saved;
    if (read.offset <= from) return { responses, saved }; // the end, or a line still being written
    from = read.offset;
    state = read.state;
  }
}

/** The sessions of the last `days` JST days (as `ledgerModels`), the ledger's live rows beside the records' totals (`compareSessions`). */
export function ledgerSessions(sc: Pick<UsageLogScanDeps, "db" | "cfg" | "tasks">, days: number, now = Date.now()): LedgerSessionCompare {
  const ctx = attributionContext(sc.db, sc.cfg.home);
  return compareSessions(sc.db.ledgerSessionRows(), sc.db.loggedSessionTotals(), {
    from: jstDayStart(now, days - 1),
    since: sc.db.usageSince() ?? Infinity,
    scannedAt: sc.db.usageScannedAt() ?? -Infinity,
    // a session's folder is not kept: a running job is known by its files being left unread, not here
    owned: (runner, session) => ownerRunning(sc, ctx, { runner, session, cwd: null }),
    unnamed: sc.db.unreadUnnamedLogs(),
    slack: USAGE_LOG_MS,
    limit: SESSION_ROWS,
  });
}

function logOnce(subject: string, message: string) {
  const key = `${subject}\n${message}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.error(message);
}

/** One pass, and the filing of its new origins: the scan is done when this returns, the filing when `filed` resolves. */
export function scanAndFile(sc: UsageLogScanDeps & Pick<ServerContext, "startRequestTask">, now = Date.now()): { scan: UsageLogScan; filed: Promise<void> } {
  const scan = scanUsageLogs(sc, now);
  const filed = fileOrigins(sc, scan.origins, now).catch((e) => console.error(`usage-log: the origins were not filed: ${(e as Error).message}`));
  return { scan, filed };
}

/** The timer of the scan. Off where the daemon decides nothing (a work machine, a candidate). */
export function startUsageLog(sc: UsageLogScanDeps & Pick<ServerContext, "startRequestTask">, everyMs: number): NodeJS.Timeout | null {
  if (decidesNothing(sc.cfg)) return null;
  const timer = setInterval(() => {
    try {
      const { scan: s } = scanAndFile(sc);
      console.log(
        `usage-log: ${s.read} file(s) read (${s.bytes} bytes) at ${new Date().toISOString()}, ${s.booked} response(s) booked, skipped ${JSON.stringify(s.skipped)}, ${s.deferred} deferred`,
      );
    } catch (e) {
      console.error(`usage-log: scan failed: ${(e as Error).message}`);
    }
  }, everyMs);
  timer.unref();
  return timer;
}
