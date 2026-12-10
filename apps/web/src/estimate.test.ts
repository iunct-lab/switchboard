import { expect, test } from "bun:test";
import type { BacklogEstimate, BacklogItem } from "@switchboard/protocol";
import { estimateBasis, fmtRunTime, rowEstimate } from "./estimate.ts";

const MIN = 60_000;
const item = (over: Partial<BacklogItem>): BacklogItem => ({ number: 1, title: "t", url: "u", type: "pbi", stage: "ready", priority: "P1", storyPoints: 5, estimate: null, activeTaskId: null, lastTask: null, ...over }) as unknown as BacklogItem;
const range = (over: Partial<Extract<BacklogEstimate, { kind: "range" }>> = {}): BacklogEstimate => ({ kind: "range", p25: 34 * MIN, p50: 44 * MIN, p75: 68 * MIN, basis: "tasks", taskCount: 2, perTaskP50: 22 * MIN, count: 215, days: 45, elapsed: null, ...over }) as BacklogEstimate;

test("fmtRunTime: minutes under 120, then hours with one decimal; 119 min stays minutes, 120 min is 2.0 hours", () => {
  expect(fmtRunTime(119 * MIN)).toBe("119 分");
  expect(fmtRunTime(120 * MIN)).toBe("2.0 時間");
  expect(fmtRunTime(126 * MIN)).toBe("2.1 時間");
  expect(fmtRunTime(0)).toBe("0 分");
});

test("rowEstimate: a Ready row shows its median; a request and an Issue with no estimate show nothing", () => {
  expect(rowEstimate(item({ estimate: range() }), 0)).toEqual({ text: "約 44 分", over: false });
  expect(rowEstimate(item({ type: "request", estimate: null }), 0)).toBeNull();
});

test("rowEstimate: in progress shows `経過 / 約 見込み`, and the elapsed moves with now (the wait between turns is left out)", () => {
  const now = 1_000 * MIN;
  const running = item({ stage: "in-progress", estimate: range({ elapsed: { runMs: 19 * MIN, openSince: now - 12 * MIN } }) });
  expect(rowEstimate(running, now)).toEqual({ text: "31 分 / 約 44 分", over: false });
  expect(rowEstimate(running, now + 5 * MIN)).toEqual({ text: "36 分 / 約 44 分", over: false });
  // no turn of the implementation has run yet: the median alone
  expect(rowEstimate(item({ stage: "in-progress", estimate: range({ elapsed: { runMs: 0, openSince: null } }) }), now)).toEqual({ text: "約 44 分", over: false });
});

test("rowEstimate: more than twice the median is over (amber), exactly twice is not", () => {
  const e = (runMs: number) => rowEstimate(item({ stage: "in-progress", estimate: range({ elapsed: { runMs, openSince: null } }) }), 0);
  expect(e(88 * MIN)).toEqual({ text: "88 分 / 約 44 分", over: false });
  expect(e(88 * MIN + 1).over).toBe(true);
});

test("rowEstimate: no estimate says 見込みなし", () => {
  expect(rowEstimate(item({ estimate: { kind: "none", reason: "few", count: 4, days: 45, elapsed: null } }), 0)).toEqual({ text: "見込みなし", over: false });
});

test("estimateBasis: the three basis wordings and the no-points case", () => {
  expect(estimateBasis(range(), 5)).toBe("実装の見込み: 約 44 分（34 分〜68 分） — Task 2 件 × 1 件あたり約 22 分。直近 45 日の 215 件から");
  expect(estimateBasis(range({ basis: "points", taskCount: 0, perTaskP50: null }), 5)).toBe("実装の見込み: 約 44 分（34 分〜68 分） — SP 5 の実績から。直近 45 日の 215 件から");
  expect(estimateBasis({ kind: "none", reason: "few", count: 4, days: 45, elapsed: null }, 5)).toBe("実装の見込みなし — SP 5 の実績が 4 件");
  expect(estimateBasis({ kind: "none", reason: "no-points", count: 0, days: 45, elapsed: null }, null)).toBe("実装の見込みなし — SP が無い");
});
