import { useEffect, useMemo, useState } from "react";
import { taskLane, type Ask, type StopSummary, type Task, type TaskOverview, type TaskStopMark } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { nowAsks } from "../asks.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { task as m } from "../i18n/task.ts";
import { OverviewReader, refreshOutcome, unchangedMessage } from "../taskOverview.ts";
import { askJobRows, chainRows, holdingRows, nowRows, oddWaits, pbiHoldRows, type ChainBlock, type ChainRow } from "../taskNow.ts";
import { TaskAsks } from "./TaskAsks.tsx";
import type { useSaidLines } from "./GrantHeads.tsx";
import { IssueLink } from "./BacklogOwner.tsx";

/** One step's open button: a Task of the app opens on its own screen, a page outside in a new tab; none when the step opens nowhere. */
function OpenLink(props: { row: ChainRow; onOpenTask?: (id: string) => void }) {
  const { link, linkLabel } = props.row;
  if (!link || !linkLabel) return null;
  if ("issue" in link) return <IssueLink {...link.issue} className="link">{linkLabel}</IssueLink>;
  return <button className="ghost link" onClick={() => props.onOpenTask?.(link.taskId)}>{linkLabel}</button>;
}

/** One way as the lines with the source on top, and the line of the Task itself under them. */
function ChainList(props: { c: ChainBlock; onOpenTask?: (id: string) => void }) {
  return (
    <ol className="chain-list">
      {props.c.rows.map((r) => (
        <li key={r.key} className="chain-row">
          <span className="chain-text">{r.text}</span>
          <OpenLink row={r} onOpenTask={props.onOpenTask} />
        </li>
      ))}
      {props.c.self && <li className="chain-row chain-self"><span className="chain-text">{props.c.self}</span></li>}
    </ol>
  );
}

/**
 * The 「いま」 tab of a Task that waits on the person or is on hold: the questions it can be answered with (the 判断待ち
 * screen's own cards), the state, and the summary's conclusion, what is done and what comes next with who wrote it and
 * how far the record has gone since. Only the questions and the state are the app's; the sentences are the summary's.
 */
