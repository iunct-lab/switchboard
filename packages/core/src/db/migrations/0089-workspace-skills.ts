import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the skills added to a workspace (workspace-skills.ts)
  db.exec(
    "CREATE TABLE IF NOT EXISTS workspace_skills (workspace_id TEXT NOT NULL, name TEXT NOT NULL, sample TEXT, files TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, name))",
  );
}

export const migration: Migration = { number: 89, name: "workspace-skills", run };
