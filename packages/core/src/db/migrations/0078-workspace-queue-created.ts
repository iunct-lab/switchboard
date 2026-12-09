import type { Database } from "bun:sqlite";
import type { Columns, Migration } from "../migration.ts";

function run(db: Database, columns: Columns) {
  const wsCols = columns("workspaces");
  // off for every workspace there is: the person turns it on per workspace (the queue takes what the app created)
  if (!wsCols.has("queue_created")) db.exec("ALTER TABLE workspaces ADD COLUMN queue_created INTEGER NOT NULL DEFAULT 0");
}

export const migration: Migration = { number: 78, name: "workspace-queue-created", run };
