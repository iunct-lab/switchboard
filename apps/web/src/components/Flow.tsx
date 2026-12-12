import { useContext, useEffect, useState } from "react";
import type { BacklogItem, FlowView } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { waitSummary } from "../backlogView.ts";
import { bottleneckLine, flowRows, outlierRows, slowRow, spRows, withinLine } from "../flow.ts";
import { t } from "../i18n.ts";
import { panels as m } from "../i18n/panels.ts";
import { OpenIssue } from "../issueLink.ts";
import { IssueLink } from "./BacklogOwner.tsx";
import { jstStamp, jstTime } from "../time.ts";

/**
 * 流れ（直近 30 日）: how long the PBIs closed in the last 30 days took, stage by stage, against the 30 days
 * before. Read apart from the list, so that GitHub being unreadable leaves the list as it is — only this section says why.
 */
export function Flow(props: { items: BacklogItem[]; now: number }) {
  const wait = waitSummary(props.items, props.now);
  const [view, setView] = useState<FlowView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (refresh: boolean) => {
    setBusy(true);
    api
      .flow(refresh)
      .then((v) => {
        setView(v);
        setFailure(null);
      })
      .catch((e) => setFailure(String(e.message ?? e)))
      .finally(() => setBusy(false));
  };
  useEffect(() => load(false), []);

  const bottleneck = view ? bottleneckLine(view) : null;
  const openIssue = useContext(OpenIssue);
  const outliers = view ? outlierRows(view) : [];
  const estimates = view?.estimates ?? [];
  return (
    <section className="card flow" data-flow>
      <div className="row head">
        <h5>{t(m.flowHeading)}</h5>
        <span className="hint">{view ? `${t(m.tallied, { time: jstTime(view.fetchedAt) })}${busy ? t(m.loadingSuffix) : ""}` : busy ? t(m.loading) : ""}</span>
        <button className="ghost" disabled={busy} onClick={() => load(true)}>
          {t(m.reread)}
        </button>
      </div>
      {(wait.until.count > 0 || wait.confirm.count > 0) && (
        <div className="hint" data-flow-wait>
          {t(m.waitNow)}
          {wait.until.count > 0 && wait.until.next !== null && <span data-flow-wait-until>{t(m.waitUntil, { n: wait.until.count, at: jstStamp(wait.until.next) })}</span>}
          {wait.until.count > 0 && wait.confirm.count > 0 && t(m.waitSep)}
          {wait.confirm.count > 0 && (
            <span data-flow-wait-confirm>
              {t(m.waitConfirm, { n: wait.confirm.count })}
              {wait.confirm.longest && (
                <>
                  {t(m.waitLongestPre)}
                  <IssueLink workspaceId={wait.confirm.longest.workspaceId} number={wait.confirm.longest.number} url={wait.confirm.longest.url}>
                    #{wait.confirm.longest.number}
                  </IssueLink>
                  {t(m.waitLongestPost, { days: wait.confirm.longest.days })}
                </>
              )}
            </span>
          )}
        </div>
      )}
      {failure && <div className="muted">{t(m.flowFailed, { error: failure })}</div>}
      {view?.errors.map((e) => (
        <div key={e.workspace} className="muted" data-flow-error>
          {e.workspace}: {e.message}
        </div>
      ))}
      {view && view.unread.length > 0 && (
        <div className="muted" data-flow-unread>
          {t(m.unread, { list: view.unread.join(t(m.listSep)) })}
        </div>
      )}
      {view && view.current.closed + view.previous.closed > 0 && (
        <>
          <div className="hint">
            {t(m.closedLine, { now: view.current.closed, before: view.previous.closed, points: view.current.storyPoints })}
            {bottleneck && <>{t(m.bottleneck)}<b data-flow-bottleneck>{bottleneck}</b></>}
          </div>
          <div className="table-scroll">
          <table className="pricing flow-table">
            <thead>
              <tr>
                <th>{t(m.stage)}</th>
                <th>{t(m.median)}</th>
                <th>p90</th>
                <th>{t(m.previous30)}</th>
                <th>{t(m.change)}</th>
              </tr>
            </thead>
            <tbody>
              {flowRows(view).map((r) => (
                <tr key={r.stage} data-stage={r.stage} data-tone={r.tone}>
                  <td>{r.label}</td>
                  <td>{r.now}</td>
                  <td>{r.p90}</td>
                  <td>{r.before}</td>
                  <td>{r.change}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <div className="hint">{t(m.slowest)}</div>
          {view.slowest.map((p) => {
            const r = slowRow(p);
            return (
              <div key={`${p.repo}#${p.number}`} className="row" data-flow-pbi>
                <span className="t">
                  <IssueLink workspaceId={r.workspaceId} number={r.number} url={r.url}>
                    #{r.number}
                  </IssueLink>{" "}
                  {r.title}
                </span>
                <span className="m num">{r.total}</span>
                <span className="m">{r.longest}</span>
              </div>
            );
          })}
          {estimates.length > 0 && (
            <details data-flow-outliers>
              <summary>{t(m.spHeading, { days: estimates[0]!.days })}</summary>
              {estimates.map((e) => (
                <div key={e.repo} data-flow-estimate={e.repo}>
                  {estimates.length > 1 && <div className="hint">{e.repo}</div>}
                  <div className="table-scroll">
                    <table className="pricing flow-table">
                      <thead>
                        <tr>
                          <th>{t(m.spCol)}</th>
                          <th>{t(m.spCount)}</th>
                          <th>{t(m.spImplement)}</th>
                          <th>{t(m.spPerTask)}</th>
                          <th>{t(m.spSplit)}</th>
                          <th>{t(m.spCost)}</th>
                          <th>{t(m.spOutliers)}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {spRows(e).map((r) => (
                          <tr key={r.storyPoints}>
                            <td>{r.storyPoints}</td>
                            <td>{r.count}</td>
                            <td>{r.implement}</td>
                            <td>{r.perTask}</td>
                            <td>{r.split}</td>
                            <td>{r.cost}</td>
                            <td>{r.outliers}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {withinLine(e) && <div className="hint">{withinLine(e)}</div>}
                </div>
              ))}
              <div className="hint">{t(m.outliersHeading)}</div>
              {outliers.length === 0 && <div className="muted">{t(m.noOutliers)}</div>}
              {outliers.map((r) => (
                <div key={r.key} className="row" data-flow-outlier>
                  <button className="ghost link" onClick={() => openIssue(r.workspaceId, r.number)}>
                    #{r.number}
                  </button>{" "}
                  <span className="t">{r.title}</span>
                  {estimates.length > 1 && <span className="m">{r.repo}</span>}
                  <span className="m">{r.sp}</span>
                  <span className="m num">{r.implement}</span>
                  <span className="m">{r.ratio}</span>
                </div>
              ))}
            </details>
          )}
        </>
      )}
      {view && view.current.closed + view.previous.closed === 0 && !view.errors.length && <div className="muted">{t(m.noClosed)}</div>}
    </section>
  );
}
