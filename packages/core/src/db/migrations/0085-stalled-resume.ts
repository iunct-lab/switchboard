import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // the setting `jobEndResume` (the job-end resume, replaced by the sweep of stopped Tasks) becomes `stalledResume` with the same value: a stored false stays false
  db.exec(`UPDATE settings SET json = json_remove(json_set(json, '$.stalledResume', json(CASE json_extract(json, '$.jobEndResume') WHEN 0 THEN 'false' ELSE 'true' END)), '$.jobEndResume') WHERE key = 'settings' AND json_valid(json) AND json_type(json, '$.jobEndResume') IS NOT NULL`);
}

export const migration: Migration = { number: 85, name: "stalled-resume", run };
