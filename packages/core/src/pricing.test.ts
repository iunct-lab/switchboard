// test-reads: packages/core/config/pricing.json
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_MODELS, claudeBedrockModel, createClaudeHistoryParser } from "@switchboard/adapter-claude";
import { CODEX_MODELS, codexBedrockModel } from "@switchboard/adapter-codex";
import type { AgentEvent } from "@switchboard/protocol";
import { readBuiltinModel as read } from "./model-id.ts";
import { billedUsd, billingFromRow, billingOf, isCharged, ledgerRowFor, loadPricing, priceUsage, resolveModel, usageSince } from "./pricing.ts";

const { table, source } = loadPricing([join(import.meta.dir, "..", "config", "pricing.json")]);

describe("pricing", () => {
  test("GPT-6.1 Sol is its own row: cache reads are $0.10, not gpt-6-sol's $0.20", () => {
    expect(resolveModel(table, read, "gpt-6.1-sol", "codex")).toMatchObject({
      name: "gpt-6.1-sol",
      price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    });
  });

  test("Haiku 5.5 is its own row, not Haiku 4.5's: the up-to-100K prices", () => {
    expect(resolveModel(table, read, "claude-haiku-5-5", "claude")).toMatchObject({
      name: "claude-haiku-5-5",
      price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2 },
    });
  });

  test("a runner added in Settings (custom:sample) is billed by the one default: charged per use, its model unpriced unless the table has it", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(billingOf(table, read, "custom:sample")).toBe("api");
    expect(billedUsd(table, read, "custom:sample", 1.23)).toBe(1.23);
    // no model of its own is named by the table: unpriced; a model the table has is priced by name
    expect(priceUsage(table, read, null, "custom:sample", u)).toMatchObject({ costUsd: 0, priced: false });
    expect(priceUsage(table, read, "gemini-3.7-flash", "custom:sample", u)).toMatchObject({ priced: true, costUsd: 0.75 });
  });

  test("the shipped table loads and prices known models per million tokens", () => {
    expect(source).toContain("pricing.json");
    const r = priceUsage(table, read, "claude-haiku-4-5-20251001", "claude", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(r).toEqual({ costUsd: 1, priced: true, model: "claude-haiku-4-5" });
    // gpt-6-luna at its current list price: $0.10 in / $0.50 out / $0.01 cached
    const mixed = priceUsage(table, read, "gpt-6-luna", "codex", { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 400_000, cacheWriteTokens: 0 });
    expect(mixed.costUsd).toBeCloseTo(0.01 + 0.005 + 0.004, 6);
  });

  test("the shipped table keeps the tiers apart: Fable 5.1 is not Opus 5, and its cache reads are 0.025x input", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 };
    expect(priceUsage(table, read, "claude-fable-5-1", "claude", u).costUsd).toBeCloseTo(10 + 50 + 0.25 + 12.5, 6);
    expect(priceUsage(table, read, "claude-fable-5", "claude", u).costUsd).toBeCloseTo(10 + 50 + 1 + 12.5, 6);
    expect(priceUsage(table, read, "claude-opus-5", "claude", u).costUsd).toBeCloseTo(5 + 25 + 0.5 + 6.25, 6);
    expect(priceUsage(table, read, "claude-sonnet-5", "claude", u).costUsd).toBeCloseTo(2 + 10 + 0.2 + 2.5, 6);
    expect(priceUsage(table, read, "claude-sonnet-5-5", "claude", u)).toMatchObject({ costUsd: expect.closeTo(2 + 10 + 0.2 + 2.5, 6), model: "claude-sonnet-5-5" });
    // Gemini 3.7 Flash introductory price (through 2026-12-31); no per-token cache write charge
    expect(priceUsage(table, read, "gemini-3.7-flash", "custom:sample", u).costUsd).toBeCloseTo(0.75 + 3.75 + 0.075, 6);
  });

  test("model resolution: exact, alias, date suffix, longest prefix; a named unknown model is unpriced, only a missing name uses the runner default", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(priceUsage(table, read, undefined, "codex", u)).toMatchObject({ costUsd: 0.1, priced: true, model: "gpt-6-luna" });
    expect(priceUsage(table, read, "claude-sonnet-5-20260301", "claude", u)).toMatchObject({ costUsd: 2, model: "claude-sonnet-5" });
    expect(priceUsage(table, read, "claude-opus-5-20260301", "claude", u)).toMatchObject({ costUsd: 5, model: "claude-opus-5" });
    expect(priceUsage(table, read, "gemini-3.7-flash@001", "custom:sample", u)).toMatchObject({ costUsd: 0.75 });
    // a context-window tag is not part of the model: every [1m] name prices as its base model
    expect(priceUsage(table, read, "claude-fable-5-1[1m]", "claude", u)).toMatchObject({ costUsd: 10, model: "claude-fable-5-1" });
    expect(priceUsage(table, read, "claude-opus-5[1m]", "claude", u)).toMatchObject({ costUsd: 5, model: "claude-opus-5" });
    // a newer minor is another tier: claude-fable-5-2 must not borrow claude-fable-5's row through the prefix
    expect(priceUsage(table, read, "claude-fable-5-2", "claude", u)).toEqual({ costUsd: 0, priced: false, model: "claude-fable-5-2" });
    expect(priceUsage(table, read, "claude-fable-5-10-20270101", "claude", u)).toMatchObject({ priced: false });
    expect(priceUsage(table, read, "claude-opus-4-80", "claude", u)).toMatchObject({ priced: false });
    expect(priceUsage(table, read, "mystery-model", "custom:sample", u)).toEqual({ costUsd: 0, priced: false, model: "mystery-model" });
    const empty = loadPricing(["/nonexistent.json"]).table;
    expect(priceUsage(empty, read, "x", "claude", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toEqual({ costUsd: 0, priced: false, model: "x" });
  });

  test("billing: subscription runners pay 0, api runners pay the API-equivalent", () => {
    expect(billedUsd(table, read, "claude", 1.23)).toBe(0);
    expect(billedUsd(table, read, "codex", 1.23)).toBe(0);
    expect(billedUsd(table, read, "custom:sample", 1.23)).toBe(1.23);
  });

  test("billing kind: a claude usage follows the login it was made on — the Claude account pays 0, the Anthropic Console the API price", () => {
    const ev = { t: "usage" as const, source: "reported" as const, model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.23 };
    const task = { id: "t", runner: "claude" as const, model: null };
    expect(ledgerRowFor(table, read, task, ev, 0, { session: null, login: "claude.ai" })).toMatchObject({ billing: "claude.ai", costUsd: 1.23, billedUsd: 0 });
    expect(ledgerRowFor(table, read, task, ev, 0, { session: null, login: "console" })).toMatchObject({ billing: "console", costUsd: 1.23, billedUsd: 1.23 });
    expect(ledgerRowFor(table, read, task, ev, 0, { session: null, login: "bedrock" })).toMatchObject({ billing: "bedrock", billedUsd: 1.23 });
    // a Bedrock model id is Bedrock's whatever the login says now (the Task was started there)
    expect(ledgerRowFor(table, read, task, { ...ev, model: "global.anthropic.claude-haiku-5-5" }, 0, { session: null, login: "claude.ai" })).toMatchObject({ billing: "bedrock", billedUsd: 1.23 });
    expect(billedUsd(table, read, "claude", 1.23, "claude-opus-5-5", "console")).toBe(1.23);
    expect(billedUsd(table, read, "claude", 1.23, "claude-opus-5-5", "claude.ai")).toBe(0);
  });

  test("billing kind: without a known login the price table's billing decides, as before; another runner keeps the table's word", () => {
    const ev = { t: "usage" as const, source: "reported" as const, model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 2 };
    // claude is `subscription` in the table: read as the Claude account
    expect(ledgerRowFor(table, read, { id: "t", runner: "claude", model: null }, ev, 0, { session: null })).toMatchObject({ billing: "claude.ai", billedUsd: 0 });
    expect(ledgerRowFor(table, read, { id: "t", runner: "codex", model: null }, ev, 0, { session: null })).toMatchObject({ billing: "subscription", billedUsd: 0 });
    expect(ledgerRowFor(table, read, { id: "t", runner: "custom:sample", model: null }, ev, 0, { session: null })).toMatchObject({ billing: "api", billedUsd: 2 });
    // a table that says claude is pay-as-you-go: read as the Anthropic Console
    expect(billingOf({ ...table, billing: { claude: "api" } }, read, "claude", "m")).toBe("console");
    // a runner missing from the table counts as pay-as-you-go, and so does everything without a table
    expect(billingOf({ ...table, billing: {} }, read, "codex", "m")).toBe("api");
    expect(ledgerRowFor(undefined, read, { id: "t", runner: "codex", model: null }, ev, 0, { session: null })).toMatchObject({ billing: "api", billedUsd: 2 });
    expect(ledgerRowFor(undefined, read, { id: "t", runner: "claude", model: null }, ev, 0, { session: null, login: "claude.ai" })).toMatchObject({ billing: "claude.ai", billedUsd: 0 });
    expect((["claude.ai", "console", "bedrock", "subscription", "api"] as const).map(isCharged)).toEqual([false, true, true, false, true]);
    expect([billingFromRow(read, "claude", "m", false), billingFromRow(read, "claude", "m", true), billingFromRow(read, "codex", "m", false), billingFromRow(read, "codex", "openai.gpt-6-luna", false)]).toEqual(["claude.ai", "console", "subscription", "bedrock"]);
  });

  test("billedUsd: a Bedrock model id is billed at the API price under a subscription runner", () => {
    expect(billedUsd(table, read, "claude", 1.23, "global.anthropic.claude-haiku-5-5")).toBe(1.23);
    expect(billedUsd(table, read, "claude", 1.23, "claude-haiku-5-5")).toBe(0);
    expect(billedUsd(table, read, "claude", 1.23, null)).toBe(0);
  });

  test("every Bedrock id of the claude adapter is priced", () => {
    const u = { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const m of CLAUDE_MODELS.map(claudeBedrockModel)) expect(priceUsage(table, read, m.value, "claude", u)).toMatchObject({ priced: true });
    expect(priceUsage(table, read, "global.anthropic.claude-haiku-5-5", "claude", u).model).toBe("claude-haiku-5-5");
    expect(priceUsage(table, read, "global.anthropic.claude-haiku-4-5-20251001-v1:0", "claude", u).model).toBe("claude-haiku-4-5");
    // a row or an alias the user wrote for the Bedrock id wins over the Anthropic row
    const own = { ...table, models: { ...table.models, "global.anthropic.claude-haiku-5-5": { input: 9, output: 9, cacheRead: 0, cacheWrite: 0 } } };
    expect(priceUsage(own, read, "global.anthropic.claude-haiku-5-5", "claude", u).model).toBe("global.anthropic.claude-haiku-5-5");
    const aliased = { ...table, aliases: { ...table.aliases, "us.anthropic.claude-haiku-5-5": "claude-haiku-4-5" } };
    expect(priceUsage(aliased, read, "us.anthropic.claude-haiku-5-5", "claude", u).model).toBe("claude-haiku-4-5");
    expect(priceUsage(table, read, "us.anthropic.claude-haiku-5-5", "claude", u).costUsd).toBe(priceUsage(table, read, "claude-haiku-5-5", "claude", u).costUsd);
  });

  test("every Bedrock id of the codex adapter is priced and billed at the API price", () => {
    const u = { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const m of CODEX_MODELS.map(codexBedrockModel).filter((x) => x !== null)) {
      const p = priceUsage(table, read, m.value, "codex", u);
      expect(p).toMatchObject({ priced: true, model: m.value.replace(/^openai\./, "") });
      expect(p.costUsd).toBeGreaterThan(0);
      expect(billedUsd(table, read, "codex", p.costUsd, m.value)).toBe(p.costUsd);
    }
    // the ledger row of a Bedrock codex task: actual cost = API cost, not unpriced
    const row = ledgerRowFor(table, read, { id: "t", runner: "codex", model: "openai.gpt-6-luna" }, { t: "usage", source: "turn", model: "openai.gpt-6-luna", ...u }, Date.now(), { session: null });
    expect(row.source).not.toBe("unpriced");
    expect(row.billedUsd).toBe(row.costUsd);
    expect(row.billedUsd).toBeGreaterThan(0);
  });

  test("an invalid user file is skipped with the problem reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-pricing-"));
    const bad = join(dir, "pricing.json");
    writeFileSync(bad, '{"version": 1, "models": {"m": {"input": "x"}}}');
    const logs: string[] = [];
    const r = loadPricing([bad, join(import.meta.dir, "..", "config", "pricing.json")], (m) => logs.push(m));
    expect(r.source).toContain("config");
    expect(r.problems[0]).toContain("input");
    expect(logs).toHaveLength(1);
  });

  test("dated price changes: Gemini 3.7 Flash doubles at 2027-01-01T00:00Z; a table without changes and a call without a time keep the row", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 };
    const before = priceUsage(table, read, "gemini-3.7-flash", "custom:sample", u, Date.parse("2026-12-31T23:59:59Z")).costUsd;
    const after = priceUsage(table, read, "gemini-3.7-flash", "custom:sample", u, Date.parse("2027-01-01T00:00:00Z")).costUsd;
    expect(before).toBeCloseTo(0.75 + 3.75 + 0.075, 6);
    expect(after).toBeCloseTo(1.5 + 7.5 + 0.15, 6);
    expect(after).toBeCloseTo(2 * before, 6);
    expect(priceUsage(table, read, "gemini-3.7-flash", "custom:sample", u).costUsd).toBeCloseTo(before, 6);
    // the user's own table in the old shape (no `changes`) still loads and prices the same at any time
    const dir = mkdtempSync(join(tmpdir(), "sb-pricing-old-"));
    writeFileSync(join(dir, "pricing.json"), JSON.stringify({ version: 1, billing: { "custom:sample": "api" }, models: { "gemini-3.7-flash": { input: 0.75, output: 3.75, cacheRead: 0.075 } } }));
    const old = loadPricing([join(dir, "pricing.json")]);
    expect(old.problems).toEqual([]);
    expect(priceUsage(old.table, read, "gemini-3.7-flash", "custom:sample", u, Date.parse("2027-06-01T00:00:00Z")).costUsd).toBeCloseTo(before, 6);
  });

  test("dated price changes: the last change that has started wins, a field left out keeps the row, and the ledger row uses the usage time", () => {
    const t = { version: 1 as const, billing: {}, aliases: {}, models: { m: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, changes: [{ from: "2027-06-01", input: 4 }, { from: "2027-01-01", input: 3 }] } } };
    const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(priceUsage(t, read, "m", "custom:sample", u, Date.parse("2026-12-31T00:00:00Z")).costUsd).toBe(3);
    expect(priceUsage(t, read, "m", "custom:sample", u, Date.parse("2027-03-01T00:00:00Z")).costUsd).toBe(5);
    expect(priceUsage(t, read, "m", "custom:sample", u, Date.parse("2027-06-01T00:00:00Z")).costUsd).toBe(6);
    const ev = { t: "usage" as const, source: "turn" as const, model: "m", ...u };
    expect(ledgerRowFor(t, read, { id: "t1", runner: "custom:sample", model: null }, ev, Date.parse("2027-03-01T00:00:00Z"), { session: null }).costUsd).toBe(5);
  });

  test("dated price changes: a day that does not exist (2027-02-30, month 13) is reported, not rolled over or ignored", () => {
    const dir = mkdtempSync(join(tmpdir(), "pricing-date-"));
    for (const from of ["2027-02-30", "2027-13-01"]) {
      const bad = join(dir, `${from}.json`);
      writeFileSync(bad, JSON.stringify({ version: 1, billing: {}, aliases: {}, models: { m: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, changes: [{ from, input: 4 }] } } }));
      const r = loadPricing([bad, join(import.meta.dir, "..", "config", "pricing.json")], () => undefined);
      expect(r.source).not.toBe(bad);
      expect(r.problems.join(" ")).toContain("not a calendar date");
    }
  });

  test("1-hour cache writes are priced at 2x input, the rest of the writes at 1.25x; a row without cacheWrite1h uses cacheWrite", () => {
    const u = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 600_000 };
    expect(priceUsage(table, read, "claude-fable-5-1", "claude", u).costUsd).toBeCloseTo(0.6 * 20 + 0.4 * 12.5, 6);
    expect(priceUsage(table, read, "claude-haiku-4-5", "claude", u).costUsd).toBeCloseTo(0.6 * 2 + 0.4 * 1.25, 6);
    expect(priceUsage(table, read, "claude-haiku-4-5", "claude", { ...u, cacheWrite1hTokens: undefined }).costUsd).toBeCloseTo(1.25, 6);
    expect(priceUsage(table, read, "gpt-6-luna", "codex", u).costUsd).toBeCloseTo(0.125, 6); // no cacheWrite1h: all at cacheWrite
    const ev = { t: "usage" as const, source: "turn" as const, model: "claude-haiku-4-5", ...u };
    expect(ledgerRowFor(table, read, { id: "t1", runner: "claude", model: null }, ev, 0, { session: null })).toMatchObject({ cacheWrite: 1_000_000, cacheWrite1h: 600_000, source: "priced" });
  });

  test("1-hour cache writes from an imported terminal session (the history replay) reach the ledger row and its price", () => {
    // what Claude Code writes to ~/.claude/projects for one assistant message: the usage with its cache_creation split
    const rec = {
      type: "assistant", uuid: "s1", sessionId: "11111111-1111-4111-8111-111111111111", timestamp: "2026-09-06T12:53:01.057Z", cwd: "/work/repo", entrypoint: "cli",
      message: {
        model: "claude-haiku-4-5", id: "msg_1h", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 600_000 } },
      },
    };
    const p = createClaudeHistoryParser();
    const usage = [...p.feed(JSON.stringify(rec)), ...p.flush()].map((e) => e.ev).find((ev): ev is Extract<AgentEvent, { t: "usage" }> => ev.t === "usage")!;
    expect(usage.cacheWrite1hTokens).toBe(600_000);
    const row = ledgerRowFor(table, read, { id: "t1", runner: "claude", model: null }, usage, 0, { session: null });
    expect(row).toMatchObject({ cacheWrite: 1_000_000, cacheWrite1h: 600_000, source: "priced" });
    expect(row.costUsd).toBeCloseTo(0.6 * 2 + 0.4 * 1.25, 6);
  });

  test("a usage no model names is priced by the runner's alias as an estimate: the row keeps no name (estimated), and a named model keeps its name (priced)", () => {
    const ev = { t: "usage" as const, source: "turn" as const, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    // codex's alias is gpt-6-luna ($0.1 / 1M input): the cost stays, the name is not written
    const estimated = ledgerRowFor(table, read, { id: "t", runner: "codex", model: null }, ev, 0, { session: null });
    expect(estimated).toMatchObject({ model: null, source: "estimated", costUsd: 0.1 });
    // the usage's own name, or the Task's, is the row's name and prices it as priced
    expect(ledgerRowFor(table, read, { id: "t", runner: "codex", model: null }, { ...ev, model: "gpt-6-luna" }, 0, { session: null })).toMatchObject({ model: "gpt-6-luna", source: "priced", costUsd: 0.1 });
    expect(ledgerRowFor(table, read, { id: "t", runner: "codex", model: "gpt-6-luna" }, ev, 0, { session: null })).toMatchObject({ model: "gpt-6-luna", source: "priced", costUsd: 0.1 });
    // no alias price either: unpriced, cost 0, no name
    expect(ledgerRowFor(table, read, { id: "t", runner: "custom:sample", model: null }, ev, 0, { session: null })).toMatchObject({ model: null, source: "unpriced", costUsd: 0 });
    // the runner's own cost wins over any name
    expect(ledgerRowFor(table, read, { id: "t", runner: "codex", model: null }, { ...ev, costUsd: 3 }, 0, { session: null })).toMatchObject({ model: null, source: "reported", costUsd: 3 });
  });
});

