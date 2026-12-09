// types only: a value import would pull the whole protocol (zod schemas) into the page's bundle
import type { ChoiceScore, KernelReportView, Stratum } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { insights as m } from "./i18n/insights.ts";

export type KernelRow = string[];

const DASH = "-";

/** A duration in minutes with one decimal; null (no done Task) is a dash, never 0. */
export const minutesCell = (ms: number | null): string => (ms === null ? DASH : t(m.minutes, { n: (ms / 60_000).toFixed(1) }));
/** A cost with two decimals in dollars; null (no ledger row) is a dash. */
export const usdCell = (x: number | null): string => (x === null ? DASH : `$${x.toFixed(2)}`);
/** A count-like median, at most one decimal; null is a dash. */
export const numCell = (x: number | null): string => (x === null ? DASH : String(Math.round(x * 10) / 10));
/** An instruction size in whole kilobytes; null is a dash. */
export const kbCell = (x: number | null): string => (x === null ? DASH : `${Math.round(x / 1024)} KB`);

/** The reasons a stratum's Tasks were chosen by, the three kinds always and the others only when there are some (the script's order). */
export function reasonsCell(r: Stratum["reasons"]): string {
  const parts = [`${t(m.kernelReasonButton)} ${r.button}`, `${t(m.kernelReasonAuto)} ${r.auto}`, `${t(m.kernelReasonReturned)} ${r.returned}`];
  if (r.other) parts.push(`${t(m.kernelReasonOther)} ${r.other}`);
  return parts.join(" / ");
}

/** A candidate's name: its id, then its title when the meta checkout names one (`プロセス` column). */
export const candidateCell = (s: Stratum & { title?: string }): string => (s.title ? `${s.process} ${s.title}` : s.process);

export function strataHeaders(): string[] {
  return [t(m.kernelColProcess), t(m.kernelColN), t(m.kernelColReason), t(m.kernelColDuration), t(m.kernelColCost), t(m.kernelColInterventions), t(m.kernelColBytes)];
}

/** One row per candidate (the window's strata as the daemon ordered them), the same cells as the script's table. */
export function strataRows(view: KernelReportView): KernelRow[] {
  return view.strata.map((s) => [candidateCell(s), String(s.n), reasonsCell(s.reasons), minutesCell(s.durationMsMedian), usdCell(s.costUsdMedian), numCell(s.interventionsMedian), kbCell(s.instructionBytesMedian)]);
}

export function choiceHeaders(): string[] {
  return [t(m.kernelColChoice), t(m.kernelColChosen), t(m.kernelColReturned), t(m.kernelColMerged)];
}

/** One row per kind of reason (`group` is the core's word for it, shown as the core writes it). */
export function choiceRows(view: KernelReportView): KernelRow[] {
  return view.choices.map((c: ChoiceScore) => [c.group, String(c.chosen), String(c.returned), String(c.merged)]);
}
