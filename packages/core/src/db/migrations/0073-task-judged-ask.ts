import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the question and choices the judge took from a Task's last reply: JSON `{statusAt, question, choices}`, NULL when none
  const cols = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "judged_ask")) db.exec("ALTER TABLE tasks ADD COLUMN judged_ask TEXT");
}

export const migration: Migration = { number: 73, name: "task-judged-ask", run };