describe("usageSince", () => {
  const total = (costUsd: number, tokens = 0): Extract<AgentEvent, { t: "usage" }> => ({ t: "usage", source: "reported", model: "m", inputTokens: tokens, outputTokens: tokens, cacheReadTokens: tokens, cacheWriteTokens: tokens, costUsd, cumulative: true });
  test("the difference from the previous total of the session; the event loses its cumulative mark", () => {
    const first = usageSince(null, total(1.0, 10), "s")!;
    expect(first.usage).toEqual({ t: "usage", source: "reported", model: "m", inputTokens: 10, outputTokens: 10, cacheReadTokens: 10, cacheWriteTokens: 10, costUsd: 1.0 });
    const second = usageSince(first.total, total(1.5, 25), "s")!;
    expect([second.usage.costUsd, second.usage.inputTokens, second.total.costUsd]).toEqual([0.5, 15, 1.5]);
    expect(usageSince(second.total, total(1.5, 25), "s")).toBeNull(); // nothing grew: no row
  });
  test("a total that went down, or another session, starts from 0", () => {
    const prev = { session: "s", inputTokens: 10, outputTokens: 10, cacheReadTokens: 10, cacheWriteTokens: 10, costUsd: 1.0 };
    expect(usageSince(prev, total(0.4, 4), "s")!.usage.costUsd).toBe(0.4);
    expect(usageSince(prev, total(3.0, 30), "s2")!.usage.costUsd).toBe(3.0);
  });
  test("a model's first total is counted against what the migrated rows booked (credit), and records the part used", () => {
    const a = usageSince(null, total(1.1, 10), "s", 1.25)!;
    expect([a.usage.costUsd, a.total.carried]).toEqual([0, 1.1]);
    const b = usageSince(null, total(0.3, 5), "s", 1.25 - 1.1)!;
    expect([Math.round(b.usage.costUsd! * 1e6) / 1e6, b.total.carried]).toEqual([0.15, 1.25 - 1.1]);
    expect(usageSince({ session: "s", costUsd: 1.1 }, total(1.5, 10), "s", 9)!.usage.costUsd).toBe(0.4); // a prev: no credit
  });
});
