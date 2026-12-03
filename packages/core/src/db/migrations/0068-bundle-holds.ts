import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the one hold (`bundle.hold`) becomes a list of holds, one per workspace (`bundle.holds`): the workspace comes from the
  // hold's Task ("不明" when the Task is gone). A value that is not an object goes in as it is, as one element: the reader
  // takes it for a hold it cannot read, which holds promotion as before. Null (no hold) leaves an empty list. The old row stays where it is
  // (settings rows are not deleted by a migration) and nothing reads it any more, so the move happens once: when `bundle.holds` is
  // there, it is the record, and a later start must not write the old value over holds made or released since
  if (db.query("SELECT 1 FROM settings WHERE key = 'bundle.holds'").get()) return;
  const row = db.query("SELECT json FROM settings WHERE key = 'bundle.hold'").get() as { json: string } | null;
  if (!row) return;
  let value: unknown = null;
  try { value = JSON.parse(row.json); } catch { value = row.json; }
  let holds: unknown[] = [];
  if (value !== null) {
    const taskId = typeof value === "object" && !Array.isArray(value) ? (value as { taskId?: unknown }).taskId : undefined;
    const task = typeof taskId === "string" ? db.query("SELECT workspace_id FROM tasks WHERE id = ?").get(taskId) as { workspace_id: string } | null : null;
    holds = [typeof value === "object" && !Array.isArray(value) ? { ...(value as object), workspaceId: task?.workspace_id ?? "不明" } : value];
  }
  db.query("INSERT OR REPLACE INTO settings (key, json) VALUES ('bundle.holds', ?)").run(JSON.stringify(holds));
}

export const migration: Migration = { number: 68, name: "bundle-holds", run };
