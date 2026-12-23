import { Fragment, useEffect, useState } from "react";
import type { LedgerSessionCompare, LedgerSessionRow } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { diffDirections, picked, readSessions, sessionDiff, short, signed, TOKEN_KEYS } from "../ledgerSessions.ts";
import { RunnerPill } from "./ui.tsx";
import { t } from "../i18n.ts";
import { insights as m } from "../i18n/insights.ts";

/** Ledger's folded section: the app's own rows beside the runner's records, per session. Read only while it is open, and again when the period changes. */
export function LedgerSessions(props: { days: number; onOpenTask: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<LedgerSessionCompare | "failed" | null>(null);
  useEffect(() => readSessions(open, props.days, api.ledgerSessions, setRead), [open, props.days]);
  return (
    <details className="card ledger-sessions" data-ledger-sessions onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <h5>{t(m.sessionsHeading)}</h5>
      </summary>
      {open && <LedgerSessionsBody read={read} onOpenTask={props.onOpenTask} />}
    </details>
  );
}

/** What the open section shows; null = still reading. */
export function LedgerSessionsBody(props: { read: LedgerSessionCompare | "failed" | null; onOpenTask: (id: string) => void }) {
  const { read } = props;
  if (read === "failed") return <div className="muted">{t(m.loadFailedShort)}</div>;
  if (!read) return <div className="muted">{t(m.loading)}</div>;
  const directions = diffDirections(read.rows);
  const none = read.compared === 0 && Object.values(read.skipped).every((n) => n === 0);
  return (
    <>
      {none ? <div className="muted">{t(m.noRecords)}</div> : <div>{t(m.sessionsCompared, { compared: read.compared, differing: read.differing })}</div>}
      {directions.live && <div className="hint">{t(m.sessionsMoreLive)}</div>}
      {directions.log && <div className="hint">{t(m.sessionsMoreLog)}</div>}
      {read.rows.length > 0 && (
        <>
          <table>
            <thead>
              <tr>
                <th>{t(m.input)}</th>
                <th>{t(m.output)}</th>
                <th>{t(m.sessionsCacheRead)}</th>
                <th>{t(m.sessionsCacheWrite)}</th>
              </tr>
            </thead>
            <tbody>
              {read.rows.map((row) => (
                <SessionLines key={`${row.runner} ${row.session}`} row={row} onOpenTask={props.onOpenTask} />
              ))}
            </tbody>
          </table>
          <div className="hint">{t(m.sessionsNote)}</div>
        </>
      )}
      <div className="hint">{t(m.sessionsSkipped, read.skipped)}</div>
    </>
  );
}

/** One session: who it is, then the four differences with the two totals under each. */
function SessionLines(props: { row: LedgerSessionRow; onOpenTask: (id: string) => void }) {
  const { row } = props;
  const diff = sessionDiff(row);
  const { taskId, title } = row;
  return (
    <Fragment>
      <tr className="name">
        <td colSpan={4}>
          {taskId && title ? (
            <button className="ghost" onClick={() => props.onOpenTask(taskId)}>
              {title}
            </button>
          ) : (
            <span>{title ?? t(m.sessionsUnnamed)}</span>
          )}
          <RunnerPill runner={row.runner} />
          {row.job && <span className="tag">{t(m.sessionsJob)}</span>}
          {picked(row) && <span className="tag">{t(m.sessionsPicked)}</span>}
          <span className="hint mono">{row.session.slice(0, 8)}</span>
        </td>
      </tr>
      <tr className="num">
        {TOKEN_KEYS.map((k) => (
          <td key={k}>
            <span className={diff[k] === 0 ? "d" : "d warn"}>{signed(diff[k])}</span>
            <span className="sides">
              {short(row.live[k])} / {short(row.log[k])}
            </span>
          </td>
        ))}
      </tr>
    </Fragment>
  );
}
