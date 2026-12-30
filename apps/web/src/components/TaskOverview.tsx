import { useEffect, useMemo, useState } from "react";
import type { Task, TaskOverview as Overview } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { t } from "../i18n.ts";
import { task as m } from "../i18n/task.ts";
import { IssueLink } from "./BacklogOwner.tsx";
import { OverviewReader, overviewRows, refreshOutcome, unchangedMessage } from "../taskOverview.ts";

/** The 状況 tab of a Task: what it is (the Backlog's own words), what it is doing, what broke the course, the numbers, the turns. */
export function TaskOverview(props: { task: Task; hidden: boolean }) {
  const [data, setData] = useState<{ o: Overview; at: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
  const { id, status, statusAt } = props.task;
  // one reader per Task: a new Task is read afresh
  const reader = useMemo(() => new OverviewReader(() => api.taskOverview(id)), [id]);

  // A new Task starts empty: the numbers of the one before are not shown under this one's name.
  useEffect(() => {
    setData(null);
    setErr(null);
    setMore(false);
    setRefreshing(false);
    setRefreshMsg(null);
  }, [id]);

  // A summary made since (by an entrance of the daemon) replaces what the last press said
  const summaryAt = data?.o.summary?.at;
  useEffect(() => setRefreshMsg(null), [summaryAt]);

  // Make the summary now (only when the person presses): the answer is the situation, kept as it is.
  const refresh = () => {
    setRefreshing(true);
    setRefreshMsg(null);
    api.refreshTaskSummary(id).then(
      (o) => (setData({ o, at: Date.now() }), setRefreshMsg(unchangedMessage(o)), setRefreshing(false)),
      (e) => {
        const out = refreshOutcome(e);
        if (out.overview) setData({ o: out.overview, at: Date.now() });
        setRefreshMsg(out.message);
        setRefreshing(false);
      },
    );
  };

  // While the tab is shown, read when `shouldReload` says so: at once on opening and on a change of state, every
  // minute while the Task works. A hidden tab reads nothing.
  useEffect(() => {
    if (props.hidden) return;
    const read = () =>
      reader.read(
        { status, statusAt },
        Date.now(),
        (o) => (setData({ o, at: Date.now() }), setErr(null)),
        (e) => setErr(String((e as Error).message ?? e)),
      );
    read();
    const timer = setInterval(() => {
      read();
      setTick((n) => n + 1);
    }, 10_000);
    return () => {
      reader.drop();
      clearInterval(timer);
    };
  }, [reader, status, statusAt, props.hidden]);

  const rows = data ? overviewRows(data.o, Date.now()) : null;
  void tick;
  return (
    <div className="overview" hidden={props.hidden}>
      {err && <div className="warn">{t(m.ovFailed, { reason: err })}</div>}
      {!rows && !err && <div className="muted">{t(m.ovLoading)}</div>}
      {rows && (
        <>
          <section className="ov-card">
            <div className="ov-head"><h3>{t(m.ovWhat)}</h3><span className="ov-from record">{t(m.ovFromRecord)}</span></div>
            {rows.what.kind && (
              <p>
                <span className="ov-kind">
                  {rows.what.kind.before}
                  {rows.what.kind.number !== null && <IssueLink workspaceId={props.task.workspaceId} number={rows.what.kind.number} url="" className="num">#{rows.what.kind.number}</IssueLink>}
                  {rows.what.kind.after}
                </span>
              </p>
            )}
            <p className="ov-aim">{rows.what.aim}</p>
            {rows.what.note && <p className="muted">{rows.what.note}</p>}
            {rows.what.storedAt && <p className="muted ov-stored">{rows.what.storedAt}</p>}
            {rows.what.children.length > 0 && (
              <div className="ov-block">
                <h4>{t(m.ovChildren)}</h4>
                <ul className="ov-list">
                  {rows.what.children.map((c) => (
                    <li key={c.number} className={`ov-child ${c.mark}`}>
                      <span className="ov-mark">{c.markWord}</span>
                      <span className="ov-text">
                        <IssueLink workspaceId={props.task.workspaceId} number={c.number} url="" className="num">#{c.number}</IssueLink> {c.title}
                        <span className="muted ov-sub">{[...c.pulls, c.touched].join(" · ")}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {rows.what.criteria && (
              <div className="ov-block">
                <h4>{rows.what.criteria.label}</h4>
                <ul className="ov-list">
                  {(more ? rows.what.criteria.all : rows.what.criteria.shown).map((c) => (
                    <li key={c.n} className={c.checked ? "ov-crit checked" : "ov-crit"}>
                      <span className="ov-mark">{c.checked ? "☑" : "☐"}</span>
                      <span className="ov-text">{c.text}</span>
                    </li>
                  ))}
                </ul>
                {rows.what.criteria.rest.length > 0 && (
                  <button className="link ov-more" onClick={() => setMore(!more)}>
                    {more ? t(m.ovLessCriteria) : t(m.ovMoreCriteria, { n: rows.what.criteria.rest.length })}
                  </button>
                )}
              </div>
            )}
          </section>

          <section className="ov-card ov-summary">
            <div className="ov-head">
              <h3>{t(m.ovDoing)}</h3>
              <span className="ov-from summary">{t(m.ovFromSummary)}</span>
            </div>
            {rows.summary.body ? (
              <>
                <p>{rows.summary.body.now}</p>
                {rows.summary.body.next && <p className="ov-line"><span className="muted">{t(m.ovNext)}</span> {rows.summary.body.next}</p>}
              </>
            ) : (
              <p className="muted">{t(m.ovSummaryNone)}</p>
            )}
            {(rows.summary.failure || refreshMsg) && <p className="warn">{refreshMsg ?? rows.summary.failure}</p>}
            <div className="ov-stamp muted">
              {rows.summary.stamp && <span>{rows.summary.stamp.by}</span>}
              {rows.summary.stamp?.since && <span>{rows.summary.stamp.since}</span>}
              <button className="link" disabled={refreshing} onClick={refresh}>{refreshing ? t(m.ovSummaryRefreshing) : t(m.ovSummaryRefresh)}</button>
            </div>
          </section>

          {rows.summary.body && rows.summary.body.done.length > 0 && (
            <section className="ov-card">
              <div className="ov-head">
                <h3>{t(m.ovDoneSoFar)}</h3>
                <span className="ov-from summary">{t(m.ovFromSummary)}</span>
              </div>
              <ul className="ov-list">
                {rows.summary.body.done.map((d, i) => (
                  <li key={i}><span className="ov-mark">・</span><span className="ov-text">{d}</span></li>
                ))}
              </ul>
            </section>
          )}

          {rows.now && (
            <section className="ov-card">
              <div className="ov-head"><h3>{t(m.ovNow)}</h3><span className="ov-from record">{t(m.ovFromRecord)}</span></div>
              <p>{rows.now.turn}</p>
              {rows.now.tool && <p className="ov-line"><span className="muted">{t(m.ovLastTool)}</span> <span className="mono">{rows.now.tool}</span></p>}
              {rows.now.said && <p className="ov-line"><span className="muted">{t(m.ovLastSaid)}</span> {rows.now.said}</p>}
            </section>
          )}

          <section className="ov-card">
            <h3>{t(m.ovNotable)}</h3>
            {rows.notable.length === 0 ? (
              <p className="muted">{t(m.ovNoNotable)}</p>
            ) : (
              <ul className="ov-list">
                {rows.notable.map((n) => (
                  <li key={n.key} className={`ov-notable ${n.kind}`}>
                    <span className="num muted">{n.time}</span>
                    <span className="tag">{n.kindWord}</span>
                    <span className={`ov-from ${n.from}`}>{n.fromWord}</span>
                    <span className="ov-text">{n.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ov-card">
            <div className="ov-head"><h3>{t(m.ovCounts)}</h3><span className="ov-from record">{t(m.ovFromRecord)}</span></div>
            <dl className="ov-counts">
              {rows.counts.map(([k, v]) => (
                <div key={k}>
                  <dt className="muted">{k}</dt>
                  <dd className="num">{v}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="ov-card">
            <div className="ov-head"><h3>{t(m.ovTurns)}</h3><span className="ov-from record">{t(m.ovFromRecord)}</span></div>
            <ul className="ov-list">
              {rows.turns.map((x) => (
                <li key={x.n} className="ov-turn">
                  <div className="ov-turn-head">
                    <span className="num">{x.n}</span>
                    <span className={x.running ? "num ov-running" : "num muted"}>{x.span}</span>
                    <span className="muted">{x.tools}</span>
                  </div>
                  {x.request && <div className="ov-line"><span className="muted">{t(m.ovRequest)}</span> {x.request}</div>}
                  {x.result && <div className="ov-line"><span className="muted">{t(m.ovResult)}</span> {x.result}</div>}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
