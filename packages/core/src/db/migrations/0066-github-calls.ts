import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // one row per call the daemon made to GitHub, with what asked for it (github-calls.ts)
  db.exec(
    "CREATE TABLE IF NOT EXISTS github_calls (at INTEGER NOT NULL, op TEXT NOT NULL, kind TEXT NOT NULL, host TEXT NOT NULL, repo TEXT, trigger TEXT NOT NULL, task_id TEXT, ok INTEGER NOT NULL, failure TEXT, cost INTEGER, remaining INTEGER, resource TEXT, reset_at INTEGER)",
  );
  db.exec("CREATE INDEX IF NOT EXISTS github_calls_at ON github_calls (at)");
}

export const migration: Migration = { number: 66, name: "github-calls", run };
