import type { Ask, LedgerSummary } from "@switchboard/protocol";
import { quotaStale } from "./quota.ts";

type Window = LedgerSummary["quota"][number];

export type HomeBand = {
  /** null until the ledger is read. */
  todayUsd: number | null;
  /** The fullest usage window that still says something: reported within a day and not reset since. */
  quota: Window | null;
  stuck: number;
  stalled: boolean;
  /** Something stopped by itself: the band is drawn to be noticed. */
  alert: boolean;
};

/** The one line over Home's conversation: today's cost, the fullest window, the schedules stuck on a stop. */
export function homeBand(ledger: LedgerSummary | null, stuck: readonly unknown[], stall: Ask | null, now = Date.now()): HomeBand {
  const live = (ledger?.quota ?? []).filter((q) => !quotaStale(q.ts, now) && !(q.resetsAt && q.resetsAt * 1000 <= now));
  const quota = live.reduce<Window | null>((top, q) => (!top || q.utilization > top.utilization ? q : top), null);
  return { todayUsd: ledger?.todayUsd ?? null, quota, stuck: stuck.length, stalled: !!stall, alert: stuck.length > 0 || !!stall };
}
