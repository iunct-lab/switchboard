import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the newest stop report a Task wrote that could not be read: JSON `{at, why}`, NULL when none
  const cols = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "stop_unread")) db.exec("ALTER TABLE tasks ADD COLUMN stop_unread TEXT");
}

export const migration: Migration = { number: 75, name: "task-stop-unread", run };
