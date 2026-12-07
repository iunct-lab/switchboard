import type { Database } from "bun:sqlite";
import type { Columns, Migration } from "../migration.ts";

function run(db: Database, columns: Columns) {
  const wsCols = columns("workspaces");
  // on for every workspace there is: the development flow is switched off by the person, per workspace
  if (!wsCols.has("dev_flow")) db.exec("ALTER TABLE workspaces ADD COLUMN dev_flow INTEGER NOT NULL DEFAULT 1");
}

export const migration: Migration = { number: 76, name: "workspace-dev-flow", run };
