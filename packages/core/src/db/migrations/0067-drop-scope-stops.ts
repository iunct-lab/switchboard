import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the records of a refused step for a file outside the Task's body: nothing has been written to them since the sentence
  // that let a Task widen its body was removed, and nothing reads them. Dropped, rows and all
  db.exec("DROP TABLE IF EXISTS task_scope_stops");
  db.exec("DROP TABLE IF EXISTS merge_scope_stops");
}

export const migration: Migration = { number: 67, name: "drop-scope-stops", run };
