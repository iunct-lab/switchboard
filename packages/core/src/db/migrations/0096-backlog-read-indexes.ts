import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

// The reads every list and ask of the backlog makes (db/backlog.ts, db/jobs.ts). Each query names its index's expression and
// WHERE as written here.
function run(db: Database) {
  db.exec("CREATE INDEX IF NOT EXISTS backlog_operations_target_id ON backlog_operations (target)");
  db.exec("CREATE INDEX IF NOT EXISTS backlog_operations_remote_id ON backlog_operations (remote_id) WHERE remote_id IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS backlog_operations_create ON backlog_operations (service, host, repository, id, remote_id, task_id) WHERE kind = 'create'");
  db.exec("CREATE INDEX IF NOT EXISTS backlog_operations_heading ON backlog_operations (service, host, repository, substr(ltrim(json_extract(payload, '$.body'), char(9, 10, 13, 32)), 1, 4), seq) WHERE kind = 'comment'");
  db.exec("CREATE INDEX IF NOT EXISTS jobs_kind_ended ON jobs (kind, ended_at)");
}

export const migration: Migration = { number: 96, name: "backlog-read-indexes", run };
