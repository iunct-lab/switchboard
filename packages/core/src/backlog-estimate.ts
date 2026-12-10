/**
 * The time an open PBI is expected to take to implement, from the closed PBIs of the same workspace with the same Story Points.
 * The actuals are the run time of the implementation (`implementTimes`: the turns the runner worked, not the wall clock), and
 * nothing is stored: the estimate is read from the actuals every time. `spBaselines` and `estimateOf` are pure; `estimatesOf` reads the actuals.
 */

import type { Database } from "bun:sqlite";
import { median, spread, type Spread } from "./flow.ts";
import { implementTimes } from "./db/issue-work.ts";

/** The closed PBIs read for the actuals are the last this many days; the flow report's `--days 45` is the same window. */
export const ESTIMATE_DAYS = 45;
/** Fewer closed PBIs with the same Story Points than this: no estimate, only the count. */
export const ESTIMATE_MIN = 5;
/** A closed PBI is an outlier when its implementation took more than this times the median of its Story Points (exactly this is within). */
export const OUTLIER_RATIO = 2;

/** A closed PBI's actual: its implementation run time, its split-into-Tasks run time (`splitMs`, 0 = not split), and how many Task Issues it was split into (0 = not split). */
export type PbiActual = { number: number; storyPoints: number; taskIssues: number; implementMs: number; splitMs: number };

/**
 * The closed PBIs of one Story Points value: `count` of them, of which `withTasks` were split into Task Issues. `implementMs` spreads
 * over all `count`; `perTaskMs` (the run time per Task Issue) over the `withTasks` only; `splitMs` (the run time of the split) over the
 * ones that were split (`splitMs` above 0).
 */
export type SpBaseline = { storyPoints: number; count: number; withTasks: number; implementMs: Spread; perTaskMs: Spread; splitMs: Spread };

export type Estimate =
  | { kind: "range"; p25: number; p50: number; p75: number; basis: "tasks" | "points"; taskCount: number; perTaskP50: number | null; count: number; days: number }
  | { kind: "none"; reason: "no-points" | "few"; count: number; days: number };

/** The baselines by Story Points, smallest first. */
export function spBaselines(actuals: PbiActual[]): SpBaseline[] {
  const points = [...new Set(actuals.map((a) => a.storyPoints))].sort((a, b) => a - b);
  return points.map((sp) => {
    const of = actuals.filter((a) => a.storyPoints === sp);
    const withTasks = of.filter((a) => a.taskIssues > 0);
    return {
      storyPoints: sp,
      count: of.length,
      withTasks: withTasks.length,
      implementMs: spread(of.map((a) => a.implementMs)),
      perTaskMs: spread(withTasks.map((a) => a.implementMs / a.taskIssues)),
      splitMs: spread(of.filter((a) => a.splitMs > 0).map((a) => a.splitMs)),
    };
  });
}

/**
 * The estimate of an open PBI. With Task Issues: the Task count times the median run time per Task Issue of the same Story Points.
 * Without: the run time of the same Story Points' PBIs. Fewer than `ESTIMATE_MIN` actuals of the basis: no estimate.
 */
export function estimateOf(baselines: SpBaseline[], storyPoints: number | null, taskCount: number): Estimate {
  if (storyPoints === null) return { kind: "none", reason: "no-points", count: 0, days: ESTIMATE_DAYS };
  const base = baselines.find((b) => b.storyPoints === storyPoints);
  const withTasks = taskCount > 0;
  const count = base ? (withTasks ? base.withTasks : base.count) : 0;
  if (!base || count < ESTIMATE_MIN) return { kind: "none", reason: "few", count, days: ESTIMATE_DAYS };
  if (withTasks) {
    const s = base.perTaskMs;
    return { kind: "range", p25: s.p25! * taskCount, p50: s.p50! * taskCount, p75: s.p75! * taskCount, basis: "tasks", taskCount, perTaskP50: s.p50, count, days: ESTIMATE_DAYS };
  }
  const s = base.implementMs;
  return { kind: "range", p25: s.p25!, p50: s.p50!, p75: s.p75!, basis: "points", taskCount, perTaskP50: null, count, days: ESTIMATE_DAYS };
}

/** A closed PBI in the window: its Story Points (null = none, so it is no actual) and how many Task Issues it was split into. */
export type ClosedPbi = { number: number; storyPoints: number | null; taskIssues: number };
/** An open PBI: its Story Points and its Task Issue count (0 = not split). */
export type OpenPbi = { number: number; storyPoints: number | null; taskCount: number };
/** What `estimatesOf` gives an open PBI: its estimate, and its implementation's run time so far (`elapsed`, null = no implementation Task ran). */
export type ItemEstimate = Estimate & { elapsed: { runMs: number; openSince: number | null } | null };

