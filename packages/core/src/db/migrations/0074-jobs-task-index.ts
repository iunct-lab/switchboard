import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // a Task's newest merge verdict (`lastGateJobs`) is read for every Task that needs the person, each time the questions are made
  db.exec("CREATE INDEX IF NOT EXISTS jobs_task ON jobs (task_id, kind)");
}

export const migration: Migration = { number: 74, name: "jobs-task-index", run };
