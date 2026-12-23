import type { Database } from "bun:sqlite";
import type { Columns, Migration } from "../migration.ts";

function run(db: Database, columns: Columns) {
  // what a record file holds, summed by the scan, to put beside the ledger's rows of its session. The rows there are now
  // keep whole = 0: what was read of them before was not summed, so they are never compared
  const cols = columns("usage_log_files");
  const add = (name: string, type: string) => {
    if (!cols.has(name)) db.exec(`ALTER TABLE usage_log_files ADD COLUMN ${name} ${type}`);
  };
  add("whole", "INTEGER NOT NULL DEFAULT 0");
  add("mtime", "INTEGER");
  add("session", "TEXT");
  add("first_ts", "INTEGER");
  add("last_ts", "INTEGER");
  for (const name of ["input_tokens", "output_tokens", "cache_read", "cache_write"]) add(name, "INTEGER NOT NULL DEFAULT 0");
}

export const migration: Migration = { number: 86, name: "usage-log-totals", run };
