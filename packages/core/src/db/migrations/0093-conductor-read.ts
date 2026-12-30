import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

const VERSION = 13;

/**
 * The read position of the conductor's conversation starts at its last event: what was there before the position was
 * kept does not show as unread. Once (`user_version`): a conversation made later starts with no position, at 0.
 */
function run(db: Database) {
  if ((db.query("PRAGMA user_version").get() as { user_version: number }).user_version >= VERSION) return;
  db.transaction(() => {
    db.exec(
      "INSERT OR IGNORE INTO settings (key, json) SELECT 'conductor.readSeq', CAST(max(seq) AS TEXT) FROM events " +
        "WHERE task_id = (SELECT id FROM tasks WHERE origin = 'conductor' AND machine IS NULL ORDER BY created_at LIMIT 1) HAVING count(*) > 0",
    );
    db.exec(`PRAGMA user_version = ${VERSION}`);
  })();
}

export const migration: Migration = { number: 93, name: "conductor-read", version: VERSION, run };
