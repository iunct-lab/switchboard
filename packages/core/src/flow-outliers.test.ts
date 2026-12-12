import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, FlowPbi } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { flowOutliers } from "./flow-outliers.ts";
import type { StoredRecords } from "../../../ops-kit/src/backlog-client.ts";

const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-10T00:00:00Z");
const iso = (t: number) => new Date(t).toISOString();

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-outliers-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const start = (): AgentEvent => ({ t: "session.start", runnerSessionId: "s", model: "m", effort: "e" }) as unknown as AgentEvent;
const end = (): AgentEvent => ({ t: "session.end", summary: "done" }) as unknown as AgentEvent;

/** The implementation Task of `issue` in workspace `ws-a`, one turn of `minutes` (its run time is what the judgement reads). */
function implement(issue: number, minutes: number): void {
  const id = `impl-${issue}`;
  db.sqlite
    .query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, created_at, updated_at, status_at, stage_issue, stage_action) VALUES (?, 'ws-a', ?, 'claude', '/w', '[]', 'done', 1, 1, 1, ?, 'complete')")
    .run(id, id, issue);
  db.appendEventAt(id, start(), 1_000);
  db.appendEventAt(id, end(), 1_000 + minutes * MIN);
}

/** Only what `closedPbis` reads of the stored Issues: the PBI label, the state, the close time and the Story Points field. */
function recordsOf(pbis: Array<{ number: number; storyPoints: number | null; closedAt: number }>): StoredRecords {
  const issues = pbis.map((p) => ({
    number: p.number, title: `PBI ${p.number}`, url: "", state: "CLOSED", labels: ["type:pbi"], body: "", subIssues: [],
    createdAt: iso(p.closedAt - DAY), closedAt: iso(p.closedAt), fields: p.storyPoints === null ? {} : { "Story Points": p.storyPoints },
  }));
  return { issues } as unknown as StoredRecords;
}

/** A closed PBI as the flow reads it. `reviews` = the review rounds of each of its PRs (one PR each). */
function pbiOf(number: number, storyPoints: number | null, closedAt: number, p: { taskIssues?: number; reviews?: number[]; launches?: number; waits?: number; process?: FlowPbi["process"] } = {}): FlowPbi {
  const reviews = p.reviews ?? [1];
  return {
    repo: "o/r", number, title: `PBI ${number}`, url: "", workspaceId: "ws", storyPoints, closedAt: iso(closedAt), stages: {}, userWaitMs: 0, userWaits: p.waits ?? 0,
    reviewRounds: reviews, taskIssues: p.taskIssues ?? 2,
    tasks: { count: 1, runMs: 0, costUsd: 1, implementLaunches: p.launches ?? 1, items: [], bundleStartAt: null, bundlePrs: [] },
    process: p.process ?? null, startAt: null, mainAt: null, prs: reviews.map((r, i) => ({ number: number * 10 + i, reviews: r })),
  };
}

test("flowOutliers: the Story Points rows, the judged count, and the outlier with the five count differences from the same Story Points' median", () => {
  // Story Points 3, closed in the window: PBIs 1-5 ran 30-50 minutes; 6 ran 120 (median of 7 = 45, so 120 is 2.67 times it: an outlier)
  // 7 is a bundle Task's PBI (run 500 minutes): in the median, never judged. 12 closed 50 days ago: out of the window, in no number.
  // Story Points 8: four PBIs, under five: no judgement and no outlier even at 1000 minutes.
  const closedAt = NOW - DAY;
  const ran = [30, 35, 40, 45, 50, 120, 500];
  ran.forEach((m, i) => implement(i + 1, m));
  db.sqlite.query("UPDATE tasks SET provenance = ? WHERE id = 'impl-7'").run(JSON.stringify({ process: { id: "p3-bundle" }, issues: [7] }));
  [10, 10, 10, 1000].forEach((m, i) => implement(8 + i, m));
  implement(12, 900);
  const pbis = [
    ...[1, 2, 3, 4, 5].map((n) => pbiOf(n, 3, closedAt, { taskIssues: 2, reviews: [1], launches: 1, waits: 0 })),
    pbiOf(6, 3, closedAt, { taskIssues: 4, reviews: [2, 1], launches: 3, waits: 1 }),
    pbiOf(7, 3, closedAt, { process: "p3-bundle" }),
    ...[8, 9, 10, 11].map((n) => pbiOf(n, 8, closedAt)),
    pbiOf(12, 3, NOW - 50 * DAY),
  ];
  const records = recordsOf([...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ number: n, storyPoints: 3, closedAt })), ...[8, 9, 10, 11].map((n) => ({ number: n, storyPoints: 8, closedAt })), { number: 12, storyPoints: 3, closedAt: NOW - 50 * DAY }]);

  const r = flowOutliers(db.sqlite, ["ws-a"], "ws-a", "o/r", records, pbis, NOW)!;
  expect(r.estimate).toMatchObject({ repo: "o/r", workspaceId: "ws-a", days: 45, within: 5, judged: 6 });
  expect(r.estimate.rows.map((row) => [row.storyPoints, row.count, row.outliers])).toEqual([[3, 7, 1], [8, 4, 0]]);
  expect(r.estimate.rows[0]!.implementMs).toEqual({ p25: 35 * MIN, p50: 45 * MIN, p75: 120 * MIN });
  expect(r.outliers.map((o) => o.number)).toEqual([6]);
  expect(r.outliers[0]).toMatchObject({ repo: "o/r", workspaceId: "ws-a", title: "PBI 6", storyPoints: 3, closedAt: iso(closedAt) });
  expect(r.outliers[0]!.judgement).toMatchObject({ kind: "judged", implementMs: 120 * MIN, p50: 45 * MIN, outlier: true, count: 7, days: 45 });
  expect((r.outliers[0]!.judgement as { ratio: number }).ratio).toBeCloseTo(120 / 45);
  expect(r.outliers[0]!.diffs).toEqual([
    { key: "taskIssues", value: 4, median: 2 },
    { key: "prs", value: 2, median: 1 },
    { key: "reviews", value: 3, median: 1 },
    { key: "implementLaunches", value: 3, median: 1 },
    { key: "userWaits", value: 1, median: 0 },
  ]);
});

test("flowOutliers: with no database there is no estimate and no outlier", () => {
  expect(flowOutliers(null, ["ws-a"], "ws-a", "o/r", recordsOf([]), [], NOW)).toBeNull();
});
