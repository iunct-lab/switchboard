import { existsSync, readFileSync } from "node:fs";
import type { AgentEvent, LedgerBilling, LedgerRow, LoginKind, PricingTable, RunnerId, Task } from "@switchboard/protocol";
import { PricingTable as PricingSchema } from "@switchboard/protocol";
import type { ModelReader } from "./model-id.ts";

/**
 * Pricing (proposal Screen D): the price table is data, not code. Runners that report tokens but no cost
 * (Codex) get an API-equivalent figure from it; subscription runners show 実課金 0 next to the API-equivalent number.
 */
export function loadPricing(paths: string[], log: (m: string) => void = (m) => console.warn(m)): { table: PricingTable; source: string; problems: string[] } {
  const problems: string[] = [];
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      const parsed = PricingSchema.safeParse(JSON.parse(readFileSync(p, "utf8")));
      if (parsed.success) return { table: parsed.data, source: p, problems };
      problems.push(`${p}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    } catch (e) {
      problems.push(`${p}: ${String((e as Error).message ?? e)}`);
    }
    log(`pricing: ignoring invalid table ${problems.at(-1)}`);
  }
  return { table: { version: 1, billing: {}, models: {}, aliases: {} }, source: "builtin", problems };
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The 1-hour part of cacheWriteTokens, priced at cacheWrite1h (falls back to cacheWrite). */
  cacheWrite1hTokens?: number;
}

/**
 * Resolve a model name to a price row: exact, then alias, then the name without a trailing date suffix
 * (claude-sonnet-5-20260301 → claude-sonnet-5), then the longest priced name it starts with. A context-window tag
 * (claude-fable-5-1[1m]) is dropped first. The prefix match skips a version segment (claude-fable-5-2 is not
 * claude-fable-5): a newer minor is a different price tier, so it stays unpriced. Only when the runner reported no
 * model at all does the runner's alias (its default model) apply — a named but unknown model is unpriced. That alias
 * price is an estimate of an unknown model: `ledgerRowFor` books it without the alias's name.
 */
export function resolveModel(table: PricingTable, read: ModelReader, model: string | null | undefined, runner: RunnerId): { name: string; price: PricingTable["models"][string] } | null {
  const hit = (m: string | undefined) => (m && table.models[m] ? { name: m, price: table.models[m]! } : null);
  if (model) {
    const tagless = model.replace(/\[[^\]]*\]$/, "");
    const lookup = (n: string) => hit(n) ?? hit(table.aliases[n]) ?? hit(n.replace(/-\d{8}(-v\d+:\d+)?$/, ""));
    // Amazon Bedrock's form (global.anthropic.claude-haiku-5-5, openai.gpt-6-luna) is the same model: after the
    // id as written (a row or an alias of the user's own wins), the runner's own name for it prices it
    const { name } = read(runner, model);
    const direct = lookup(tagless) ?? lookup(name);
    if (direct) return direct;
    const prefix = Object.keys(table.models)
      .filter((m) => name.startsWith(m + "@") || (name.startsWith(m + "-") && !/^\d{1,7}(\D|$)/.test(name.slice(m.length + 1))))
      .sort((a, b) => b.length - a.length)[0];
    return hit(prefix);
  }
  return hit(table.aliases[runner]);
}

type Price = PricingTable["models"][string];

/** The row's price at `ts` (ms): the last change whose `from` (00:00 UTC) is not after `ts`, over the row. No `ts` = the row. */
export function effectivePrice(price: Price, ts?: number): Price {
  if (ts === undefined || !price.changes?.length) return price;
  const change = [...price.changes].sort((a, b) => a.from.localeCompare(b.from)).filter((c) => Date.parse(`${c.from}T00:00:00Z`) <= ts).at(-1);
  if (!change) return price;
  const { from: _from, ...fields } = change;
  return { ...price, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) };
}

/** API-equivalent cost in USD at `ts` (the usage time); `priced` is false when the model is unknown (cost 0, flagged in the UI). */
export function priceUsage(table: PricingTable, read: ModelReader, model: string | null | undefined, runner: RunnerId, u: Usage, ts?: number): { costUsd: number; priced: boolean; model: string | null } {
  const r = resolveModel(table, read, model, runner);
  if (!r) return { costUsd: 0, priced: false, model: model ?? null };
  const p = effectivePrice(r.price, ts);
  const perM = (n: number, price: number) => (n / 1_000_000) * price;
  const write1h = Math.min(u.cacheWrite1hTokens ?? 0, u.cacheWriteTokens);
  const costUsd = perM(u.inputTokens, p.input) + perM(u.outputTokens, p.output) + perM(u.cacheReadTokens, p.cacheRead) + perM(u.cacheWriteTokens - write1h, p.cacheWrite) + perM(write1h, p.cacheWrite1h ?? p.cacheWrite);
  return { costUsd: Math.round(costUsd * 1e6) / 1e6, priced: true, model: r.name };
}

/**
 * The billing kind of a usage whose login is not known, from whether it is charged: a Bedrock model id (as its runner's adapter reads it) is Bedrock's
 * whatever the runner, a claude usage is the Claude account's (not charged) or the Anthropic Console's (charged), another
 * runner's is its plan's or pay-as-you-go. Also how a row recorded before the kind was kept gets one (db/migrations/0030-ledger-billing.ts).
 */
export function billingFromRow(read: ModelReader, runner: RunnerId, model: string | null | undefined, charged: boolean): LedgerBilling {
  if (model && read(runner, model).bedrock) return "bedrock";
  if (runner === "claude") return charged ? "console" : "claude.ai";
  return charged ? "api" : "subscription";
}

/**
 * Where the bill of this usage goes. A Bedrock model id first (the Task ran there whatever the login says now), then the
 * login the runner reported (`claude auth status`), else pricing.json's `billing` for the runner — a runner missing
 * from it counts as pay-as-you-go, the conservative reading for the money column.
 */
export function billingOf(table: PricingTable, read: ModelReader, runner: RunnerId, model?: string | null, login?: LoginKind): LedgerBilling {
  if (model && read(runner, model).bedrock) return "bedrock";
  return login ?? billingFromRow(read, runner, model, (table.billing[runner] ?? "api") === "api");
}

/** Whether a billing kind is charged per use: everything but a plan that covers it. */
export const isCharged = (billing: LedgerBilling): boolean => billing !== "claude.ai" && billing !== "subscription";

/** What the user actually pays for this usage: the API price where the billing kind is charged per use, 0 under a plan. */
export function billedUsd(table: PricingTable, read: ModelReader, runner: RunnerId, apiCostUsd: number, model?: string | null, login?: LoginKind): number {
  return isCharged(billingOf(table, read, runner, model, login)) ? apiCostUsd : 0;
}

/**
 * The ledger row for one usage event: the runner's own cost when it reported one (`reported`), else the table's
 * API-equivalent figure (`priced` when the model's name is known; `estimated` when no name was given and the runner's
 * alias priced it; `unpriced` = no price, cost 0). The model recorded is the one the usage or the Task named, never the
 * price row it resolved to: a name the usage did not give is null, and its alias price is only the estimate of the cost.
 * Shared by the live task path and the history importer so both books agree.
 * `options.session` = the runner's session id the usage belongs to (null = the runner names none; required, so a caller cannot leave it out).
 * `options.login` = the runner's login when the usage happened (undefined = not known: pricing.json's `billing` decides); the
 * row keeps the billing kind, and what is charged follows from it. Without a table everything not known to be a plan's is charged.
 */
export function ledgerRowFor(table: PricingTable | undefined, read: ModelReader, task: Pick<Task, "id" | "runner" | "model">, ev: Extract<AgentEvent, { t: "usage" }>, ts: number, { session, login }: { session: string | null; login?: LoginKind }): LedgerRow {
  const priced = ev.costUsd === undefined && table ? priceUsage(table, read, ev.model ?? task.model, task.runner, ev, ts) : null;
  const costUsd = ev.costUsd ?? priced?.costUsd ?? 0;
  const billing = billingOf(table ?? { version: 1, billing: {}, models: {}, aliases: {} }, read, task.runner, ev.model ?? task.model ?? priced?.model, login);
  const named = ev.model ?? task.model ?? null;
  return {
    taskId: task.id,
    runner: task.runner,
    model: named,
    inputTokens: ev.inputTokens,
    outputTokens: ev.outputTokens,
    cacheRead: ev.cacheReadTokens,
    cacheWrite: ev.cacheWriteTokens,
    cacheWrite1h: ev.cacheWrite1hTokens ?? 0,
    costUsd,
    billedUsd: isCharged(billing) ? costUsd : 0,
    billing,
    source: ev.costUsd !== undefined ? "reported" : !priced?.priced ? "unpriced" : named ? "priced" : "estimated",
    ts,
    session,
  };
}

/** What a ledger row keeps of a cumulative report: the runner session and its running total for the row's model. */
export interface ReportedTotal {
  session?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  /** The part of costUsd already booked by the migrated rows (`credit` of usageSince), on the model's first row after them. */
  carried?: number;
}

const TOTAL_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"] as const;

/**
 * The turn's share of a cumulative usage (`ev.cumulative`, Claude's `result`): the difference from `prev`, the previous
 * total of the same Task and model. A total that went down, or one of another runner session, starts again from 0
 * (a new session that does not carry the old one's total). With no `prev`, `credit` is what the Task's migrated rows
 * already booked of this same session, which they could not split by model (0 for another session): the
 * model's first total is counted against it, and the part used goes into `carried`. null when nothing grew — a result repeating the last total adds no row.
 */
export function usageSince(prev: ReportedTotal | null, ev: Extract<AgentEvent, { t: "usage" }>, session: string | null, credit = 0): { usage: Extract<AgentEvent, { t: "usage" }>; total: ReportedTotal } | null {
  const total: ReportedTotal = { session, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, cacheReadTokens: ev.cacheReadTokens, cacheWriteTokens: ev.cacheWriteTokens, costUsd: ev.costUsd ?? 0 };
  const { cumulative: _c, ...turn } = ev;
  const fresh = !prev || (!!prev.session && !!session && prev.session !== session) || TOTAL_KEYS.some((k) => prev[k] !== undefined && total[k]! < prev[k]!);
  const carried = prev ? 0 : Math.min(total.costUsd, Math.max(0, credit));
  if (carried > 0) total.carried = carried;
  const less = (k: (typeof TOTAL_KEYS)[number]) => (fresh ? total[k]! : total[k]! - (prev[k] ?? 0));
  const usage = { ...turn, inputTokens: less("inputTokens"), outputTokens: less("outputTokens"), cacheReadTokens: less("cacheReadTokens"), cacheWriteTokens: less("cacheWriteTokens"), costUsd: Math.round((less("costUsd") - carried) * 1e10) / 1e10 };
  if (TOTAL_KEYS.every((k) => usage[k] === 0)) return null;
  return { usage, total };
}
