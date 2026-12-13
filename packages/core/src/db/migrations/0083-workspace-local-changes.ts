import type { Database } from "bun:sqlite";
import type { Columns, Migration } from "../migration.ts";

function run(db: Database, columns: Columns) {
  // off for every workspace: its changes are PRs unless the person turns the local changes on (the GitHub outage rule stays)
  if (!columns("workspaces").has("local_changes")) db.exec("ALTER TABLE workspaces ADD COLUMN local_changes INTEGER NOT NULL DEFAULT 0");
}

export const migration: Migration = { number: 83, name: "workspace-local-changes", run };
