import type { BacklogIssuePage } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { backlog as m } from "./i18n/backlog.ts";
import { changeLinkState } from "./issuePage.ts";

/** One child Task as a row: its number, title and Status, and its PRs (a PR's link stays on GitHub; `href` is null without the PBI's URL). */
export type ChildTaskRow = {
  number: number;
  title: string;
  status: string;
  pulls: Array<{ number: number; state: string; href: string | null }>;
  /** The child's local changes: the number and the state's words. */
  changes: Array<{ number: number; state: string }>;
};

const PULL_STATE: Record<"OPEN" | "CLOSED" | "MERGED", typeof m.childPullOpen> = { OPEN: m.childPullOpen, MERGED: m.childPullMerged, CLOSED: m.childPullClosed };

/**
 * The rows of a PBI's children (`GET /api/backlog/:n?page=1`). A PR's URL is the PBI's `/issues/<n>` with `/pull/<PR>`;
 * a PBI with no URL gives no link, only the number and the state's word.
 */
/** PRs as links: a PR's URL is the Issue's `/issues/<n>` with `/pull/<PR>`; an Issue with no URL gives no link (null). */
export function pullLinks(pulls: BacklogIssuePage["pulls"], issueUrl: string): ChildTaskRow["pulls"] {
  const repo = /^(.*)\/issues\/\d+$/.exec(issueUrl)?.[1] ?? null;
  return pulls.map((p) => ({ number: p.number, state: t(PULL_STATE[p.state]), href: repo === null ? null : `${repo}/pull/${p.number}` }));
}

export function childTaskRows(children: BacklogIssuePage["children"], pbiUrl: string): ChildTaskRow[] {
  return children.map((c) => ({ number: c.number, title: c.title, status: c.status ?? c.state, pulls: pullLinks(c.pulls, pbiUrl), changes: c.changes.map((x) => ({ number: x.number, state: changeLinkState(x) })) }));
}
