import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the conductor's patrols (server/conductor-patrol.ts)
  db.exec("CREATE TABLE IF NOT EXISTS patrols (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, morning INTEGER NOT NULL, retry INTEGER NOT NULL, session TEXT, runner TEXT, changes INTEGER NOT NULL, wrote INTEGER NOT NULL, error TEXT)");
}

export const migration: Migration = { number: 95, name: "patrols", run };
