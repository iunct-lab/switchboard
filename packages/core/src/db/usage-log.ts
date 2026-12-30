/** The runner's own record files read for the ledger: how far each has been read, and whether a session already has rows the app wrote. */

import { type LedgerTokens, type RunnerId, UNNAMED_TASK_ID } from "@switchboard/protocol";
import { ABORTED_AT_START } from "../task-status.ts";
import { OverviewQueries } from "./overview.ts";

/** One row of usage_log_files: a record file and how far the ledger has read it. `state` is the reader's own state (opaque here). */
export interface UsageLogFileRow {
  path: string;
  runner: RunnerId;
  offset: number;
  size: number;
  state: string;
  scannedAt: number;
  /** The totals below are all of the file: read from position 0, and one session only. */
  whole: boolean;
  /** The file's last write (epoch ms), as of the last listing that had something to read; null in a row older than the column. */
  mtime: number | null;
  /** The session of the file's responses; null until one is known. */
  session: string | null;
  firstTs: number | null;
  lastTs: number | null;
  totals: LedgerTokens;
}

/** A session's rows in the ledger: those the app wrote (`live`), and the total tokens of those read from the records (`pickedTokens`). */
export interface LedgerSessionRows {
  runner: RunnerId;
  session: string;
  taskId: string | null;
  title: string | null;
  /** A job's row (`source = 'job'`) is among them. */
  job: boolean;
  live: LedgerTokens;
  /** The newest row the app wrote; null = it wrote none. */
  liveTs: number | null;
  pickedTokens: number;
  lastTs: number;
}

/** A record file with something unread whose session is not known, and its last write (null = not kept). */
export interface UnnamedLog {
  runner: RunnerId;
  mtime: number | null;
}

/** A session's record files, summed. The times are null while no response of it was summed. */
export interface LoggedSessionTotals {
  runner: RunnerId;
  session: string;
  log: LedgerTokens;
  firstTs: number | null;
  lastTs: number | null;
  /** Every file of it was summed from its start. */
  whole: boolean;
  /** Every file of it has been read to its end. */
  read: boolean;
}

/** The record files read for the ledger. One link of the chain of classes that ends in `Db` (db.ts): the methods are reached as `db.<method>()`. */
export class UsageLogQueries extends OverviewQueries {
  /* ---------- usage log files: the runner's own records read for the ledger ---------- */

  usageLogFile(path: string): UsageLogFileRow | null {
    const r = this.sqlite.query("SELECT * FROM usage_log_files WHERE path = ?").get(path) as UsageLogFileDbRow | null;
    return r ? rowToUsageLogFile(r) : null;
  }

  saveUsageLogFile(row: UsageLogFileRow) {
    this.sqlite
      .query(
        `INSERT INTO usage_log_files (path, runner, offset, size, state, scanned_at, whole, mtime, session, first_ts, last_ts, input_tokens, output_tokens, cache_read, cache_write)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET runner = excluded.runner, offset = excluded.offset, size = excluded.size, state = excluded.state, scanned_at = excluded.scanned_at,
           whole = excluded.whole, mtime = excluded.mtime, session = excluded.session, first_ts = excluded.first_ts, last_ts = excluded.last_ts,
           input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cache_read = excluded.cache_read, cache_write = excluded.cache_write`,
      )
      .run(row.path, row.runner, row.offset, row.size, row.state, row.scannedAt, row.whole ? 1 : 0, row.mtime, row.session, row.firstTs, row.lastTs, row.totals.input, row.totals.output, row.totals.cacheRead, row.totals.cacheWrite);
  }

  listUsageLogFiles(): UsageLogFileRow[] {
    return (this.sqlite.query("SELECT * FROM usage_log_files ORDER BY path").all() as UsageLogFileDbRow[]).map(rowToUsageLogFile);
  }

  /**
   * Whether a row the app wrote belongs to this runner's session. A row the reader booked always has a `response_id`
   * (only the reader sets it), so the test is on that column, not on `source`: an unpriced reader row's source is
   * `unpriced`, and it must not count as the app's. The scan leaves such a session's usage to the row the app wrote,
   * so it is not counted twice.
   */
  sessionHasLiveRow(runner: RunnerId, session: string): boolean {
    return this.sqlite.query("SELECT 1 FROM ledger WHERE runner = ? AND session = ? AND response_id IS NULL LIMIT 1").get(runner, session) !== null;
  }

