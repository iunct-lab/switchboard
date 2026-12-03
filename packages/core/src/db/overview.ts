/** The summary of a Task's situation (docs/design/task-overview.md): the newest one, no history. */

import { OverviewSummary, RunnerId } from "@switchboard/protocol";
import type { StoredTaskSummary } from "@switchboard/protocol";
import { ExperimentQueries } from "./experiments.ts";
import { safeJson } from "./util.ts";

interface Raw {
  seq: number | null;
  at: number | null;
  by: string | null;
  json: string | null;
  error: string | null;
  error_at: number | null;
}

/** The summary of a Task's situation. One link of the chain of classes that ends in `Db` (db.ts): the methods are reached as `db.<method>()`. */
export class OverviewQueries extends ExperimentQueries {
  /** The newest summary of a Task with the record it read and the last failed try; null = none was tried yet. */
  taskSummary(taskId: string): StoredTaskSummary | null {
    const r = this.sqlite.query("SELECT seq, at, by, json, error, error_at FROM task_summaries WHERE task_id = ?").get(taskId) as Raw | null;
    if (!r) return null;
    const parsed = r.json ? OverviewSummary.safeParse(safeJson<unknown>(r.json, null)) : null;
    const [runner, ...model] = (r.by ?? "").split(":");
    const id = RunnerId.safeParse(runner);
    return { summary: parsed?.success ? parsed.data : null, seq: r.seq ?? 0, at: r.at ?? 0, by: id.success ? { runner: id.data, model: model.join(":") } : null, error: r.error, errorAt: r.error_at };
  }

  /**
   * Keep a summary unless one that read later records is kept already (a slow answer finishing after a newer one must not
   * replace it). Returns whether it was written; a kept error is cleared by it.
   */
  saveTaskSummary(taskId: string, row: { summary: OverviewSummary; seq: number; at: number; by: { runner: RunnerId; model: string } }): boolean {
    const r = this.sqlite
      .query(
        `INSERT INTO task_summaries (task_id, seq, at, by, json, error, error_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(task_id) DO UPDATE SET seq = excluded.seq, at = excluded.at, by = excluded.by, json = excluded.json, error = NULL, error_at = NULL
         WHERE task_summaries.json IS NULL OR task_summaries.seq IS NULL OR task_summaries.seq <= excluded.seq`,
      )
      .run(taskId, row.seq, row.at, `${row.by.runner}:${row.by.model}`, JSON.stringify(row.summary));
    return r.changes > 0;
  }

  /** The last try failed: the summary before it stays. */
  saveTaskSummaryError(taskId: string, error: string, at: number): void {
    this.sqlite
      .query("INSERT INTO task_summaries (task_id, error, error_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET error = excluded.error, error_at = excluded.error_at")
      .run(taskId, error, at);
  }

  /** Tool calls recorded after `seq`. */
  toolCallsAfter(taskId: string, seq: number): number {
    const r = this.sqlite.query(`SELECT count(*) AS n FROM events WHERE task_id = ? AND seq > ? AND substr(json, 1, 16) = '{"t":"tool.call"'`).get(taskId, seq) as { n: number };
    return r.n;
  }
}
