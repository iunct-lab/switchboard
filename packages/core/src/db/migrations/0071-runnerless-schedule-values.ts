import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // a schedule that starts no runner holds no model, thinking effort or budget (the scheduler refuses one sent for it).
  // Rows written before that rule may carry them; they are emptied, so no row says something that nothing reads
  db.query("UPDATE schedules SET model = '', effort = '', budget_usd = NULL WHERE action IN ('backlog-next', 'secret-scan', 'approval-window') AND (model != '' OR effort != '' OR budget_usd IS NOT NULL)").run();
}

export const migration: Migration = { number: 71, name: "runnerless-schedule-values", run };
