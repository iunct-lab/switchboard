import type { Database } from "bun:sqlite";
import type { Columns, Migration } from "../migration.ts";

function run(db: Database, columns: Columns) {
  // the runner's session the row's usage belongs to, and the runner's id for one API response (a row read from the runner's own record); NULL = the row has neither (the rows before this)
  const cols = columns("ledger");
  if (!cols.has("session")) db.exec("ALTER TABLE ledger ADD COLUMN session TEXT");
  if (!cols.has("response_id")) db.exec("ALTER TABLE ledger ADD COLUMN response_id TEXT");
  // one row per runner's response: a response read twice (a record read again after a restart) is one row
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ledger_response ON ledger (runner, response_id) WHERE response_id IS NOT NULL");
  // the session's rows: whether a session already has a row the app wrote (sessionHasLiveRow); only the rows with a session are in it
  db.exec("CREATE INDEX IF NOT EXISTS ledger_session ON ledger (runner, session) WHERE session IS NOT NULL");
  // the record files read for the ledger: how far each has been read (the same shape as history_imports)
  db.exec("CREATE TABLE IF NOT EXISTS usage_log_files (path TEXT PRIMARY KEY, runner TEXT NOT NULL, offset INTEGER NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL DEFAULT '', scanned_at INTEGER NOT NULL)");
}

export const migration: Migration = { number: 84, name: "ledger-session", run };
