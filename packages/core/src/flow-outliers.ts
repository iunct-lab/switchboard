/**
 * The judgement of closed PBIs' implementation time against the closed PBIs of their Story Points: the outliers of the flow
 * (`flowOutliers`, one repository's table and list) and a PBI's own judgement on its page (`closedJudgement`). Both read the same
 * window (`ESTIMATE_DAYS`) and the same workspaces of the repository, so one PBI gets one answer. docs/design/flow-metrics.md.
 */
import type { Database } from "bun:sqlite";
import type { FlowEstimate, FlowOutlier, FlowPbi, FlowSpRow } from "@switchboard/protocol";
import { closedActuals, ESTIMATE_DAYS, judgeOf, profileDiffs, spBaselines, withinShare, type ClosedPbi, type Judgement, type PbiProfile } from "./backlog-estimate.ts";
import { actualsByStoryPoints, closedPbis, spread } from "./flow.ts";
import { readStoredRecords } from "./backlog-stored.ts";
import { bundledIssues } from "./db/issue-work.ts";
import type { Db } from "./db.ts";
import type { StoredRecords } from "../../../ops-kit/src/backlog-client.ts";

type StoredIssue = StoredRecords["issues"][number];
const pointsOf = (i: StoredIssue): number | null => {
  const v = i.fields?.["Story Points"];
  return typeof v === "number" ? v : null;
};

/** The closed PBIs of the judgement window, as the actuals read them: their Story Points and how many Task Issues they have. */
export function closedOf(records: StoredRecords, now: number): ClosedPbi[] {
  return closedPbis(records, ESTIMATE_DAYS, now).map((i) => ({ number: i.number, storyPoints: pointsOf(i), taskIssues: i.subIssues.length }));
}

/** The counts of a PBI's work that the outliers' differences are read from (`profileDiffs`). */
const profileOf = (p: FlowPbi): PbiProfile => ({
  taskIssues: p.taskIssues,
  prs: p.prs.length,
  reviews: p.reviewRounds.reduce((s, r) => s + r, 0),
  implementLaunches: p.tasks?.implementLaunches ?? 0,
  userWaits: p.userWaits,
});

/**
 * One repository's Story Points table and outliers over the judgement window, for `/api/flow`. `pbis` are the repository's flow
 * PBIs (`flowView` reads them over a longer period); only those closed in the window are judged. A PBI worked in a bundle Task
 * (`process` p3-bundle) is not judged. Null with no database (the implementation run times are read from it). Reads only.
 */
export function flowOutliers(sqlite: Database | null, ids: string[], workspaceId: string, repo: string, records: StoredRecords, pbis: FlowPbi[], now: number): { estimate: FlowEstimate; outliers: FlowOutlier[] } | null {
  if (!sqlite) return null;
  const closed = closedOf(records, now);
  const { actuals, times } = closedActuals(sqlite, ids, closed);
  const baselines = spBaselines(actuals);
  const inWindow = new Set(closed.map((c) => c.number));
  const own = pbis.filter((p) => inWindow.has(p.number));
  const judgements = own.map((p) => ({ p, j: judgeOf(baselines, p.storyPoints, times.get(p.number)?.implementMs ?? 0, p.process === "p3-bundle") }));
  const judged = judgements.flatMap(({ p, j }) => (j.kind === "judged" ? [{ p, j }] : []));
  const outliers: FlowOutlier[] = judged.filter((x) => x.j.outlier).map(({ p, j }) => ({
    repo,
    workspaceId,
    number: p.number,
    title: p.title,
    storyPoints: p.storyPoints!,
    closedAt: p.closedAt,
    judgement: j,
    diffs: profileDiffs(profileOf(p), judged.filter((x) => x.p.storyPoints === p.storyPoints).map((x) => profileOf(x.p))),
  }));
  outliers.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt) || b.number - a.number);
  const none = spread([]);
  const rows: FlowSpRow[] = actualsByStoryPoints(own).map((a) => {
    const b = baselines.find((x) => x.storyPoints === a.storyPoints);
    return {
      storyPoints: a.storyPoints,
      count: a.count,
      implementMs: b?.implementMs ?? none,
      perTaskMs: b?.perTaskMs ?? none,
      splitMs: b?.splitMs ?? none,
      costUsd: a.costUsd,
      outliers: outliers.filter((o) => o.storyPoints === a.storyPoints).length,
    };
  });
  return { estimate: { repo, workspaceId, days: ESTIMATE_DAYS, rows, ...withinShare(judgements.map((x) => x.j)) }, outliers };
}

/**
 * A closed PBI's own judgement, for its page: the same window and the same workspaces as its repository's flow (the workspaces with a
 * backlog of that repository and the development flow on). A PBI closed before the window is judged against the window's PBIs, its own
 * run time read as well. Null when the workspace has no stored backlog, or the Issue is not a closed PBI. Reads only.
 */
export function closedJudgement(db: Db, ws: { id: string; path: string }, number: number, now: number): Judgement | null {
  const records = readStoredRecords(db, ws);
  if (!records) return null;
  const issue = records.issues.find((i) => i.number === number);
  if (!issue || issue.state !== "CLOSED" || !issue.labels.includes("type:pbi")) return null;
  const repo = records.repository.toLowerCase();
  const ids = db.listWorkspaces().filter((w) => w.devFlow !== false && db.getWorkspaceBacklogSource(w.id)?.repository.toLowerCase() === repo).map((w) => w.id);
  const { actuals, times } = closedActuals(db.sqlite, ids, closedOf(records, now), [number]);
  return judgeOf(spBaselines(actuals), pointsOf(issue), times.get(number)?.implementMs ?? 0, bundledIssues(db.sqlite, ids).has(number));
}