export function TaskNow(props: { task: Task; saidState: ReturnType<typeof useSaidLines>; stops: StopSummary[]; stopMark?: TaskStopMark | null; hidden: boolean; onError: (msg: string) => void; onChoices?: (has: boolean | null) => void; onOpenTask?: (id: string) => void }) {
  const [o, setO] = useState<TaskOverview | null>(null);
  const [tick, setTick] = useState(0);
  const [asks, setAsks] = useState<Ask[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
  const { id, status, statusAt } = props.task;
  const reader = useMemo(() => new OverviewReader(() => api.taskOverview(id)), [id]);

  // a new Task starts empty: the sentences of the one before are not shown under this one's name
  useEffect(() => {
    setO(null);
    setRefreshing(false);
    setRefreshMsg(null);
  }, [id]);
  const summaryAt = o?.summary?.at;
  useEffect(() => setRefreshMsg(null), [summaryAt]);

  // read while the tab is shown (at once, and again when the Task's state changes); a hidden tab reads nothing. A read that fails leaves the state and the questions, which do not come from it
  useEffect(() => {
    if (props.hidden) return;
    const read = () => reader.read({ status, statusAt }, Date.now(), setO, () => {});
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

  const refresh = () => {
    setRefreshing(true);
    setRefreshMsg(null);
    api.refreshTaskSummary(id).then(
      (next) => (setO(next), setRefreshMsg(unchangedMessage(next)), setRefreshing(false)),
      (e) => {
        const out = refreshOutcome(e);
        if (out.overview) setO(out.overview);
        setRefreshMsg(out.message);
        setRefreshing(false);
      },
    );
  };

  void tick;
  const now = Date.now();
  const rows = nowRows(props.task, o, now, props.stopMark);
  const holding = holdingRows(o?.holding, now);
  const odds = oddWaits(asks, props.task, now, props.stopMark, o?.chains);
  // the way to what holds it: for a Task on hold, and for one the person is asked about for a wait that did not go as it should
  const own = (o?.chains ?? []).filter((c) => c.from === "task");
  const chains = taskLane(props.task, props.stopMark ?? undefined, now) === "waits" || odds.length > 0 ? chainRows(own, now, props.task.workspaceId) : [];
  // the way from the wait of the PBI the Task ran (the app's records, never the summary's sentences)
  const pbiHold = pbiHoldRows(o?.chains ?? [], now, props.task.workspaceId);
  return (
    <div className="task-now" hidden={props.hidden}>
      {/* the shown one of the two tells the screen whether its one-press replies stand beside a question's choices */}
      <TaskAsks task={props.task} saidState={props.saidState} stops={props.stops} pick={nowAsks} always hidden={props.hidden} onError={props.onError} onChoices={props.onChoices} onRead={setAsks} />
      {nowAsks(asks, props.task.id).map((a) => {
        const rows = askJobRows(a, o?.jobs ?? [], now);
        return rows.length > 0 && (
          <ul key={a.id} className="now-ask-jobs" data-ask-jobs={a.id}>
            {rows.map((r) => <li key={r.key}>{r.text}</li>)}
          </ul>
        );
      })}
      {holding && (
        <section className="ov-card now-holding">
          <h4>{holding.title}</h4>
          <p className="now-holding-pbis">
            {holding.pbis.map((n) => <IssueLink key={n} workspaceId={props.task.workspaceId} number={n} url="" className="link">#{n}</IssueLink>)}
          </p>
          <p className="muted">{holding.refs}</p>
          <p className="muted">{holding.counted}</p>
        </section>
      )}
      {odds.map((odd) => (
        <div key={odd.askId} className="now-odd">
          {odd.what && <span>{odd.what}</span>}
          {odd.cause && <span>{odd.cause}</span>}
          {odd.source && <span className="m">{t(home.waitSource, { word: odd.source })}</span>}
          {odd.time && <span className="m">{odd.time}</span>}
          {odd.origin && <OpenLink row={{ ...odd.origin, linkLabel: t(m.oddGoSource) }} onOpenTask={props.onOpenTask} />}
        </div>
      ))}
      {rows.stopUnread && <div className="hint warn now-stop-unread">{rows.stopUnread}</div>}
      <section className="ov-card now-card">
        <div className="ov-head">
          <span className="now-state">{rows.state}</span>
          {[...new Set(odds.map((x) => x.mark))].map((w) => <span key={w} className="tag unexpected">{w}</span>)}
          {rows.headline && <span className="ov-from summary">{t(m.ovFromSummary)}</span>}
        </div>
        {rows.headline ? <p className="now-headline">{rows.headline}</p> : <p className="muted">{o ? t(m.nowNoSummary) : t(m.nowLoading)}</p>}
        {(refreshMsg ?? rows.failure) && <p className="warn">{refreshMsg ?? rows.failure}</p>}
        {chains.length > 0 && (
          <div className="ov-block now-chain" aria-label={t(m.chainLabel)}>
            <h4>{t(m.chainHeading)}</h4>
            {chains.map((c) => <ChainList key={c.key} c={c} onOpenTask={props.onOpenTask} />)}
          </div>
        )}
        {pbiHold.length > 0 && (
          <div className="ov-block now-chain now-pbi-hold" aria-label={t(m.chainPbiHoldLabel)}>
            <h4>{t(m.chainPbiHoldHeading)}</h4>
            {pbiHold.map((c) => <ChainList key={c.key} c={{ ...c, self: "" }} onOpenTask={props.onOpenTask} />)}
          </div>
        )}
        {rows.done.length > 0 && (
          <div className="ov-block">
            <h4>{t(m.nowDone)}</h4>
            <ul className="ov-list">
              {rows.done.map((d, i) => (
                <li key={i}><span className="ov-mark">・</span><span className="ov-text">{d}</span></li>
              ))}
            </ul>
          </div>
        )}
        {rows.next && (
          <div className="ov-block">
            <h4>{t(m.nowNext)}</h4>
            <p>{rows.next}</p>
          </div>
        )}
        <div className="ov-stamp muted">
          {rows.stamp && <span>{rows.stamp.by}</span>}
          {rows.stamp?.since && <span>{rows.stamp.since}</span>}
          <button className="link" disabled={refreshing} onClick={refresh}>{refreshing ? t(m.nowRemaking) : t(m.nowRemake)}</button>
        </div>
      </section>
    </div>
  );
}
