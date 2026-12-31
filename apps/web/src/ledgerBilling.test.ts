import { expect, test } from "bun:test";
import type { LedgerBilling, LedgerModelRow, LedgerSummary } from "@switchboard/protocol";
import { billingChoices, billingLabel, billingRows, costMark, ledgerReadKey, machineRows, modelRowKey, rowsFor } from "./ledgerBilling.ts";

const row = (billing: LedgerBilling, model = "claude-opus-5-5", costUsd = 1): LedgerModelRow => ({ runner: "claude", model, billing, tasks: 1, tokens: 10, costUsd, billedUsd: 0, unpriced: false, estimated: false });

test("billingLabel: the three logins by Anthropic's names, the other runners' two kinds", () => {
  expect((["claude.ai", "console", "bedrock", "subscription", "api"] as const).map(billingLabel)).toEqual(["Claude アカウント", "Anthropic Console", "Bedrock", "契約", "API"]);
});

test("billingChoices: only the kinds the period's rows have (and the picked one), in the fixed order, each once", () => {
  expect(billingChoices([row("api"), row("console"), row("claude.ai"), row("console", "claude-haiku-5-5")])).toEqual(["claude.ai", "console", "api"]);
  expect(billingChoices([])).toEqual([]);
  // the picked kind stays offered while the rows are being read again, or when the new period has none of it
  expect(billingChoices([], "console")).toEqual(["console"]);
  expect(billingChoices([row("api")], "claude.ai")).toEqual(["claude.ai", "api"]);
});

test("billingRows: すべて shows every row, a kind only its rows — the same model stays one row per kind", () => {
  const models = [row("claude.ai", "claude-opus-5-5", 3), row("console", "claude-opus-5-5", 4), row("bedrock", "global.anthropic.claude-haiku-5-5", 8)];
  expect(billingRows(models, "")).toEqual(models);
  expect(billingRows(models, "console")).toEqual([models[1]!]);
  expect(billingRows(models, "api")).toEqual([]);
});

test("rowsFor: the rows read for a period and billing kind are shown only under that period and kind", () => {
  const read = { key: ledgerReadKey(7, "console"), rows: [row("console")] };
  expect(rowsFor(read, ledgerReadKey(7, "console"))).toEqual(read.rows);
  // another kind or another period picked: nothing of the old read under the new name, until its own rows come
  expect(rowsFor(read, ledgerReadKey(7, "bedrock"))).toEqual([]);
  expect(rowsFor(read, ledgerReadKey(30, "console"))).toEqual([]);
  expect(rowsFor(read, ledgerReadKey(7, ""))).toEqual([]);
  expect(rowsFor(null, ledgerReadKey(7, ""))).toEqual([]);
});

test("costMark: an estimate is marked 見立て, an unpriced row is marked unpriced (it wins), any other row has no mark", () => {
  expect(costMark({ estimated: true, unpriced: false })).toBe("estimated");
  expect(costMark({ estimated: false, unpriced: true })).toBe("unpriced");
  expect(costMark({ estimated: true, unpriced: true })).toBe("unpriced");
  expect(costMark({ estimated: false, unpriced: false })).toBeNull();
});

test("modelRowKey: an estimated row and another row with no model, same runner and kind, get different keys", () => {
  const unknown = { ...row("subscription"), runner: "codex" as const, model: null };
  expect(modelRowKey({ ...unknown, estimated: true })).not.toBe(modelRowKey(unknown));
  expect(modelRowKey(row("api"))).toBe("claude-claude-opus-5-5-api");
});

const spend = (machine: string | null, billing: LedgerBilling, today: number, week: number, billedToday = 0, billedWeek = 0): LedgerSummary["byMachine"][number] => ({ machine, billing, todayUsd: today, weekUsd: week, billedTodayUsd: billedToday, billedWeekUsd: billedWeek });

test("machineRows: one row per machine, of every kind for すべて and of the picked kind only; a machine with none of it stays at 0", () => {
  const rows = [spend(null, "bedrock", 2, 4, 2, 4), spend(null, "claude.ai", 1, 8), spend("pc", "claude.ai", 2, 16)];
  const sum = (machine: string | null, todayUsd: number, weekUsd: number, billedTodayUsd = 0, billedWeekUsd = 0) => ({ machine, todayUsd, weekUsd, billedTodayUsd, billedWeekUsd });
  expect(machineRows(rows, "")).toEqual([sum(null, 3, 12, 2, 4), sum("pc", 2, 16)]);
  expect(machineRows(rows, "claude.ai")).toEqual([sum(null, 1, 8), sum("pc", 2, 16)]);
  expect(machineRows(rows, "bedrock")).toEqual([sum(null, 2, 4, 2, 4), sum("pc", 0, 0)]);
  // two kinds on one machine are still one machine (the screen lists machines only from two up)
  expect(machineRows(rows.slice(0, 2), "")).toHaveLength(1);
  expect(machineRows([], "")).toEqual([]);
});