  /**
   * When the app's row of the session's last ended turn was written, null where none ended: a running total's row (written at
   * a turn's end only); else, in a session of no terminal import (whose rows and ends are the terminal's), one no newer
   * than the Task's last `session.end` (a start's own abort is not a turn's end).
   */
  lastTurnRowTs(runner: RunnerId, session: string, taskId: string): number | null {
    const end = this.getHistoryImport(session)
      ? null
      : (this.sqlite
          .query(`SELECT MAX(ts) AS ts FROM events WHERE task_id = ? AND substr(json, 1, 19) = '{"t":"session.end",' AND COALESCE(json_extract(json, '$.summary'), '') NOT LIKE ? || '%'`)
          .get(taskId, ABORTED_AT_START) as { ts: number | null }).ts;
    const row = this.sqlite
      .query("SELECT MAX(ts) AS ts FROM ledger WHERE runner = ? AND session = ? AND response_id IS NULL AND (reported_total IS NOT NULL OR ts <= ?)")
      .get(runner, session, end ?? -1) as { ts: number | null };
    return row.ts;
  }

  /**
   * Whether a turn of the session was booked from its records since the Task's last running total of this model, by a daemon
   * started after it: the runner's process is a new one, and its total goes on from what the runner saved, not from that row.
   */
  bookedSinceTotal(runner: RunnerId, session: string, taskId: string, model: string | null): boolean {
    const last = this.sqlite
      .query("SELECT id, ts FROM ledger WHERE task_id = ? AND model IS ? AND reported_total IS NOT NULL AND json_extract(reported_total, '$.migrated') IS NULL ORDER BY id DESC LIMIT 1")
      .get(taskId, model) as { id: number; ts: number } | null;
    const booked = this.sqlite.query("SELECT 1 FROM ledger WHERE runner = ? AND session = ? AND response_id IS NOT NULL AND id > ? LIMIT 1").get(runner, session, last?.id ?? 0);
    if (!booked || !last) return booked !== null;
    return this.sqlite.query("SELECT 1 FROM daemon_runs WHERE started_at >= ? LIMIT 1").get(last.ts) !== null;
  }

  /** The tokens of the rows the app wrote for the session after `after`, oldest first: past its last ended turn, each is one subagent's turn. */
  liveRowsAfter(runner: RunnerId, session: string, after: number): LedgerTokens[] {
    return this.sqlite
      .query("SELECT input_tokens AS input, output_tokens AS output, cache_read AS cacheRead, cache_write AS cacheWrite FROM ledger WHERE runner = ? AND session = ? AND response_id IS NULL AND ts > ? ORDER BY id")
      .all(runner, session, after) as LedgerTokens[];
  }

  /**
   * The ledger's rows summed per session, without the rows of another machine's Tasks (its records are not on this one).
   * The Task is that of the session's newest row.
   */
  ledgerSessionRows(): LedgerSessionRows[] {
    const rows = this.sqlite
      .query(
        `SELECT l.runner, l.session, l.task_id AS taskId, t.title, MAX(l.source = 'job') AS job, l.response_id IS NULL AS live, MAX(l.ts) AS lastTs,
                SUM(l.input_tokens) AS input, SUM(l.output_tokens) AS output, SUM(l.cache_read) AS cacheRead, SUM(l.cache_write) AS cacheWrite
         FROM ledger l LEFT JOIN tasks t ON t.id = l.task_id
         WHERE l.session IS NOT NULL AND t.machine IS NULL
         GROUP BY l.runner, l.session, l.task_id, l.response_id IS NULL ORDER BY lastTs`,
      )
      .all() as Array<{ runner: RunnerId; session: string; taskId: string; title: string | null; job: number; live: number; lastTs: number } & LedgerTokens>;
    const out = new Map<string, LedgerSessionRows>();
    for (const r of rows) {
      const key = `${r.runner} ${r.session}`;
      let s = out.get(key);
      if (!s) out.set(key, (s = { runner: r.runner, session: r.session, taskId: null, title: null, job: false, live: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, liveTs: null, pickedTokens: 0, lastTs: 0 }));
      // oldest first: the last one read is the newest
      s.lastTs = r.lastTs;
      if (r.taskId !== UNNAMED_TASK_ID) [s.taskId, s.title] = [r.taskId, r.title];
      if (r.job) s.job = true;
      if (!r.live) {
        s.pickedTokens += r.input + r.output + r.cacheRead + r.cacheWrite;
        continue;
      }
      s.liveTs = r.lastTs;
      s.live.input += r.input;
      s.live.output += r.output;
      s.live.cacheRead += r.cacheRead;
      s.live.cacheWrite += r.cacheWrite;
    }
    return [...out.values()];
  }

