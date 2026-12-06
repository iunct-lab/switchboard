import { useEffect, useState } from "react";
import { peersOf, taskLane, type Ask, type TaskStopMark, type TaskSummary, type TerminalStatus, type Workspace } from "@switchboard/protocol";
import { MachineTag, OriginTag, BackgroundTag, ResumeTag, ShadowTag, WaitTag } from "./ui.tsx";
import { outcomeLabel, terminalMark, waitingRows, waitOwnerLine, waitText } from "../attention.ts";
import { deferredRowLine } from "../asks.ts";
import { taskTimes } from "../inProgress.ts";
import { shownWorkspaces } from "../workspaceList.ts";
import { dotClass, filterTasks, PAGE, STATUS_FILTERS, taskDot, waitingAskRowsOf, waitPartLine, waitParts, type StatusFilter, type WaitPart } from "../taskList.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { common } from "../i18n/common.ts";
import { listTitle } from "../taskTitle.ts";

/** The tooltip's line of when a Task started and since when it is in its status, JST; the row itself has no room. */
const timesLine = (t: TaskSummary) => {
  const x = taskTimes(t, Date.now());
  return `${x.started} · ${x.since}`;
};

/** How many of the 待機中 rows the list draws before 「ほか N 件」. */
export const RAIL_WAITING_SHOWN = 5;

/** Claude Code in the Task's terminal tab: working / waiting for the person. */
function TerminalMark(props: { status: TerminalStatus | undefined }) {
  const mark = terminalMark(props.status);
  return mark && <span className={mark.className}>{mark.text}</span>;
}

