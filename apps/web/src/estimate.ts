import type { BacklogEstimate, BacklogItem } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { backlog as m } from "./i18n/backlog.ts";

/** A run time as the screen says it: `N 分` under 120 minutes, then `X.Y 時間` (the minutes are cut, not rounded, so 119 min never reads as 2.0 h). */
export function fmtRunTime(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 120) return t(m.runMinutes, { n: min });
  return t(m.runHours, { h: (min / 60).toFixed(1) });
}

/** The implementation's run time so far: its turns, plus the running turn from `openSince` to `now` (the wait between turns left out). */
export function runSoFar(elapsed: { runMs: number; openSince: number | null }, now: number): number {
  return elapsed.runMs + (elapsed.openSince !== null ? Math.max(0, now - elapsed.openSince) : 0);
}

/**
 * The estimate in a Backlog row's SP line: the range's median; in progress (the implementation has run), `経過 / 約 見込み`, and
 * `over` once the run time is more than twice the median. null for a request (no estimate is read for it).
 */
export function rowEstimate(item: BacklogItem, now: number): { text: string; over: boolean } | null {
  const e = item.estimate;
  if (!e) return null;
  if (e.kind === "none") return { text: t(m.estimateNone), over: false };
  const about = t(m.estimateAbout, { span: fmtRunTime(e.p50) });
  if (item.stage === "in-progress" && e.elapsed && (e.elapsed.runMs > 0 || e.elapsed.openSince !== null)) {
    const elapsed = runSoFar(e.elapsed, now);
    return { text: t(m.estimateElapsed, { elapsed: fmtRunTime(elapsed), span: fmtRunTime(e.p50) }), over: elapsed > 2 * e.p50 };
  }
  return { text: about, over: false };
}

/** The PBI page's fact line: `見込み 約 85 分` for a range, null otherwise. */
export function factEstimate(e: BacklogEstimate | null): string | null {
  return e?.kind === "range" ? t(m.estimateFact, { span: fmtRunTime(e.p50) }) : null;
}

/** The PBI page's 根拠の 1 行: the range and the basis it came from, or why there is none. `storyPoints` is the PBI's own. */
export function estimateBasis(e: BacklogEstimate, storyPoints: number | null): string {
  if (e.kind === "none") {
    if (e.reason === "no-points") return t(m.basisNoPoints);
    return t(m.basisFew, { sp: storyPoints ?? "—", count: e.count });
  }
  const range = { p50: fmtRunTime(e.p50), p25: fmtRunTime(e.p25), p75: fmtRunTime(e.p75), days: e.days, count: e.count };
  if (e.basis === "tasks" && e.perTaskP50 !== null) return t(m.basisTasks, { ...range, tasks: e.taskCount, per: fmtRunTime(e.perTaskP50) });
  return t(m.basisPoints, { ...range, sp: storyPoints ?? "—" });
}
