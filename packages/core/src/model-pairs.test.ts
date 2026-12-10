import { expect, test } from "bun:test";
import { actualsByModelPair, MIXED, PAIR_MIN, pairDiffs, pairOf, type PairPbi, type PairTask } from "./model-pairs.ts";

const MIN = 60_000;
const task = (model: string | null, delegated: string | null, judged: string | null = "finished", costUsd = 1): PairTask => ({ model, delegated, judged, costUsd });
const pbi = (number: number, storyPoints: number | null, tasks: PairTask[], minutes: number, prs: Array<{ number: number; reviews: number }> = []): PairPbi => ({ number, storyPoints, tasks, implementMs: minutes * MIN, prs });

test("a Task with no model and no delegation is named 既定 / 任せない, and a model is named as recorded", () => {
  expect(pairOf({ model: null, delegated: null })).toBe("既定 / 任せない");
  expect(pairOf({ model: "model-a", delegated: "model-b" })).toBe("model-a / model-b");
});

test("PBIs go into their pair's row, a PBI whose Tasks ran under two pairs into the mixed row, and that row comes last", () => {
  const rows = actualsByModelPair(
    [pbi(1, 3, [task("model-a", null)], 10), pbi(2, 3, [task("model-b", "model-c")], 20), pbi(3, 3, [task("model-a", null), task("model-b", "model-c")], 30), pbi(4, 5, [task(null, null)], 5)],
    null,
  );
  expect(rows.map((r) => [r.storyPoints, r.pair, r.count])).toEqual([
    [3, "model-a / 任せない", 1],
    [3, "model-b / model-c", 1],
    [3, MIXED, 1],
    [5, "既定 / 任せない", 1],
  ]);
  expect(rows[2]!.implementMs.p50).toBe(30 * MIN);
});

test("a PBI with no Story Points or no implementation Task is left out", () => {
  const rows = actualsByModelPair([pbi(1, null, [task("model-a", null)], 10), pbi(2, 3, [], 10)], null);
  expect(rows).toEqual([]);
});

test("revertedPrs counts the row's PRs that a later PR reverted, and is null when none were read", () => {
  const pbis = [pbi(1, 3, [task("model-a", null)], 10, [{ number: 101, reviews: 2 }]), pbi(2, 3, [task("model-b", "model-c")], 20, [{ number: 102, reviews: 1 }])];
  const read = actualsByModelPair(pbis, new Set([102]));
  expect(read.map((r) => [r.pair, r.prs, r.revertedPrs])).toEqual([
    ["model-a / 任せない", 1, 0],
    ["model-b / model-c", 1, 1],
  ]);
  expect(actualsByModelPair(pbis, null).map((r) => r.revertedPrs)).toEqual([null, null]);
});

test("reviewsPerPr is the mean of a PBI's PRs' review rounds, and the judged counts give a task with no judgement 未判定", () => {
  const [row] = actualsByModelPair([pbi(1, 3, [task("model-a", null, "finished"), task("model-a", null, null)], 10, [{ number: 101, reviews: 1 }, { number: 102, reviews: 3 }])], null);
  expect(row!.reviewsPerPr.p50).toBe(2);
  expect(row!.judged).toEqual({ finished: 1, 未判定: 1 });
  expect(row!.launches.p50).toBe(2);
});

/** `n` PBIs of one pair: each with one Task of `cost` and one PR of `reviews` review rounds, the given minutes of implementation. */
const many = (n: number, pair: { model: string | null; delegated: string | null }, minutes: number, cost: number, reviews: number, from: number) =>
  Array.from({ length: n }, (_, i) => pbi(from + i, 3, [task(pair.model, pair.delegated, "finished", cost)], minutes, [{ number: 1000 * from + i, reviews }]));

test("two pairs of 10 PBIs each give one line with the ratios of the medians, the one with more PBIs first", () => {
  const rows = actualsByModelPair([...many(PAIR_MIN, { model: "model-a", delegated: null }, 10, 1, 2, 1), ...many(PAIR_MIN, { model: "model-b", delegated: "model-c" }, 20, 3, 1, 100)], null);
  expect(pairDiffs(rows)).toEqual(["SP 3: model-a / 任せない と model-b / model-c の違い 時間 ×2.00・費用 ×3.00・レビュー ×0.50（10 件・10 件）"]);
});

test("a pair with 9 PBIs gets 件数不足 and no ratio against the others", () => {
  const rows = actualsByModelPair([...many(PAIR_MIN, { model: "model-a", delegated: null }, 10, 1, 2, 1), ...many(PAIR_MIN - 1, { model: "model-b", delegated: "model-c" }, 20, 3, 1, 100)], null);
  expect(pairDiffs(rows)).toEqual(["SP 3: model-b / model-c 件数不足（9 件。比は 10 件から）"]);
});

test("the mixed row is not compared, and a Story Points value with one pair gives no line", () => {
  const rows = actualsByModelPair([...many(PAIR_MIN, { model: "model-a", delegated: null }, 10, 1, 2, 1), pbi(500, 3, [task("model-a", null), task("model-b", "model-c")], 30)], null);
  expect(pairDiffs(rows)).toEqual([]);
});