  /** The record files' totals summed per session (a subagent's file names its parent's). A file whose session is not known is in none. */
  loggedSessionTotals(): LoggedSessionTotals[] {
    return (
      this.sqlite
        .query(
          `SELECT runner, session, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite,
                  MIN(first_ts) AS firstTs, MAX(last_ts) AS lastTs, MIN(whole) AS whole, MIN(offset >= size) AS read
           FROM usage_log_files WHERE session IS NOT NULL GROUP BY runner, session`,
        )
        .all() as Array<{ runner: RunnerId; session: string; firstTs: number | null; lastTs: number | null; whole: number; read: number } & LedgerTokens>
    ).map((r) => ({ runner: r.runner, session: r.session, log: { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite }, firstTs: r.firstTs, lastTs: r.lastTs, whole: r.whole === 1, read: r.read === 1 }));
  }

  /** The record files with something unread whose session is not known. */
  unreadUnnamedLogs(): UnnamedLog[] {
    return this.sqlite.query("SELECT runner, mtime FROM usage_log_files WHERE session IS NULL AND offset < size").all() as UnnamedLog[];
  }

  /** Whether the reader has booked this response. */
  responseBooked(runner: RunnerId, responseId: string): boolean {
    return this.sqlite.query("SELECT 1 FROM ledger WHERE runner = ? AND response_id = ?").get(runner, responseId) !== null;
  }

  /**
   * Gives the rows the reader booked for a session to the Task made for that session (its subagents' too), as `attributeCwd`
   * names a session's own Task before any folder's. Only the Task changes, not the amounts.
   */
  claimBookedSession(runner: RunnerId, session: string, taskId: string) {
    this.sqlite.query("UPDATE ledger SET task_id = ? WHERE runner = ? AND session = ? AND response_id IS NOT NULL").run(taskId, runner, session);
  }

  /** The cutoff of the usage-log scan (epoch ms), null before the first scan: the first scan writes it once (`startUsageLogScan`). */
  usageSince(): number | null {
    const v = this.getSetting<{ since?: unknown } | null>("usageLog", null);
    return v && typeof v.since === "number" && Number.isFinite(v.since) ? v.since : null;
  }

  startUsageLogScan(since: number) {
    // the setting also holds `filed`, the origins already filed as requests: it stays
    this.setSetting("usageLog", { ...this.getSetting<object | null>("usageLog", null), since });
  }

  /** When the last pass that reached the end of the listings started (epoch ms), null before one has. */
  usageScannedAt(): number | null {
    const v = this.getSetting<{ scannedAt?: unknown } | null>("usageLog", null);
    return v && typeof v.scannedAt === "number" ? v.scannedAt : null;
  }

  finishUsageLogScan(scannedAt: number) {
    this.setSetting("usageLog", { ...this.getSetting<object | null>("usageLog", null), scannedAt });
  }

  /** Forgets the files that no longer exist (their rows are kept: the ledger's rows are not removed with the record). */
  forgetUsageLogFiles(paths: readonly string[]) {
    const del = this.sqlite.query("DELETE FROM usage_log_files WHERE path = ?");
    for (const p of paths) del.run(p);
  }
}

interface UsageLogFileDbRow {
  path: string;
  runner: RunnerId;
  offset: number;
  size: number;
  state: string | null;
  scanned_at: number;
  whole: number;
  mtime: number | null;
  session: string | null;
  first_ts: number | null;
  last_ts: number | null;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
}

function rowToUsageLogFile(r: UsageLogFileDbRow): UsageLogFileRow {
  return {
    path: r.path,
    runner: r.runner,
    offset: r.offset,
    size: r.size,
    state: r.state ?? "",
    scannedAt: r.scanned_at,
    whole: r.whole === 1,
    mtime: r.mtime,
    session: r.session,
    firstTs: r.first_ts,
    lastTs: r.last_ts,
    totals: { input: r.input_tokens, output: r.output_tokens, cacheRead: r.cache_read, cacheWrite: r.cache_write },
  };
}
