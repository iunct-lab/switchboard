import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the artifact registrations a Task's fence was refused and the Task has not been told yet: JSON `[{path, why}]`, NULL when none
  const cols = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "artifact_refusals")) db.exec("ALTER TABLE tasks ADD COLUMN artifact_refusals TEXT");
}

export const migration: Migration = { number: 72, name: "artifact-refusals", run };
