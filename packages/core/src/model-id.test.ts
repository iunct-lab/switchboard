import { expect, test } from "bun:test";
import { createClaudeAdapter } from "@switchboard/adapter-claude";
import { createCodexAdapter } from "@switchboard/adapter-codex";
import type { PricingTable } from "@switchboard/protocol";
import { modelReaderOf, readBuiltinModel } from "./model-id.ts";
import { billingOf, resolveModel } from "./pricing.ts";
import { isFableModel } from "./tasks/state.ts";

const price = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
const table: PricingTable = {
  version: 1,
  billing: { claude: "subscription", codex: "subscription" },
  models: { "claude-sonnet-5-5": price, "claude-fable-5-1": price, "claude-haiku-4-5": price, "gpt-6-luna": price },
  aliases: {},
};
const read = modelReaderOf([createClaudeAdapter(), createCodexAdapter()]);

// id x place: every place that reads a model id gets the same name, Bedrock form and alias, whatever the region prefix or mark
test("a model id reads the same in the price row, the billing kind, the Fable budget and the alias", () => {
  const cases = [
    // id, runner, name, bedrock, alias, price row
    ["claude-sonnet-5-5", "claude", "claude-sonnet-5-5", false, "sonnet", "claude-sonnet-5-5"],
    ["anthropic.claude-sonnet-5-5", "claude", "claude-sonnet-5-5", true, "sonnet", "claude-sonnet-5-5"],
    ["global.anthropic.claude-sonnet-5-5", "claude", "claude-sonnet-5-5", true, "sonnet", "claude-sonnet-5-5"],
    ["jp.anthropic.claude-sonnet-5-5", "claude", "claude-sonnet-5-5", true, "sonnet", "claude-sonnet-5-5"],
    ["claude-fable-5-1[1m]", "claude", "claude-fable-5-1", false, "fable", "claude-fable-5-1"],
    ["global.anthropic.claude-fable-5-2", "claude", "claude-fable-5-2", true, "fable", "claude-fable-5-1"], // 5-2 is no row of its own (a later minor stays unpriced): null below
    ["claude-haiku-4-5-20251001", "claude", "claude-haiku-4-5-20251001", false, "haiku", "claude-haiku-4-5"],
    ["jp.openai.gpt-6-luna", "codex", "gpt-6-luna", true, undefined, "gpt-6-luna"],
    ["openai.gpt-6-luna", "codex", "gpt-6-luna", true, undefined, "gpt-6-luna"],
    ["gpt-6-luna", "codex", "gpt-6-luna", false, undefined, "gpt-6-luna"],
  ] as const;
  for (const [id, runner, name, bedrock, alias, row] of cases) {
    const r = read(runner, id);
    expect(r.name, id).toBe(name);
    expect(r.bedrock, id).toBe(bedrock);
    expect(r.alias, id).toBe(alias);
    expect(billingOf(table, read, runner, id), id).toBe(bedrock ? "bedrock" : runner === "claude" ? "claude.ai" : "subscription");
    expect(isFableModel(r), id).toBe(alias === "fable");
    // a later Fable minor is not priced (a different tier): the price row is null there, the reading is not
    expect(resolveModel(table, read, id, runner)?.name ?? null, id).toBe(name === "claude-fable-5-2" ? null : row);
  }
  // the same reading from the built-in functions (migrations, scripts)
  for (const [id, runner] of cases) expect(readBuiltinModel(runner, id)).toEqual(read(runner, id));
});

test("a runner with no readModel reads an id as it is, and is never Bedrock's", () => {
  const custom = modelReaderOf([{ id: "custom:x" }]);
  expect(custom("custom:x", "global.anthropic.claude-sonnet-5-5")).toEqual({ name: "global.anthropic.claude-sonnet-5-5", bedrock: false });
  expect(custom("claude", "claude-sonnet-5-5")).toEqual({ name: "claude-sonnet-5-5", bedrock: false });
  expect(isFableModel(null)).toBe(false);
});
