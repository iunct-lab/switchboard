/** The runner's own record files read for the ledger: how far each has been read, and whether a session already has rows the app wrote. */

import type { RunnerId } from "@switchboard/protocol";
import { OverviewQueries } from "./overview.ts";

/** One row of usage_log_files: a record file and how far the ledger has read it. `state` is the reader's own state (opaque here). */
export interface UsageLogFileRow {
  path: string;
  runner: RunnerId;
  offset: number;
  size: number;
  state: string;
  scannedAt: number;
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
        `INSERT INTO usage_log_files (path, runner, offset, size, state, scanned_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET runner = excluded.runner, offset = excluded.offset, size = excluded.size, state = excluded.state, scanned_at = excluded.scanned_at`,
      )
      .run(row.path, row.runner, row.offset, row.size, row.state, row.scannedAt);
  }

  listUsageLogFiles(): UsageLogFileRow[] {
    return (this.sqlite.query("SELECT * FROM usage_log_files ORDER BY path").all() as UsageLogFileDbRow[]).map(rowToUsageLogFile);
  }

  /**
   * Whether a row the app wrote belongs to this runner's session. A row the reader booked always has a `response_id`
   * (only the reader sets it), so the test is on that column, not on `source`: an unpriced reader row's source is
   * `unpriced`, and it must not count as the app's. The reader leaves such a session's usage to the row the app wrote,
   * so it is not counted twice.
   */
  sessionHasLiveRow(runner: RunnerId, session: string): boolean {
    return this.sqlite.query("SELECT 1 FROM ledger WHERE runner = ? AND session = ? AND response_id IS NULL LIMIT 1").get(runner, session) !== null;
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
    this.setSetting("usageLog", { since });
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
}

function rowToUsageLogFile(r: UsageLogFileDbRow): UsageLogFileRow {
  return { path: r.path, runner: r.runner, offset: r.offset, size: r.size, state: r.state ?? "", scannedAt: r.scanned_at };
}
