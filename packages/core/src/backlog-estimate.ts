/**
 * The time an open PBI is expected to take to implement, from the closed PBIs of the same workspace with the same Story Points.
 * The actuals are the run time of the implementation (`implementTimes`: the turns the runner worked, not the wall clock), and
 * nothing is stored: the estimate is read from the actuals every time. `spBaselines` and `estimateOf` are pure; `estimatesOf` reads the actuals.
 */

import type { Database } from "bun:sqlite";
import { spread, type Spread } from "./flow.ts";
import { implementTimes } from "./db/issue-work.ts";

/** The closed PBIs read for the actuals are the last this many days; the flow report's `--days 45` is the same window. */
export const ESTIMATE_DAYS = 45;
/** Fewer closed PBIs with the same Story Points than this: no estimate, only the count. */
export const ESTIMATE_MIN = 5;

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

/** The actuals of the closed PBIs that have Story Points and an implementation run time (`times`: `implementTimes`); the others are no actual. */
export function actualsOf(closed: ClosedPbi[], times: Map<number, { implementMs: number; splitMs: number }>): PbiActual[] {
  return closed.flatMap((p) => {
    const t = times.get(p.number);
    return p.storyPoints !== null && t && t.implementMs > 0 ? [{ number: p.number, storyPoints: p.storyPoints, taskIssues: p.taskIssues, implementMs: t.implementMs, splitMs: t.splitMs }] : [];
  });
}

/**
 * The estimates of the open PBIs of one workspace. The actuals are the closed PBIs' implementation run time (`implementTimes`,
 * a closed PBI with none is no actual); `elapsed` is the open PBI's own. Reads only.
 */
export function estimatesOf(sqlite: Database, workspaceId: string, closed: ClosedPbi[], open: OpenPbi[]): Map<number, ItemEstimate> {
  const times = implementTimes(sqlite, [workspaceId], [...closed, ...open].map((p) => p.number));
  const baselines = spBaselines(actualsOf(closed, times));
  return new Map(open.map((p) => {
    const t = times.get(p.number);
    const elapsed = t && (t.implementMs > 0 || t.openSince !== null) ? { runMs: t.implementMs, openSince: t.openSince } : null;
    return [p.number, { ...estimateOf(baselines, p.storyPoints, p.taskCount), elapsed }];
  }));
}
