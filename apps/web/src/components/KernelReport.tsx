import { useEffect, useState } from "react";
import type { KernelReportView } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { choiceHeaders, choiceRows, strataHeaders, strataRows } from "../kernelReport.ts";
import { t } from "../i18n.ts";
import { insights as m } from "../i18n/insights.ts";

const WINDOWS = [7, 30, 90] as const;
type Window = (typeof WINDOWS)[number];

/**
 * 工程の候補の成績 (Insights' folded foot): the strata and the choice scores of a window, of the header's Workspace scope. Read only
 * once it is open, and again when the window or the scope changes while it is open; closed, it reads nothing.
 */
export function KernelReport(props: { /** The header's Workspace scope: a Workspace id, or null for all. */ workspaceScope: string | null }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<Window>(30);
  const [view, setView] = useState<KernelReportView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setView(null);
    setFailed(false);
    api
      .kernelReport(days, props.workspaceScope ?? undefined)
      .then((v) => live && setView(v))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [open, days, props.workspaceScope]);
  return (
    <details className="card kernel-report" data-kernel-report onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <h5>{t(m.kernelHeading)}</h5>
      </summary>
      {open && (
        <>
          <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <select className="mode" value={days} aria-label={t(m.kernelWindow)} onChange={(e) => setDays(Number(e.target.value) as Window)}>
              {WINDOWS.map((w) => (
                <option key={w} value={w}>
                  {t(m.days, { n: w })}
                </option>
              ))}
            </select>
            {view && <span className="hint">{t(m.kernelTasks, { n: view.tasks })}</span>}
          </div>
          {failed ? (
            <div className="muted">{t(m.loadFailedShort)}</div>
          ) : !view ? (
            <div className="muted">{t(m.loading)}</div>
          ) : (
            <>
              <h5 style={{ marginTop: 14 }}>{t(m.kernelStrataHeading)}</h5>
              <div className="table-scroll">
                <table className="pricing" data-testid="kernel-strata">
                  <thead>
                    <tr>
                      {strataHeaders().map((h) => (
                        <th key={h}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {strataRows(view).map((r, i) => (
                      <tr key={i}>
                        {r.map((c, j) => (
                          <td key={j} className={j === 0 ? undefined : "num"} style={j === 0 ? { overflowWrap: "anywhere" } : undefined}>
                            {c}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="hint">{t(m.kernelStrataNote)}</div>
              <h5 style={{ marginTop: 14 }}>{t(m.kernelChoiceHeading)}</h5>
              <div className="table-scroll">
                <table className="pricing" data-testid="kernel-choices">
                  <thead>
                    <tr>
                      {choiceHeaders().map((h) => (
                        <th key={h}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {choiceRows(view).map((r, i) => (
                      <tr key={i}>
                        {r.map((c, j) => (
                          <td key={j} className={j === 0 ? undefined : "num"} style={j === 0 ? { overflowWrap: "anywhere" } : undefined}>
                            {c}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </details>
  );
}
