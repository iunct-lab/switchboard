import type { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { type LedgerBilling, type PricingTable, type RunnerId, Settings } from "@switchboard/protocol";
import { readBuiltinModel } from "../../model-id.ts";
import { isCharged, loadPricing, priceUsage } from "../../pricing.ts";
import type { Migration } from "../migration.ts";

const VERSION = 11;

/**
 * The price table the daemon uses (server/settings.ts `pricingTable`): the file's table with the settings' `prices` over it.
 * The file is the one next to the database, else the shipped one; the settings are read as `settings()` reads them.
 */
export function pricingOf(db: Database): PricingTable {
  const beside = db.filename && db.filename !== ":memory:" ? [join(dirname(db.filename), "pricing.json")] : [];
  const { table } = loadPricing([...beside, join(import.meta.dir, "..", "..", "..", "config", "pricing.json")]);
  const row = db.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string } | null;
  let prices: PricingTable["models"] = {};
  try {
    const parsed = Settings.safeParse(row ? JSON.parse(row.json) : {});
    if (parsed.success) prices = parsed.data.prices;
  } catch {
    // a row that is not JSON reads as the defaults, which have no prices (the daemon's `settings()` does the same)
  }
  return { ...table, models: { ...table.models, ...prices } };
}

interface LedgerJobRow {
  id: number;
  task_id: string;
  runner: RunnerId;
  model: string | null;
  ts: number;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
  billing: LedgerBilling;
}

function run(db: Database) {
  // Once, by the file's version (as 0069 does): the rows a review's usage wrote before the job's model was used.
  if ((db.query("PRAGMA user_version").get() as { user_version: number }).user_version >= VERSION) return;
  db.transaction(() => {
    // A review's row and its job: the row's `ts` is the job's end and the runner and Task are the job's. A row no job
    // matches (or whose matching jobs name different models) is left as it is. Only a row the table priced without a
    // model is touched: its name is the runner's alias and its cost is the alias's price for its tokens at its time. A
    // row whose usage named its model carries the runner's own cost and stays, also when that model is the alias's.
    // Limit: a named row whose own cost is exactly the alias's figure cannot be told from one the table priced.
    const rows = db.query("SELECT id, task_id, runner, model, ts, cost_usd, input_tokens, output_tokens, cache_read, cache_write, cache_write_1h, billing FROM ledger WHERE source = 'job'").all() as LedgerJobRow[];
    const jobsOf = db.query("SELECT model FROM jobs WHERE kind = 'review' AND task_id = ?1 AND runner = ?2 AND ended_at = ?3");
    const table = pricingOf(db);
    const setModel = db.query("UPDATE ledger SET model = ?1 WHERE id = ?2");
    const reprice = db.query("UPDATE ledger SET model = ?1, cost_usd = ?2, billed_usd = ?3, source = ?4 WHERE id = ?5");
    for (const r of rows) {
      if (r.model === null || r.model !== table.aliases[r.runner]) continue;
      const usage = { inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read, cacheWriteTokens: r.cache_write, cacheWrite1hTokens: r.cache_write_1h };
      const byAlias = priceUsage(table, readBuiltinModel, null, r.runner, usage, r.ts);
      if (!byAlias.priced || Math.abs(byAlias.costUsd - r.cost_usd) > 1e-9) continue;
      const jobs = jobsOf.all(r.task_id, r.runner, r.ts) as Array<{ model: string | null }>;
      if (!jobs.length) continue;
      const models = new Set(jobs.map((j) => j.model));
      if (models.size !== 1) continue;
      const model: string | null = [...models][0] ?? null;
      if (model === r.model) continue;
      // the job had no model to name: the name is not known, so the row keeps its cost and loses the alias's name
      if (model === null) {
        setModel.run(null, r.id);
        continue;
      }
      const priced = priceUsage(table, readBuiltinModel, model, r.runner, usage, r.ts);
      const costUsd = priced.priced ? priced.costUsd : 0;
      reprice.run(model, costUsd, isCharged(r.billing) ? costUsd : 0, priced.priced ? "job" : "unpriced", r.id);
    }
    db.exec(`PRAGMA user_version = ${VERSION}`);
  })();
}

export const migration: Migration = { number: 81, name: "job-ledger-model", version: VERSION, run };
