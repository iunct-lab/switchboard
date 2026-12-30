import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // what the person was told had moved (conductor-nudges.ts)
  db.exec(
    "CREATE TABLE IF NOT EXISTS nudges (id TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT, ask_id TEXT, schedule_id TEXT, workspace_id TEXT, title TEXT NOT NULL, detail TEXT NOT NULL, auto INTEGER NOT NULL, at INTEGER NOT NULL, raised_at INTEGER NOT NULL, raises INTEGER NOT NULL, read_at INTEGER, done_at INTEGER, mark TEXT NOT NULL, gone_at INTEGER)",
  );
}

export const migration: Migration = { number: 94, name: "nudges", run };
