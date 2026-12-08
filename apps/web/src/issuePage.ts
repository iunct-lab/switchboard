import type { BacklogIssueDetail, BacklogItem } from "@switchboard/protocol";
import { decisionQuestion } from "./backlogSync.ts";
import { STAGES } from "./backlogView.ts";
import { t } from "./i18n.ts";
import { backlog as m } from "./i18n/backlog.ts";
import { TASK_STATUS, inProgressState, waitRef, waitText } from "./inProgress.ts";

export type IssueSections = {
  state: string[];
  stageTasks: Array<{ id: string; label: string; status: string }>;
  children: Array<{ number: number; title: string; status: string }>;
};

/**
 * What the PBI page's three tables say. `row` is the PBI's row of the backlog list as the Backlog screen reads it: undefined =
 * not read yet, null = the list has no such row (closed, or not listed), "failed" = the list could not be read. The state's words are the row's own (`inProgressState`,
 * `waitText`, `waitRef`, `decision`); the stage Tasks and children come from the page read.
 */
export type IssueRow = BacklogItem | null | undefined | "failed";

export function issuePageSections(detail: BacklogIssueDetail, row: IssueRow): IssueSections {
  const page = detail.page;
  const stageTasks = (page?.stageTasks ?? []).map((x) => ({ id: x.id, label: x.title, status: TASK_STATUS[x.status] }));
  const children = (page?.children ?? []).map((c) => ({ number: c.number, title: c.title, status: c.status ?? c.state }));
  return { state: stateLines(detail, row), stageTasks, children };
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
  return lines;
}
