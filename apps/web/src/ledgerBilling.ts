import type { LedgerBilling, LedgerModelRow, LedgerSummary } from "@switchboard/protocol";
import { t, type Msg } from "./i18n.ts";
import { insights as m } from "./i18n/insights.ts";

/** The billing kinds in the order the Ledger offers them: the three of a claude login first, then the other runners' two. */
const BILLING_LABELS: Record<LedgerBilling, Msg> = {
  "claude.ai": m.billingClaudeAi,
  console: m.billingConsole,
  bedrock: m.billingBedrock,
  subscription: m.billingSubscription,
  api: m.billingApi,
};

/** The name of a billing kind as the Ledger shows it (the three logins by the names Anthropic gives them). */
export const billingLabel = (b: LedgerBilling): string => t(BILLING_LABELS[b]);

/** The kinds the Ledger's 課金 select offers after 「すべて」: those the period's rows have and the picked one (it stays offered while the rows are read again), in the fixed order. */
export function billingChoices(models: Pick<LedgerModelRow, "billing">[], picked: LedgerBilling | "" = ""): LedgerBilling[] {
  return (Object.keys(BILLING_LABELS) as LedgerBilling[]).filter((b) => b === picked || models.some((r) => r.billing === b));
}

/** The rows the model table shows: every row for 「すべて」, else the picked kind's (the same model is one row per kind). */
export function billingRows(models: LedgerModelRow[], picked: LedgerBilling | ""): LedgerModelRow[] {
  return picked === "" ? models : models.filter((r) => r.billing === picked);
}

type MachineSpend = LedgerSummary["byMachine"][number];
/** One machine's line under the period's totals. */
export type MachineRow = Omit<MachineSpend, "billing">;

/** The summary's machine × billing kind rows as one row per machine: every kind added for 「すべて」, else the picked kind's only. A machine with none of the picked kind stays, at 0. */
export function machineRows(rows: MachineSpend[], picked: LedgerBilling | ""): MachineRow[] {
  const byMachine = new Map<string | null, MachineRow>();
  for (const r of rows) {
    const sum = byMachine.get(r.machine) ?? { machine: r.machine, todayUsd: 0, weekUsd: 0, billedTodayUsd: 0, billedWeekUsd: 0 };
    byMachine.set(r.machine, sum);
    if (picked !== "" && r.billing !== picked) continue;
    sum.todayUsd += r.todayUsd;
    sum.weekUsd += r.weekUsd;
    sum.billedTodayUsd += r.billedTodayUsd;
    sum.billedWeekUsd += r.billedWeekUsd;
  }
  return [...byMachine.values()];
}

/** The model table's row key: the server groups by runner × model × billing kind × estimated, so an estimate (model null) and another null-model row of the same runner and kind are two rows. */
export const modelRowKey = (row: Pick<LedgerModelRow, "runner" | "model" | "billing" | "estimated">): string => `${row.runner}-${row.model ?? ""}-${row.billing}${row.estimated ? "-estimated" : ""}`;

/** The mark beside a model row's API cost: an unpriced row shows no amount at all (its mark wins), an estimate shows its amount with the mark 見立て. */
export function costMark(row: Pick<LedgerModelRow, "unpriced" | "estimated">): "unpriced" | "estimated" | null {
  if (row.unpriced) return "unpriced";
  return row.estimated ? "estimated" : null;
}

/** What one read of the ledger was for: the period and the billing kind picked. */
export const ledgerReadKey = (days: number, billing: LedgerBilling | ""): string => `${days}:${billing}`;

/** Rows kept with what they were read for. */
export interface ReadFor<T> { key: string; rows: T[] }

/**
 * The rows to show under the heading of `key`: the ones read for it, and none otherwise. The numbers of the period or
 * billing kind picked before are never under the new name — not while the new read is under way, and not when it failed.
 */
export const rowsFor = <T>(held: ReadFor<T> | null, key: string): T[] => (held && held.key === key ? held.rows : []);
