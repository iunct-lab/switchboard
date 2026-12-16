import type { BacklogIssueDetail, BacklogIssuePage, BacklogItem, FlowJudgement, FlowOutlier } from "@switchboard/protocol";
import { decisionQuestion } from "./backlogSync.ts";
import { STAGES } from "./backlogView.ts";
import type { ChangeLink } from "@switchboard/protocol";
import { changeStateLabel } from "./changes.ts";
import { t } from "./i18n.ts";
import { backlog as m } from "./i18n/backlog.ts";
import { estimateBasis, factEstimate, fmtRunTime, runSoFar } from "./estimate.ts";
import { TASK_STATUS, inProgressState, waitRef, waitText } from "./inProgress.ts";

export type IssueSections = {
  /** The fact line's estimate (`見込み 約 85 分`); null when the row has no range. */
  estimate: string | null;
  state: string[];
  /** `time`: the Task's run time so far (empty when no turn has run). */
  stageTasks: Array<{ id: string; label: string; status: string; time: string }>;
  /** The page's children as they are (`ChildTasks` shows them; a child with no Status shows its state). */
  children: BacklogIssuePage["children"];
  /** The local changes that close this Issue, as rows: the number and the state's words (none for a PBI, or an Issue no change closes). */
  changes: Array<{ number: number; state: string }>;
  /** The closed PBI's judgement under the state; null when the page has none (a PBI that is not closed). */
  judgement: IssueJudgement | null;
};

/** A closed PBI's implementation time against its Story Points' closed PBIs. */
export type IssueJudgement = {
  /** More than twice the median: the page marks it. */
  outlier: boolean;
  /** The time, the range it is judged against and the ratio; or, when there is no judgement, why not. */
  line: string;
  /** The counts against the same SP's median; null unless it is an outlier and the flow holds it. */
  diffs: string | null;
};

/**
 * What the PBI page's three tables say. `row` is the PBI's row of the backlog list as the Backlog screen reads it: undefined =
 * not read yet, null = the list has no such row (closed, or not listed), "failed" = the list could not be read. The state's words are the row's own (`inProgressState`,
 * `waitText`, `waitRef`, `decision`); the stage Tasks and children come from the page read.
 */
export type IssueRow = BacklogItem | null | undefined | "failed";

/**
 * `outlier` is the flow's record of this PBI when it is an outlier (`GET /api/flow`'s `outliers`); the page reads it only then,
 * so it is null for every other PBI and for an outlier the flow does not hold (the difference line is then left out).
 */
export function issuePageSections(detail: BacklogIssueDetail, row: IssueRow, now: number = Date.now(), outlier: FlowOutlier | null = null): IssueSections {
  const page = detail.page;
  const stageTasks = (page?.stageTasks ?? []).map((x) => {
    const ran = runSoFar({ runMs: x.runMs, openSince: x.openSince }, now);
    return { id: x.id, label: x.title, status: TASK_STATUS[x.status], time: x.runMs > 0 || x.openSince !== null ? fmtRunTime(ran) : "" };
  });
  const children = page?.children ?? [];
  const estimate = typeof row === "object" && row !== null ? factEstimate(row.estimate) : null;
  return { estimate, state: stateLines(detail, row), stageTasks, children, changes: (page?.changes ?? []).map(changeRow), judgement: judgementLine(page?.judgement ?? null, detail.fields?.["Story Points"] ?? null, outlier) };
}

/** A local change's state in the Backlog's words. `changeStateLabel` reads a change's merge only as merged or not, so a `merged` link stands for one. */
export function changeLinkState(c: ChangeLink): string {
  return changeStateLabel({ state: c.state, mergeCommit: c.merged ? "merged" : null });
}

const changeRow = (c: ChangeLink) => ({ number: c.number, state: changeLinkState(c) });

/** The judgement under the state: the time against the SP's median range and the ratio; a reason line when not judged. */
function judgementLine(j: FlowJudgement | null, storyPoints: string | number | null, outlier: FlowOutlier | null): IssueJudgement | null {
  if (!j) return null;
  if (j.kind === "none") {
    const reason =
      j.reason === "bundle" ? t(m.pageJudgeBundle) : j.reason === "no-points" ? t(m.pageJudgeNoPoints) : j.reason === "no-actual" ? t(m.pageJudgeNoActual) : t(m.pageJudgeFew, { sp: String(storyPoints ?? "—"), count: j.count });
    return { outlier: false, line: t(m.pageNotJudged, { reason }), diffs: null };
  }
  const line = t(m.pageJudged, { implement: fmtRunTime(j.implementMs), p50: fmtRunTime(j.p50), p25: fmtRunTime(j.p25), p75: fmtRunTime(j.p75), ratio: j.ratio.toFixed(1) });
  return { outlier: j.outlier, line, diffs: j.outlier && outlier ? diffsLine(outlier) : null };
}

/**
 * The flow's record of the outlier a page shows. The flow names one workspace per repository (its first), so a page opened
 * through another workspace of the same repository is found by the repository in the Issue's URL.
 */
export function outlierOf(view: { outliers: FlowOutlier[] }, workspaceId: string, number: number, url: string): FlowOutlier | null {
  const at = url.toLowerCase();
  return view.outliers.find((o) => o.number === number && (o.workspaceId === workspaceId || at.includes(`/${o.repo.toLowerCase()}/`))) ?? null;
}

const DIFF_LABEL = { taskIssues: m.diffTaskIssues, prs: m.diffPrs, reviews: m.diffReviews, implementLaunches: m.diffImplementLaunches, userWaits: m.diffUserWaits } as const;

function diffsLine(o: FlowOutlier): string {
  const parts = o.diffs.map((d) => t(m.pageDiffCount, { label: t(DIFF_LABEL[d.key]), value: d.value, median: d.median ?? "—" }));
  return t(m.pageDiffs, { list: parts.join(" · ") });
}

function stateLines(detail: BacklogIssueDetail, row: IssueRow): string[] {
  if (row === undefined) return [t(m.pageStateLoading)];
  if (row === "failed") return [t(m.pageStateFailed)];
  if (row === null) return [detail.issue.state === "CLOSED" ? t(m.pageStateClosed) : t(m.pageStateNotListed)];
  const lines = [STAGES.find(([k]) => k === row.stage)?.[1] ?? row.stage];
  if (row.decision) lines.push(decisionQuestion(row.decision.body));
  else if (row.stage === "in-progress") lines.push(inProgressState(row).label);
  // `next` depends on whether backlog-next is on, which the page does not read: the row's button says it
  const wait = row.stage === "ready" || row.stage === "in-progress" ? waitText(row, false) : null;
  if (wait) lines.push([wait.label, ...(row.waits.length ? [": ", row.waits.map((w) => { const r = waitRef(w); return `${r.ref}（${r.state}）`; }).join("、")] : []), wait.cond ? ` · ${wait.cond}` : ""].join(""));
  if (row.estimate) lines.push(estimateBasis(row.estimate, row.storyPoints));
  return lines;
}