/**
 * An open or closed PBI judged against the closed PBIs of its Story Points: `judged` with the median and p25–p75 of their
 * implementation run time, the ratio of its own to the median, and whether it is an outlier; otherwise `none` with the reason.
 * `bundled`: the PBI was worked in a bundle Task (its run time is not its own). Pure: the caller reads the actuals.
 */
export type Judgement =
  | { kind: "judged"; implementMs: number; p25: number; p50: number; p75: number; ratio: number; outlier: boolean; count: number; days: number }
  | { kind: "none"; reason: "bundle" | "no-points" | "no-actual" | "few"; count: number; days: number };

export function judgeOf(baselines: SpBaseline[], storyPoints: number | null, implementMs: number, bundled: boolean): Judgement {
  const base = storyPoints === null ? undefined : baselines.find((b) => b.storyPoints === storyPoints);
  const count = base?.count ?? 0;
  if (bundled) return { kind: "none", reason: "bundle", count, days: ESTIMATE_DAYS };
  if (storyPoints === null) return { kind: "none", reason: "no-points", count: 0, days: ESTIMATE_DAYS };
  if (implementMs === 0) return { kind: "none", reason: "no-actual", count, days: ESTIMATE_DAYS };
  if (!base || count < ESTIMATE_MIN) return { kind: "none", reason: "few", count, days: ESTIMATE_DAYS };
  const s = base.implementMs;
  const ratio = implementMs / s.p50!;
  return { kind: "judged", implementMs, p25: s.p25!, p50: s.p50!, p75: s.p75!, ratio, outlier: ratio > OUTLIER_RATIO, count, days: ESTIMATE_DAYS };
}

/** The judged PBIs among `js`: how many had a ratio from half to twice the median (both ends in), of how many were judged. */
export function withinShare(js: Judgement[]): { within: number; judged: number } {
  const judged = js.filter((j): j is Extract<Judgement, { kind: "judged" }> => j.kind === "judged");
  return { within: judged.filter((j) => j.ratio >= 1 / OUTLIER_RATIO && j.ratio <= OUTLIER_RATIO).length, judged: judged.length };
}

/** What a PBI's work counts, to set against the same Story Points' median: Task Issues, PRs, review rounds, implementation launches, and the waits for the person. */
export type PbiProfile = { taskIssues: number; prs: number; reviews: number; implementLaunches: number; userWaits: number };
const PROFILE_KEYS: Array<keyof PbiProfile> = ["taskIssues", "prs", "reviews", "implementLaunches", "userWaits"];

/** Each count of `of` with the median of the same count over `same` (the PBIs of its Story Points); null when `same` is empty. */
export function profileDiffs(of: PbiProfile, same: PbiProfile[]): Array<{ key: keyof PbiProfile; value: number; median: number | null }> {
  return PROFILE_KEYS.map((key) => ({ key, value: of[key], median: median(same.map((p) => p[key])) }));
}

/** The actuals of the closed PBIs that have Story Points and an implementation run time (`times`: `implementTimes`); the others are no actual. */
export function actualsOf(closed: ClosedPbi[], times: Map<number, { implementMs: number; splitMs: number }>): PbiActual[] {
  return closed.flatMap((p) => {
    const t = times.get(p.number);
    return p.storyPoints !== null && t && t.implementMs > 0 ? [{ number: p.number, storyPoints: p.storyPoints, taskIssues: p.taskIssues, implementMs: t.implementMs, splitMs: t.splitMs }] : [];
  });
}

/**
 * The actuals of the closed PBIs of these workspaces (`actualsOf` over `implementTimes`), and the run times of the closed PBIs
 * and of `others` (the open PBIs' numbers, for their own `elapsed`). The window (`ESTIMATE_DAYS`) is the caller's: `closed` is the window.
 */
export function closedActuals(sqlite: Database, workspaceIds: string[], closed: ClosedPbi[], others: number[] = []): { actuals: PbiActual[]; times: ReturnType<typeof implementTimes> } {
  const times = implementTimes(sqlite, workspaceIds, [...closed.map((p) => p.number), ...others]);
  return { actuals: actualsOf(closed, times), times };
}

/**
 * The estimates of the open PBIs of one workspace. The actuals are the closed PBIs' implementation run time (`closedActuals`,
 * a closed PBI with none is no actual); `elapsed` is the open PBI's own. Reads only.
 */
export function estimatesOf(sqlite: Database, workspaceId: string, closed: ClosedPbi[], open: OpenPbi[]): Map<number, ItemEstimate> {
  const { actuals, times } = closedActuals(sqlite, [workspaceId], closed, open.map((p) => p.number));
  const baselines = spBaselines(actuals);
  return new Map(open.map((p) => {
    const t = times.get(p.number);
    const elapsed = t && (t.implementMs > 0 || t.openSince !== null) ? { runMs: t.implementMs, openSince: t.openSince } : null;
    return [p.number, { ...estimateOf(baselines, p.storyPoints, p.taskCount), elapsed }];
  }));
}
