import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

// whether a stage Task still waits on a running job is asked for every backlog item; without this each ask read all of jobs
function run(db: Database) {
  db.exec("CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, task_id)");
}

export const migration: Migration = { number: 87, name: "jobs-status-index", run };
