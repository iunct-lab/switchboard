import { describe, expect, test } from "bun:test";
import { FlowStage, type FlowEstimate, type FlowOutlier, type FlowPbi, type FlowSummary, type FlowView } from "@switchboard/protocol";
import { bottleneckLine, flowRows, outlierRows, slowRow, span, spRows, withinLine } from "./flow.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const summary = (p50: Partial<Record<FlowStage, number | null>>, bottleneck: FlowStage | null = null): FlowSummary => ({
  stages: Object.fromEntries(FlowStage.options.map((st) => [st, { p50: p50[st] ?? null, p90: p50[st] === undefined || p50[st] === null ? null : p50[st]! * 2, count: p50[st] == null ? 0 : 3 }])) as FlowSummary["stages"],
  bottleneck,
  closed: 3,
  storyPoints: 9,
});
const view = (current: FlowSummary, previous: FlowSummary): FlowView => ({ days: 30, fetchedAt: 0, current, previous, slowest: [], errors: [], unread: [] });

describe("flow screen", () => {
  test("rows and colors", () => {
    const rows = flowRows(
      view(
        summary({ request: 10 * MIN, split: 60 * MIN, wait: 20 * HOUR, build: 5 * MIN, "review-wait": 4 * MIN, review: 30 * MIN, close: 8 * MIN }, "wait"),
        summary({ request: 10 * MIN, split: 40 * MIN, wait: 10 * HOUR, build: 5 * MIN, "review-wait": 5 * MIN, review: 40 * MIN, close: 8 * MIN }),
      ),
    );
    expect(rows.map((r) => r.stage)).toEqual([...FlowStage.options]); // seven rows, in the order of the way
    const by = Object.fromEntries(rows.map((r) => [r.stage, r]));
    expect(by.split).toMatchObject({ now: "1 時間", before: "40 分", change: "+50%", tone: "slower" });
    expect(by.wait).toMatchObject({ now: "20 時間", change: "+100%", tone: "slower" });
    expect(by.review).toMatchObject({ change: "-25%", tone: "faster" });
    expect(by["review-wait"]).toMatchObject({ change: "-20%", tone: "faster" }); // exactly 20% counts
    expect(by.request).toMatchObject({ change: "+0%", tone: "same" });
    expect(by.build.tone).toBe("same");
    expect(bottleneckLine(view(summary({ wait: 20 * HOUR }, "wait"), summary({})))).toBe("着手待ち（中央値 20 時間）");
  });

  test("unknown stage shows dash", () => {
    const rows = flowRows(view(summary({ build: 5 * MIN }), summary({ split: 5 * MIN })));
    const by = Object.fromEntries(rows.map((r) => [r.stage, r]));
    expect(by.split).toMatchObject({ now: "—", p90: "—", before: "5 分", change: "—", tone: "same" }); // nothing now: no change is told
    expect(by.build).toMatchObject({ now: "5 分", before: "—", change: "—", tone: "same" }); // nothing before: nothing to compare
    expect(span(null)).toBe("—");
    expect(span(30_000)).toBe("1 分未満");
    expect(span(49 * HOUR)).toBe("2 日");
    expect(bottleneckLine(view(summary({}), summary({})))).toBeNull();
  });

  test("a slow PBI shows its total and its longest stage", () => {
    const pbi = { repo: "o/r", workspaceId: "ws_1", number: 7, title: "PBI: x", url: "https://github.com/o/r/issues/7", stages: { request: null, split: HOUR, wait: 3 * HOUR, build: 30 * MIN } } as unknown as FlowPbi;
    // the workspace goes with the row, so the screen opens the PBI's page in the app (the same workspace as its Backlog row)
    expect(slowRow(pbi)).toEqual({ workspaceId: "ws_1", number: 7, title: "PBI: x", url: "https://github.com/o/r/issues/7", total: "4.5 時間", longest: "着手待ち 3 時間" });
    // no stage known at all: no time is told (an empty sum is not "1 分未満")
    expect(slowRow({ ...pbi, stages: { request: null, split: null } } as unknown as FlowPbi)).toMatchObject({ total: "—", longest: "—" });
  });
});

const estimate = (over: Partial<FlowEstimate> = {}): FlowEstimate => ({
  repo: "o/r",
  workspaceId: "ws_1",
  days: 45,
  within: 474,
  judged: 649,
  rows: [
    { storyPoints: 1, count: 29, implementMs: { p25: 7 * MIN, p50: 12 * MIN, p75: 16 * MIN }, perTaskMs: { p25: 10 * MIN, p50: 12 * MIN, p75: 14 * MIN }, splitMs: { p25: null, p50: 2 * MIN, p75: null }, costUsd: { p25: 1, p50: 2.3, p75: 3 }, outliers: 4 },
    { storyPoints: 8, count: 0, implementMs: { p25: null, p50: null, p75: null }, perTaskMs: { p25: null, p50: null, p75: null }, splitMs: { p25: null, p50: null, p75: null }, costUsd: { p25: null, p50: null, p75: null }, outliers: 0 },
  ],
  ...over,
});

describe("flow section's table", () => {
  test("a row: the implementation median with its p25–p75, the Task and split medians, the cost, and the outliers; an unknown median is a dash", () => {
    const [one, none] = spRows(estimate());
    expect(one).toEqual({ repo: "o/r", storyPoints: 1, count: 29, implement: "12 分（7 分〜16 分）", perTask: "12 分", split: "2 分", cost: "$2.30", outliers: "4 件" });
    expect(none).toMatchObject({ storyPoints: 8, count: 0, implement: "—", perTask: "—", split: "—", cost: "—", outliers: "0 件" });
  });

  test("the share within half to twice the median, and no line when no PBI was judged", () => {
    expect(withinLine(estimate())).toBe("中央値の 0.5〜2 倍に入った: 73%（474/649）");
    expect(withinLine(estimate({ within: 0, judged: 0 }))).toBeNull();
  });

  test("the outliers, in the order the flow gives them (newest first); an outlier's line has the SP, the time and the ratio", () => {
    const outlier = (number: number, implementMs: number, ratio: number): FlowOutlier => ({
      repo: "o/r", workspaceId: "ws_1", number, title: `PBI ${number}`, storyPoints: 5, closedAt: "2026-12-05T00:00:00Z",
      judgement: { kind: "judged", implementMs, p25: 0, p50: 0, p75: 0, ratio, outlier: true, count: 215, days: 45 }, diffs: [],
    });
    const v = { ...view(summary({}), summary({})), outliers: [outlier(7386, 4 * HOUR, 2.9), outlier(7328, 73 * MIN, 3.1)] } as FlowView;
    expect(outlierRows(v)).toEqual([
      { key: "o/r#7386", repo: "o/r", workspaceId: "ws_1", number: 7386, title: "PBI 7386", sp: "SP 5", implement: "4 時間", ratio: "2.9 倍" },
      { key: "o/r#7328", repo: "o/r", workspaceId: "ws_1", number: 7328, title: "PBI 7328", sp: "SP 5", implement: "1.2 時間", ratio: "3.1 倍" },
    ]);
    expect(outlierRows({ ...v, outliers: [] } as FlowView)).toEqual([]);
  });
});
