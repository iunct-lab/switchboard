import type { BacklogAction } from "@switchboard/protocol";
import { type ReactNode } from "react";
import { api } from "../api/index.ts";
import { pullLinks } from "../childTasks.ts";
import { REPORT_LOOK, reportText, type Report, type ReportsRow } from "../conductor.ts";
import { t } from "../i18n.ts";
import { backlog as backlogMsg } from "../i18n/backlog.ts";
import { home } from "../i18n/home.ts";
import { task as taskMsg } from "../i18n/task.ts";
import { jstClock, jstDateTime } from "../time.ts";
import { GithubLink, IssueLink } from "./BacklogOwner.tsx";
import { CopyButton } from "./ui.tsx";

/** A stage by its name in the line 「工程: …」. */
const STAGE: Record<BacklogAction, typeof home.reportStageCheck> = { "to-pbi": taskMsg.toPbi, "to-tasks": taskMsg.toTasks, complete: home.reportStageImplement, check: home.reportStageCheck, close: backlogMsg.close, direct: taskMsg.direct };

/** The PBIs that ended with nothing said between them: one closed line for several, one alone as it is. Every text is drawn as plain text. */
export function ConductorReports(props: { row: ReportsRow; onError: (msg: string) => void; onOpenTask: (id: string) => void }) {
  const { reports, looks } = props.row;
  const all = reports.map((r) => <One key={`${r.workspaceId}#${r.pbi.number} ${r.endedAt}`} report={r} onError={props.onError} onOpenTask={props.onOpenTask} />);
  if (reports.length === 1) return <div className="card conduct-reports">{all}</div>;
  const last = reports.at(-1)!;
  return (
    <details className="card conduct-reports">
      <summary>
        <b>{t(home.reportsCount, { n: reports.length })}</b> {looks ? t(home.reportsLooks, { n: looks }) : t(home.reportsNoLooks)}
        <span className="last">{t(home.reportsLast, { at: jstClock(last.endedAt), title: last.pbi.title })}</span>
      </summary>
      {all}
    </details>
  );
}

function One({ report: r, onError, onOpenTask }: { report: Report; onError: (msg: string) => void; onOpenTask: (id: string) => void }) {
  // the tab is opened at the press: one opened after the answer is a popup the browser holds back
  const openArtifact = (id: string) => {
    const w = window.open("about:blank", "_blank");
    if (w) w.opener = null;
    api.viewArtifact(id).then(
      ({ url }) => void (w && (w.location.href = url)),
      (e) => {
        w?.close();
        onError(String((e as Error).message ?? e));
      },
    );
  };
  return (
    <article className="conduct-report">
      <div className="conduct-report-head">
        <h6>
          {r.workspaceName} #{r.pbi.number}{" "}
          <span title={jstDateTime(r.endedAt)}>{t(r.state === "closed" ? home.reportClosed : home.reportChecking, { at: jstClock(r.endedAt) })}</span>
        </h6>
        <CopyButton text={() => reportText(r)} onError={onError} />
      </div>
      <dl>
        <dt>{t(home.reportChanged)}</dt>
        <dd>
          <b>{r.pbi.title}</b>
          {r.changed.length ? (
            <ul>
              {r.changed.map((c, i) => (
                <li key={i}>
                  {c.title} <span className="refs">{joined(changeLinks(c, r.pbi.url)) ?? t(home.reportNoPull)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div>{t(home.reportNoTasks)}</div>
          )}
        </dd>
        <dt>{t(home.reportChecked)}</dt>
        <dd>
          {r.checked.total ? t(home.reportCriteria, { total: r.checked.total, done: r.checked.done }) : t(home.reportNoRecord)}
          {!r.hasResult && <div>{t(home.reportNoResult)}</div>}
          {r.checked.items.length > 0 && (
            <details>
              <summary>{t(home.reportCriteriaOpen)}</summary>
              {r.checked.items.map((c, i) => (
                <div key={i}>
                  {c.ok ? "✓" : "–"} {c.text}
                </div>
              ))}
            </details>
          )}
        </dd>
        <dt>{t(home.reportLook)}</dt>
        <dd>
          {r.look.length
            ? r.look.map((l, i) => (
                <div key={i}>
                  <span className="look">{t(REPORT_LOOK[l.kind])}</span>: {l.text}
                </div>
              ))
            : t(home.reportNone)}
        </dd>
        <dt>{t(home.reportLinks)}</dt>
        <dd className="needs-foot">
          <IssueLink workspaceId={r.workspaceId} number={r.pbi.number} url={r.pbi.url}>
            PBI #{r.pbi.number}
          </IssueLink>
          {r.artifacts.map((a) =>
            a.url !== null ? (
              <a key={a.id} href={a.url} target="_blank" rel="noreferrer">
                {t(home.reportArtifact, { title: a.title })}
              </a>
            ) : (
              <button key={a.id} className="ghost link" onClick={() => openArtifact(a.id)}>
                {t(home.reportArtifact, { title: a.title })}
              </button>
            ),
          )}
        </dd>
        <dt>{t(home.reportTasks)}</dt>
        {r.workedBy.length ? (
          <dd className="needs-foot report-tasks">
            {r.workedBy.map((w) => (
              <button key={w.taskId} className="ghost link" onClick={() => onOpenTask(w.taskId)}>
                {w.pull !== null ? t(home.reportTaskPull, { n: w.pull }) : t(home.reportTaskStage, { stage: t(STAGE[w.action!]) })}
              </button>
            ))}
          </dd>
        ) : (
          <dd>{t(home.reportNoRecord)}</dd>
        )}
      </dl>
    </article>
  );
}

/** The merged pull requests of a Task as links, and its merged local changes by number. */
const changeLinks = (c: Report["changed"][number], url: string): ReactNode[] => [
  ...pullLinks(c.pulls.map((number) => ({ number, state: "MERGED" as const })), url).map((p) => (p.href ? <GithubLink url={p.href}>PR #{p.number}</GithubLink> : `PR #${p.number}`)),
  ...c.changes.map((n) => t(home.reportChange, { n })),
];

const joined = (parts: ReactNode[]): ReactNode | null => (parts.length ? parts.map((p, i) => <span key={i}>{i > 0 && " · "}{p}</span>) : null);
