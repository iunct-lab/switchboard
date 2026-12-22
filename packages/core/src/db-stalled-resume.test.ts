// test-reads: none
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Settings } from "@switchboard/protocol";
import { migration } from "./db/migrations/0085-stalled-resume.ts";

// The setting `jobEndResume` is kept as `stalledResume` with the same value; the rows that were never saved stay as they are.
const run = (json: string | null) => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, json TEXT)");
  if (json !== null) db.query("INSERT INTO settings (key, json) VALUES ('settings', ?)").run(json);
  migration.run(db, () => new Set());
  const out = db.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string } | null;
  db.close();
  return out?.json ?? null;
};

test("migration 85: a saved jobEndResume moves to stalledResume with its value, false too", () => {
  for (const v of [true, false]) {
    const saved = JSON.parse(run(JSON.stringify({ developSelf: true, jobEndResume: v, maxRunners: 3 }))!);
    expect(saved).toEqual({ developSelf: true, stalledResume: v, maxRunners: 3 });
    expect(Settings.parse(saved).stalledResume).toBe(v);
  }
});

test("migration 85: a row with no jobEndResume is left as it is, and a broken row is not touched", () => {
  expect(JSON.parse(run(JSON.stringify({ maxRunners: 2 }))!)).toEqual({ maxRunners: 2 });
  expect(run("{not json")).toBe("{not json");
  expect(run(null)).toBeNull();
});
