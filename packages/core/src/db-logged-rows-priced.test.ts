import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { columnsOf } from "./db/migrate.ts";
import { migration } from "./db/migrations/0091-logged-rows-priced.ts";
import { SCHEMA } from "./db/schema.ts";

// 1M input, 1M output, 1M cache read, 2M cache write of which 1M for an hour
function row(raw: Database, o: { id: number; model: string | null; runner?: string; response?: string | null; source?: string; cost?: number; billing?: string }) {
  raw
    .query(
      `INSERT INTO ledger (id, task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cache_write_1h, cost_usd, billed_usd, source, ts, billing, session, response_id)
       VALUES (?1, 'unnamed', ?2, ?3, 1000000, 1000000, 1000000, 2000000, 1000000, ?4, 0, ?5, 1000, ?6, 's1', ?7)`,
    )
    .run(o.id, o.runner ?? "claude", o.model, o.cost ?? 0, o.source ?? "unpriced", o.billing ?? "claude.ai", o.response === undefined ? `r${o.id}` : o.response);
}

const all = (raw: Database) => raw.query("SELECT * FROM ledger ORDER BY id").all() as Array<Record<string, unknown>>;

test("logged rows priced migration: a response booked before its model had a price takes the daemon's price, once; every other row stays", () => {
  const raw = new Database(":memory:");
  raw.exec(SCHEMA);
  raw.exec("PRAGMA user_version = 11");
  // the price the user added in the settings after the rows were booked
  raw.query("INSERT INTO settings (key, json) VALUES ('settings', ?)").run(JSON.stringify({ prices: { "claude-test-9": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } } }));
  row(raw, { id: 1, model: "claude-test-9" });
  row(raw, { id: 2, model: "claude-test-9", billing: "console" });
  row(raw, { id: 3, model: "claude-unknown-9" }); // still no price
  row(raw, { id: 4, model: null }); // no name: the runner's alias is not its price
  row(raw, { id: 5, model: "claude-test-9", response: null }); // written by the app, not read from the records
  row(raw, { id: 6, model: "claude-test-9", runner: "codex" });
  row(raw, { id: 7, model: "claude-test-9", source: "log", cost: 3 }); // priced when it was booked
  const before = all(raw);

  migration.run(raw, columnsOf(raw));

  const after = all(raw);
  expect(after).toEqual([{ ...before[0]!, cost_usd: 37.2, source: "log" }, { ...before[1]!, cost_usd: 37.2, billed_usd: 37.2, source: "log" }, ...before.slice(2)]);

  // once: a row left without a price is not priced by a later start
  raw.query("UPDATE settings SET json = ? WHERE key = 'settings'").run(JSON.stringify({ prices: { "claude-unknown-9": { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } } }));
  migration.run(raw, columnsOf(raw));
  expect(all(raw)).toEqual(after);
  raw.close();
});
