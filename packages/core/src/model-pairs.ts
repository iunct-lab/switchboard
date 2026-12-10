/**
 * The implementation of each PBI by the model pair it ran under: the model the Task ran on (`tasks.model`) and the model it
 * handed each Task's implementation to (the `delegatedNote` line, `implementTasksOf`). A PBI whose Tasks ran under two or more
 * pairs is `MIXED`. Pure: the caller reads the rows (`implementTasksOf`, `implementTimes`, the PRs of `flowOfPbi`).
 */
import { type Spread, spread } from "./flow.ts";

/** The fewest PBIs a pair needs before its ratio against another pair is printed: the count a comparison needs, not a setting. */
export const PAIR_MIN = 10;
/** The row of a PBI whose implementation Tasks ran under two or more pairs. */
export const MIXED = "混在";

/** One implementation Task: the model it ran on (null = not set), the model it handed its implementation to (null = none), its judged result and cost. */
export type PairTask = { model: string | null; delegated: string | null; judged: string | null; costUsd: number };

/** A closed PBI with at least one implementation Task. `implementMs` is its implementation's run time; `prs` are its merged PRs and their review rounds. */
export type PairPbi = {
  number: number;
  storyPoints: number | null;
  tasks: PairTask[];
  implementMs: number;
  prs: Array<{ number: number; reviews: number }>;
};

/** One row: the PBIs of one Story Points under one pair (or `MIXED`). `judged` counts the Tasks by judged result (`未判定` when none). */
export type PairRow = {
  storyPoints: number;
  pair: string;
  count: number;
  implementMs: Spread;
  costUsd: Spread;
  reviewsPerPr: Spread;
  launches: Spread;
  revertedPrs: number | null;
  prs: number;
  judged: Record<string, number>;
};

/** The pair of one Task as the table names it: `<model> / <delegated>`, `既定` for no model and `任せない` for no delegation. */
export function pairOf(t: { model: string | null; delegated: string | null }): string {
  return `${t.model ?? "既定"} / ${t.delegated ?? "任せない"}`;
}

/**
 * The PBIs by Story Points and pair (a PBI with no Story Points is left out). A PBI whose Tasks have one pair is in that pair's row,
 * one with two or more is in `MIXED`. Within a Story Points value the pairs come by count (more first, then by name) and `MIXED` last.
 * `costUsd` is the PBI's implementation cost, `reviewsPerPr` the per-PBI mean of its PRs' review rounds (a PBI with no PR is left out of it),
 * `launches` the number of implementation Tasks, `revertedPrs` the PRs of the row that are in `reverted` (null when `reverted` is not read).
 */
export function actualsByModelPair(pbis: PairPbi[], reverted: Set<number> | null): PairRow[] {
  const groups = new Map<string, { storyPoints: number; pair: string; of: PairPbi[] }>();
  for (const p of pbis) {
    if (p.storyPoints === null || p.tasks.length === 0) continue;
    const pairs = new Set(p.tasks.map(pairOf));
    const pair = pairs.size === 1 ? [...pairs][0]! : MIXED;
    const key = `${p.storyPoints}\n${pair}`;
    const group = groups.get(key) ?? { storyPoints: p.storyPoints, pair, of: [] };
    group.of.push(p);
    groups.set(key, group);
  }
  const rows = [...groups.values()].map(({ storyPoints, pair, of }): PairRow => {
    const judged: Record<string, number> = {};
    for (const t of of.flatMap((p) => p.tasks)) {
      const key = t.judged ?? "未判定";
      judged[key] = (judged[key] ?? 0) + 1;
    }
    const prs = new Set(of.flatMap((p) => p.prs.map((r) => r.number)));
    const reviewMeans = of.flatMap((p) => (p.prs.length ? [p.prs.reduce((s, r) => s + r.reviews, 0) / p.prs.length] : []));
    return {
      storyPoints,
      pair,
      count: of.length,
      implementMs: spread(of.map((p) => p.implementMs)),
      costUsd: spread(of.map((p) => p.tasks.reduce((s, t) => s + t.costUsd, 0))),
      reviewsPerPr: spread(reviewMeans),
      launches: spread(of.map((p) => p.tasks.length)),
      revertedPrs: reverted === null ? null : [...prs].filter((n) => reverted.has(n)).length,
      prs: prs.size,
      judged,
    };
  });
  return rows.sort((a, b) => a.storyPoints - b.storyPoints || Number(a.pair === MIXED) - Number(b.pair === MIXED) || b.count - a.count || (a.pair < b.pair ? -1 : a.pair > b.pair ? 1 : 0));
}

/** `a` over `b` as a ratio of their medians (b ÷ a), 2 decimals; `-` when either is missing or a is 0. */
const ratio = (a: number | null, b: number | null): string => (a === null || b === null || a === 0 ? "-" : (b / a).toFixed(2));
const part = (label: string, r: string): string => (r === "-" ? `${label} -` : `${label} ×${r}`);

/**
 * The comparisons between the pairs of one Story Points (`MIXED` is not compared): for each two pairs with at least `PAIR_MIN` PBIs,
 * one line `SP n: <A> と <B> の違い 時間 ×r・費用 ×r・レビュー ×r（a 件・b 件）`, A the one with more PBIs. The ratios are B's medians
 * over A's, so a ratio above 1 means B is larger. A pair with fewer PBIs gets one line `件数不足` and no ratio.
 */
export function pairDiffs(rows: PairRow[]): string[] {
  const out: string[] = [];
  const points = [...new Set(rows.map((r) => r.storyPoints))].sort((a, b) => a - b);
  for (const sp of points) {
    const pairs = rows.filter((r) => r.storyPoints === sp && r.pair !== MIXED);
    if (pairs.length < 2) continue;
    const enough = pairs.filter((r) => r.count >= PAIR_MIN);
    for (let i = 0; i < enough.length; i++) {
      for (let j = i + 1; j < enough.length; j++) {
        const a = enough[i]!;
        const b = enough[j]!;
        const diff = [
          part("時間", ratio(a.implementMs.p50, b.implementMs.p50)),
          part("費用", ratio(a.costUsd.p50, b.costUsd.p50)),
          part("レビュー", ratio(a.reviewsPerPr.p50, b.reviewsPerPr.p50)),
        ].join("・");
        out.push(`SP ${sp}: ${a.pair} と ${b.pair} の違い ${diff}（${a.count} 件・${b.count} 件）`);
      }
    }
    for (const r of pairs.filter((x) => x.count < PAIR_MIN)) out.push(`SP ${sp}: ${r.pair} 件数不足（${r.count} 件。比は ${PAIR_MIN} 件から）`);
  }
  return out;
}
