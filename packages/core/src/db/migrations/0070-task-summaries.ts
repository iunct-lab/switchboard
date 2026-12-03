import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the newest summary of a Task's situation: one row per Task, no history. `seq` is the last record it read; a failed try
  // sets `error` and leaves the summary before it in `json`
  db.exec("CREATE TABLE IF NOT EXISTS task_summaries (task_id TEXT PRIMARY KEY, seq INTEGER, at INTEGER, by TEXT, json TEXT, error TEXT, error_at INTEGER)");
}

export const migration: Migration = { number: 70, name: "task-summaries", run };
