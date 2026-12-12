import type { BacklogIssuePage } from "@switchboard/protocol";
import { childTaskRows } from "../childTasks.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { GithubLink, IssueLink } from "./BacklogOwner.tsx";

/**
 * A PBI's child Tasks, one row each: the number (the app's page of it), the title, the Status and the PRs (GitHub). Shared by
 * the PBI's Issue page and the Backlog's opened row; nothing (not even a heading) when there are no children.
 */
export function ChildTasks(props: { workspaceId: string; pbiUrl: string; children: BacklogIssuePage["children"] }) {
  const rows = childTaskRows(props.children, props.pbiUrl);
  if (rows.length === 0) return null;
  return (
    <div className="child-tasks">
      {rows.map((r) => (
        <div key={r.number} className="issue-row child-task">
          <IssueLink workspaceId={props.workspaceId} number={r.number} url="" className="issue-num-link">#{r.number}</IssueLink>
          <span className="issue-row-title">{r.title}</span>
          <span className="m child-task-state">
            {r.status}
            {r.pulls.map((p) => (
              <span key={p.number}>
                {" · "}
                <GithubLink url={p.href ?? ""}>{t(m.childPull, { n: p.number, state: p.state })}</GithubLink>
              </span>
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}
