import type { Database } from "bun:sqlite";
import type { Columns, Migration } from "../migration.ts";

function run(db: Database, columns: Columns) {
  // when the person pinned a report to Insights' band (NULL = not pinned); a pinned report starts no request as an app
  if (!columns("artifacts").has("pinned_at")) db.exec("ALTER TABLE artifacts ADD COLUMN pinned_at INTEGER");
}

export const migration: Migration = { number: 82, name: "artifact-pinned", run };