export function Rail(props: { workspaces: Workspace[]; releaseOnly?: boolean; tasks: TaskSummary[]; currentTaskId?: string; needs: number; /** the questions Home reads (`useAsksRead`); the 待機中 filter's question rows are drawn from them */ asks: Ask[] | null; approvalsOpen: boolean; onApprovals: () => void; listOpen: boolean; onToggleList: () => void; onOpenTask: (id: string) => void; onHome: () => void; onFeedback: () => void; onShowArchived: () => void; /** opens that Workspace's shell with no Task; absent = this daemon cannot open a shell */ onOpenTerminal?: (workspaceId: string) => void; terminalWorkspaceId?: string; terminals: Record<string, TerminalStatus>; stopMarks: Record<string, TaskStopMark> | null; /** moves on each stop record (`App`) */ stopRev?: number }) {
  // the Tasks group: searched and filtered in what the page holds, drawn PAGE rows at a time
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [archived, setArchived] = useState(false);
  const [wsFilter, setWsFilter] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [waitAll, setWaitAll] = useState(false);
  useEffect(() => setShown(PAGE), [q, status, archived, wsFilter]);
  // a wait past its limit moves its Task from 待機中 to 要対応 as time passes, so the lanes are read at each draw
  const now = Date.now();
  const peers = peersOf(props.tasks);
  const wsName = new Map(props.workspaces.map((w) => [w.id, w.name]));
  const rowTitle = (x: TaskSummary) => {
    // each part with its owner and what such a wait usually takes, as Home's 待機中 row (the rail holds no questions: the owner's is Home's link)
    const partLine = (p: WaitPart) => waitPartLine(p, now, p.condition ? waitOwnerLine(p.condition, props.tasks, [], x.workspaceId)?.text ?? null : null);
    const wait = taskDot(x, props.stopMarks?.[x.id], now, peers) === "hold" ? (waitParts(x, props.stopMarks?.[x.id], now).map(partLine).join("\n") || outcomeLabel(x.outcome)) : null;
    return [x.title, wsName.get(x.workspaceId ?? ""), wait, timesLine(x), x.cwd, x.origin === "terminal" ? t(home.terminalImported) : null].filter(Boolean).join("\n");
  };
  // a filter on a Workspace that was removed since shows everything again
  const wsId = props.workspaces.some((w) => w.id === wsFilter) ? wsFilter : null;
  const rows = filterTasks(props.tasks, { q, status, archived, workspaceId: wsId, marks: props.stopMarks, now });
  const askRows = waitingAskRowsOf(props.tasks, props.asks ?? [], { q, status, archived, workspaceId: wsId, marks: props.stopMarks, now });
  // the groups above and the counts leave the archived ones out
  const live = props.tasks.filter((t) => t.archivedAt === null);
  const byWs = new Map<string | null, TaskSummary[]>();
  for (const t of live) {
    const k = t.workspaceId;
    byWs.set(k, [...(byWs.get(k) ?? []), t]);
  }
  // 待機中 as Home counts it (`waitingRows`): a Task past its wait's limit is 要対応 and is not one of these
  const waits = waitingRows(live, props.stopMarks, props.asks ?? [], now);
  const waitingTotal = waits.tasks.length + waits.asks.length;
  const active = live.filter((t) => taskLane(t) === "active" || props.terminals[t.id] === "waiting");
  return (
    <aside className={`rail ${props.listOpen ? "open" : ""}`}>
      <button className={`it rail-approvals ${props.approvalsOpen ? "on" : ""}`} onClick={props.onApprovals} title={t(home.approvalsTitle)}>
        <span className="t">{t(common.laneNeeds)}</span>
        {props.needs > 0 && <span className="badge">{props.needs}</span>}
      </button>
      {/* Phones only: the list below is hidden there until this opens it. */}
      <button className={`it rail-tasks ${props.listOpen ? "on" : ""}`} onClick={props.onToggleList}>
        <span className="t">{t(home.list)}</span>
      </button>
      <div className="rail-list">
      {active.length > 0 && (
        <>
          <div className="grp">Running</div>
          {active.map((t) => (
            <button key={t.id} className={`it ${props.currentTaskId === t.id ? "on" : ""}`} onClick={() => props.onOpenTask(t.id)} title={`${t.title}\n${timesLine(t)}`}>
              <span className="t">{listTitle(t.title)}</span>
              <ShadowTag task={t} />
              <TerminalMark status={props.terminals[t.id]} />
              <span className={`dot ${dotClass(t.status)}`} />
            </button>
          ))}
        </>
      )}
      {waitingTotal > 0 && (
        <>
          <div className="grp">{t(common.laneWaits)} · {waitingTotal}</div>
          {[
            ...waits.tasks.map((w) => (
              <button key={w.task.id} className={`it ${props.currentTaskId === w.task.id ? "on" : ""}`} onClick={() => props.onOpenTask(w.task.id)} title={`${w.task.title}\n${timesLine(w.task)}`}>
                <span className="lines">
                  <span className="t">{listTitle(w.task.title)}</span>
                  <span className="sub">{waitText(w.task, props.stopMarks?.[w.task.id], now)}</span>
                </span>
                <span className="dot hold" />
              </button>
            )),
            ...waits.asks.map((r) => {
              const taskId = r.asks[0]!.source.taskId ?? r.asks[0]!.task?.id ?? null;
              const body = (
                <>
                  <span className="lines">
                    <span className="t">{listTitle(r.title.text)}</span>
                    <span className="sub">{deferredRowLine(r.asks[0]!)}</span>
                  </span>
                  <span className="dot hold" />
                </>
              );
              return taskId ? (
                <button key={r.key} className={`it ${props.currentTaskId === taskId ? "on" : ""}`} onClick={() => props.onOpenTask(taskId)} title={r.title.text}>{body}</button>
              ) : r.title.href ? (
                <a key={r.key} className="it" href={r.title.href} target="_blank" rel="noreferrer" title={r.title.text}>{body}</a>
              ) : (
                <div key={r.key} className="it" title={r.title.text}>{body}</div>
              );
            }),
          ].slice(0, waitAll ? undefined : RAIL_WAITING_SHOWN)}
          {!waitAll && waitingTotal > RAIL_WAITING_SHOWN && (
            <button className="ghost rail-more" onClick={() => setWaitAll(true)}>
              {t(home.railWaitingMore, { n: waitingTotal - RAIL_WAITING_SHOWN })}
            </button>
          )}
        </>
      )}
      <div className="grp">Tasks</div>
      <input className="rail-search" aria-label={t(home.searchLabel)} placeholder={t(home.search)} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="rail-filters">
        <select aria-label={t(home.status)} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
          {STATUS_FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <label>
          <input
            type="checkbox"
            aria-label={t(home.showArchived)}
            checked={archived}
            onChange={(e) => {
              setArchived(e.target.checked);
              if (e.target.checked) props.onShowArchived();
            }}
          />{" "}
          {t(home.archived)}
        </label>
      </div>
      {props.tasks.length === 0 && <div className="it muted">{t(home.noTasks)}</div>}
      {props.tasks.length > 0 && rows.length === 0 && askRows.length === 0 && <div className="it muted">{t(home.noMatch)}</div>}
      {rows.slice(0, shown).map((x) => (
        <button key={x.id} className={`it ${props.currentTaskId === x.id ? "on" : ""}`} onClick={() => props.onOpenTask(x.id)} title={rowTitle(x)}>
          <span className="t">{listTitle(x.title)}</span>
          {/* Two tags leave the title no room in this width; while a resume is planned that tag matters more (the tooltip still says Terminal). */}
          {x.resumeAt === null && <OriginTag origin={x.origin} />}
          <MachineTag machine={x.machine} />
          <ResumeTag resumeAt={x.resumeAt} reason={x.resumeReason} plannedAt={x.resumePlannedAt} compact />
          <BackgroundTag background={x.background} compact />
          <WaitTag task={x} compact />
          {x.resumeAt === null && <ShadowTag task={x} />}
          <TerminalMark status={props.terminals[x.id]} />
          <span className={`dot ${taskDot(x, props.stopMarks?.[x.id], now, peers)}`} />
        </button>
      ))}
      {/* the question rows of 待機中, as Home's: the Task's row if it has one, else the PBI's link */}
      {askRows.map((r) => {
        const taskId = r.asks[0]!.source.taskId ?? r.asks[0]!.task?.id ?? null;
        const body = (
          <>
            <span className="t">{listTitle(r.title.text)}</span>
            <span className="dot hold" />
          </>
        );
        return taskId ? (
          <button key={r.key} className={`it ${props.currentTaskId === taskId ? "on" : ""}`} onClick={() => props.onOpenTask(taskId)} title={r.title.text}>{body}</button>
        ) : r.title.href ? (
          <a key={r.key} className="it" href={r.title.href} target="_blank" rel="noreferrer" title={r.title.text}>{body}</a>
        ) : (
          <div key={r.key} className="it" title={r.title.text}>{body}</div>
        );
      })}
      {rows.length > shown && (
        <button className="ghost rail-more" onClick={() => setShown((n) => n + PAGE)}>
          {t(home.more, { count: rows.length - shown })}
        </button>
      )}
      <div className="grp">Workspace</div>
      {shownWorkspaces(props.workspaces, props.releaseOnly ?? false).map((w) => (
        <div key={w.id} role="button" tabIndex={0} aria-pressed={wsFilter === w.id} className={`it ${props.terminalWorkspaceId === w.id || wsFilter === w.id ? "on" : ""}`} title={w.path} onClick={() => setWsFilter(wsFilter === w.id ? null : w.id)} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); setWsFilter(wsFilter === w.id ? null : w.id); } }}>
          <span className="t">
            {w.name}
            {w.kind === "meta" && <span className="tag">{t(home.selfTag)}</span>}
          </span>
          {props.onOpenTerminal && (
            <button className="ghost rail-term" title={t(home.wsTerminalTitle, { path: w.path })} onClick={(e) => { e.stopPropagation(); props.onOpenTerminal!(w.id); }}>
              {t(home.wsTerminal)}
            </button>
          )}
          <span className="m">{byWs.get(w.id)?.length ?? 0}</span>
        </div>
      ))}
      </div>
      <button className="ghost rail-feedback" onClick={props.onFeedback} title={t(home.feedbackTitle)}>{t(home.feedback)}</button>
    </aside>
  );
}
