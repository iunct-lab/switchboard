import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // 1 = the reply or prompt waiting for a run slot is not the person's words (another Task's or the daemon's turn): it is handed
  // to the runner marked so when the slot frees. A row already waiting counts as 0 (the person's words, as before).
  const cols = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "queued_synthetic")) db.exec("ALTER TABLE tasks ADD COLUMN queued_synthetic INTEGER NOT NULL DEFAULT 0");
}

export const migration: Migration = { number: 80, name: "queued-synthetic", run };
