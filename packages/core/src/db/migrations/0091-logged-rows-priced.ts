import type { Database } from "bun:sqlite";
import type { LedgerBilling } from "@switchboard/protocol";
import { readBuiltinModel } from "../../model-id.ts";
import { isCharged, priceUsage } from "../../pricing.ts";
import type { Migration } from "../migration.ts";
import { pricingOf } from "./0081-job-ledger-model.ts";

const VERSION = 12;

interface UnpricedRow {
  id: number;
  model: string | null;
  ts: number;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
  billing: LedgerBilling;
}

/**
 * Claude's responses read from the runner's records before their model had a price were booked at cost 0. Those the
 * daemon's table prices now get that price, once, and the source a priced one has (`log`); a model still without a price stays.
 */
function run(db: Database) {
  if ((db.query("PRAGMA user_version").get() as { user_version: number }).user_version >= VERSION) return;
  db.transaction(() => {
    const rows = db
      .query("SELECT id, model, ts, input_tokens, output_tokens, cache_read, cache_write, cache_write_1h, billing FROM ledger WHERE runner = 'claude' AND source = 'unpriced' AND response_id IS NOT NULL AND model IS NOT NULL")
      .all() as UnpricedRow[];
    const table = pricingOf(db);
    const set = db.query("UPDATE ledger SET cost_usd = ?1, billed_usd = ?2, source = 'log' WHERE id = ?3");
    for (const r of rows) {
      const usage = { inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read, cacheWriteTokens: r.cache_write, cacheWrite1hTokens: r.cache_write_1h };
      const { priced, costUsd } = priceUsage(table, readBuiltinModel, r.model, "claude", usage, r.ts);
      if (priced) set.run(costUsd, isCharged(r.billing) ? costUsd : 0, r.id);
    }
    db.exec(`PRAGMA user_version = ${VERSION}`);
  })();
}

export const migration: Migration = { number: 91, name: "logged-rows-priced", version: VERSION, run };
