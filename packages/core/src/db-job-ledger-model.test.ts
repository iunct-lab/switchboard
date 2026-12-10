import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { columnsOf } from "./db/migrate.ts";
import { migration } from "./db/migrations/0081-job-ledger-model.ts";
import { SCHEMA } from "./db/schema.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-job-ledger-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The database as the release before this migration left it: the schema, the version 10 that the last versioned step sets,
// and the settings' price rows (`prices`, keyed by model) the daemon reads over the shipped table.
function open(prices: Record<string, unknown> = { "gpt-test-7": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 } }) {
  const raw = new Database(join(dir, "switchboard.db"));
  raw.exec(SCHEMA);
  raw.exec("PRAGMA user_version = 10");
  raw.query("INSERT INTO settings (key, json) VALUES ('settings', ?)").run(JSON.stringify({ prices }));
  return raw;
}

function job(raw: Database, o: { id: number; task: string; runner?: string; model: string | null; endedAt: number; kind?: string }) {
  raw.query("INSERT INTO jobs (id, kind, task_id, pr, runner, cwd, status, started_at, ended_at, model) VALUES (?1, ?2, ?3, 1, ?4, '/w', 'pass', 0, ?5, ?6)").run(o.id, o.kind ?? "review", o.task, o.runner ?? "codex", o.endedAt, o.model);
}

// a row of 1,000,000 input tokens: its cost is the model's input price
function row(raw: Database, o: { id: number; task: string; runner?: string; model: string | null; ts: number; cost: number; billing?: string; source?: string }) {
  raw.query("INSERT INTO ledger (id, task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cost_usd, billed_usd, source, ts, billing) VALUES (?1, ?2, ?3, ?4, 1000000, 0, 0, 0, ?5, 0, ?6, ?7, ?8)").run(o.id, o.task, o.runner ?? "codex", o.model, o.cost, o.source ?? "job", o.ts, o.billing ?? "api");
}

const all = (raw: Database) => raw.query("SELECT id, model, cost_usd, billed_usd, source FROM ledger ORDER BY id").all() as Array<{ id: number; model: string | null; cost_usd: number; billed_usd: number; source: string }>;

test("job ledger model migration: a review row takes the model its job ran on and that model's price, once; a row no job names, or whose jobs disagree, keeps its figures", () => {
  const raw = open();
  // the job ran on a model the settings price: the row takes its name and price (billed, since the kind is charged)
  job(raw, { id: 1, task: "t1", model: "gpt-test-7", endedAt: 1000 });
  row(raw, { id: 1, task: "t1", model: "gpt-6-luna", ts: 1000, cost: 0.1, billing: "api" });
  // the job named no model: the row loses the alias's name and keeps its cost
  job(raw, { id: 2, task: "t2", model: null, endedAt: 2000 });
  row(raw, { id: 2, task: "t2", model: "gpt-6-luna", ts: 2000, cost: 0.1, billing: "subscription" });
  // a model the price table does not have: the row is unpriced, cost 0, and still names the model it ran on
  job(raw, { id: 3, task: "t3", model: "gpt-unknown-9", endedAt: 3000 });
  row(raw, { id: 3, task: "t3", model: "gpt-6-luna", ts: 3000, cost: 0.1, billing: "api" });
  // two jobs at the same end disagree: the row is left as it is
  job(raw, { id: 4, task: "t4", model: "gpt-test-7", endedAt: 4000 });
  job(raw, { id: 5, task: "t4", model: "gpt-6-luna", endedAt: 4000 });
  row(raw, { id: 4, task: "t4", model: "gpt-6-luna", ts: 4000, cost: 0.1, billing: "api" });
  // a row whose usage named its model (not the runner's alias): its cost is the runner's own, so it is not touched —
  // neither when the job's record names another model nor when it names none
  job(raw, { id: 6, task: "t5", runner: "claude", model: "claude-opus-5-5", endedAt: 5000 });
  row(raw, { id: 5, task: "t5", runner: "claude", model: "claude-haiku-5-5", ts: 5000, cost: 3, billing: "console" });
  job(raw, { id: 8, task: "t7", runner: "claude", model: null, endedAt: 7000 });
  row(raw, { id: 7, task: "t7", runner: "claude", model: "claude-opus-5-5", ts: 7000, cost: 3, billing: "console" });
  // a row no job matches (another Task's, or a job that is not a review) is not touched
  job(raw, { id: 7, task: "t6", model: "gpt-test-7", endedAt: 6001 });
  row(raw, { id: 6, task: "t6", model: "gpt-6-luna", ts: 6000, cost: 0.1, billing: "api" });
  const before = all(raw);

  migration.run(raw, columnsOf(raw));

  expect(all(raw)).toEqual([
    { id: 1, model: "gpt-test-7", cost_usd: 2, billed_usd: 2, source: "job" },
    { id: 2, model: null, cost_usd: 0.1, billed_usd: 0, source: "job" },
    { id: 3, model: "gpt-unknown-9", cost_usd: 0, billed_usd: 0, source: "unpriced" },
    before[3]!,
    before[4]!,
    before[5]!,
    before[6]!,
  ]);
  expect((raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(11);
  // once: a second run changes nothing
  migration.run(raw, columnsOf(raw));
  expect(all(raw)[0]).toEqual({ id: 1, model: "gpt-test-7", cost_usd: 2, billed_usd: 2, source: "job" });
  raw.close();
});

// The shipped table's alias for a runner can be a real model that a review's usage named, with the runner's own cost.
test("job ledger model migration: a row whose usage named the alias's model with the runner's own cost is not touched", () => {
  const raw = open();
  // the job ran on the CLI's default (no model recorded): the row's name is the real one and stays
  job(raw, { id: 1, task: "t1", runner: "claude", model: null, endedAt: 1000 });
  row(raw, { id: 1, task: "t1", runner: "claude", model: "claude-fable-5-1", ts: 1000, cost: 3, billing: "console" });
  // the job was started on another model and its usage also had a part on the alias's model: the reported cost stays
  job(raw, { id: 2, task: "t2", runner: "claude", model: "claude-opus-5-5", endedAt: 2000 });
  row(raw, { id: 2, task: "t2", runner: "claude", model: "claude-fable-5-1", ts: 2000, cost: 3, billing: "console" });
  const before = all(raw);

  migration.run(raw, columnsOf(raw));

  expect(all(raw)).toEqual(before);
  raw.close();
});
