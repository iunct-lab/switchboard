import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

// the id a record made here had first, kept when the service gives it its own (setBacklogOperationResult)
function run(db: Database) {
  const cols = new Set((db.query("PRAGMA table_info(backlog_records)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!cols.has("first_id")) db.exec("ALTER TABLE backlog_records ADD COLUMN first_id TEXT");
}

export const migration: Migration = { number: 90, name: "backlog-record-first-id", run };
