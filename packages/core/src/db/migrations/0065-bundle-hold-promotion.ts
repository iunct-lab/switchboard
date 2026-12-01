import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

function run(db: Database) {
  // a bundle's hold gained `promotion` (whether it also holds promotion); every hold made before was Switchboard's own, which does
  db.exec(`UPDATE settings SET json = json_set(json, '$.promotion', json('true')) WHERE key = 'bundle.hold' AND json_valid(json) AND json_type(json) = 'object' AND json_type(json, '$.promotion') IS NULL`);
}

export const migration: Migration = { number: 65, name: "bundle-hold-promotion", run };
