import { useEffect, useState } from "react";
import { peersOf, type Ask, type AskBatch, type TaskStopMark, type TaskSummary, type TerminalStatus, type Workspace } from "@switchboard/protocol";
import type { Scope } from "../scope.ts";
import { IssueLink } from "./BacklogOwner.tsx";
import { MachineTag, OriginTag, BackgroundTag, ResumeTag, ShadowTag, WaitTag } from "./ui.tsx";
import { outcomeLabel, runningTasks, terminalMark, waitingRows, waitOwnerLine, waitText } from "../attention.ts";
import { deferredRowLine, waitRowTarget } from "../asks.ts";
import { taskTimes } from "../inProgress.ts";
import { dotClass, filterTasks, PAGE, RAIL_RECENT_SHOWN, railRows, taskDot, waitingAskRowsOf, waitPartLine, waitParts, type WaitPart } from "../taskList.ts";
import { clearRailFilter, loadRailFilter, RAIL_FACETS, railFilterChips, removeRailChip, saveRailFilter, toggleRailValue, type RailFilter } from "../railFilter.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { common } from "../i18n/common.ts";
import { listTitle } from "../taskTitle.ts";

/** The tooltip's line of when a Task started and since when it is in its status, JST; the row itself has no room. */
const timesLine = (t: TaskSummary) => {
  const x = taskTimes(t, Date.now());
  return `${x.started} · ${x.since}`;
};

/** The browser's storage for the rail's condition; none where there is no localStorage (a server render, a test). */
const railStore = (): Storage | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);

/** How many of the 待機中 rows the list draws before 「ほか N 件」. */
export const RAIL_WAITING_SHOWN = 5;

/** Claude Code in the Task's terminal tab: working / waiting for the person. */
function TerminalMark(props: { status: TerminalStatus | undefined }) {
  const mark = terminalMark(props.status);
  return mark && <span className={mark.className}>{mark.text}</span>;
}

export function Rail(props: { workspaces: Workspace[]; tasks: TaskSummary[]; currentTaskId?: string; needs: number; scope: Scope; /** the questions Home reads (`useAsksRead`); the 待機中 filter's question rows are drawn from them */ asks: Ask[] | null; /** the stalled queue's notice and the batches among them: not 待機中 (`countedAsks`) */ stall: Ask | null; batches: AskBatch[]; approvalsOpen: boolean; onApprovals: () => void; listOpen: boolean; onToggleList: () => void; onOpenTask: (id: string) => void; onHome: () => void; onFeedback: () => void; onShowArchived: () => void; terminals: Record<string, TerminalStatus>; stopMarks: Record<string, TaskStopMark> | null; /** moves on each stop record (`App`) */ stopRev?: number }) {
  // the Tasks group: searched and filtered in what the page holds, drawn PAGE rows at a time
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<RailFilter>(() => loadRailFilter(railStore()));
  // 全部: every Task, not only the newest RAIL_RECENT_SHOWN (kept until the search or the condition changes)
  const [all, setAll] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const [waitAll, setWaitAll] = useState(false);
  useEffect(() => {
    setShown(PAGE);
    setAll(false);
  }, [q, filter, props.scope]);
  // a facet that holds the archived Tasks loads them from the daemon on its first pick, and on mount when the kept condition has it
  useEffect(() => {
    if (RAIL_FACETS.some((f) => f.fetchesArchived && (filter[f.key]?.length ?? 0) > 0)) props.onShowArchived();
  }, []);
  const changeFilter = (next: RailFilter) => {
    if (RAIL_FACETS.some((f) => f.fetchesArchived && !filter[f.key]?.length && (next[f.key]?.length ?? 0) > 0)) props.onShowArchived();
    setFilter(next);
    const store = railStore();
    if (store) saveRailFilter(store, next);
  };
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
  const matched = filterTasks(props.tasks, { q, filter, marks: props.stopMarks, now });
  const { rows, paged } = railRows(matched, { q, filter, all });
  const hide = { stall: props.stall, batches: props.batches };
  const askRows = waitingAskRowsOf(props.tasks, props.asks ?? [], { q, filter, marks: props.stopMarks, now, hide });
  const chips = railFilterChips(filter);
  // the groups above and the counts leave the archived ones out
  const live = props.tasks.filter((t) => t.archivedAt === null);
  // 待機中 as Home counts it (`waitingRows`): a Task past its wait's limit is 要対応 and is not one of these
  const waits = waitingRows(live, props.stopMarks, props.asks ?? [], now, hide);
  const waitingTotal = waits.tasks.length + waits.asks.length;
  const active = runningTasks(live, props.terminals);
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
              const target = waitRowTarget(r);
              const body = (
                <>
                  <span className="lines">
                    <span className="t">{listTitle(r.title.text)}</span>
                    <span className="sub">{deferredRowLine(r.asks[0]!)}</span>
                  </span>
                  <span className="dot hold" />
                </>
              );
              return target && "taskId" in target ? (
                <button key={r.key} className={`it ${props.currentTaskId === target.taskId ? "on" : ""}`} onClick={() => props.onOpenTask(target.taskId)} title={r.title.text}>{body}</button>
              ) : target ? (
                <IssueLink key={r.key} className="it" title={r.title.text} {...target.issue}>{body}</IssueLink>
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
      <div className="rail-bar">
        <input className="rail-search" aria-label={t(home.searchLabel)} placeholder={t(home.search)} value={q} onChange={(e) => setQ(e.target.value)} />
        <details className="rail-filter">
          <summary>
            {t(home.railFilter)}
            {chips.length > 0 ? ` ${chips.length}` : ""}
          </summary>
          <div className="rail-filter-body">
            {RAIL_FACETS.map((f) => (
              <div key={f.key} className="rail-facet">
                <span className="rail-facet-label">{f.label}</span>
                <div className="chips">
                  {f.options.map((o) => {
                    const on = (filter[f.key] ?? []).includes(o.value);
                    return (
                      <button key={o.value} className={`chip${on ? " on" : ""}`} aria-pressed={on} onClick={() => changeFilter(toggleRailValue(filter, f.key, o.value))}>
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </details>
      </div>
      {chips.length > 0 && (
        <div className="rail-chips">
          {chips.map((c) => (
            <button key={`${c.facet}:${c.value}`} className="chip on" onClick={() => changeFilter(removeRailChip(filter, c))}>
              {c.label} ×
            </button>
          ))}
          <button className="ghost" onClick={() => changeFilter(clearRailFilter())}>
            {t(home.railFilterClear)}
          </button>
        </div>
      )}
      {props.tasks.length === 0 && <div className="it muted">{t(home.noTasks)}</div>}
      {props.tasks.length > 0 && rows.length === 0 && askRows.length === 0 && <div className="it muted">{t(home.noMatch)}</div>}
      {rows.slice(0, paged ? shown : undefined).map((x) => (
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
      {!paged && matched.length > RAIL_RECENT_SHOWN && (
        <button className="ghost rail-show-all" onClick={() => setAll(true)}>
          {t(home.railShowAll)}
        </button>
      )}
      {/* the question rows of 待機中, as Home's: the Task's row if it has one, else the PBI's link */}
      {askRows.map((r) => {
        const target = waitRowTarget(r);
        const body = (
          <>
            <span className="t">{listTitle(r.title.text)}</span>
            <span className="dot hold" />
          </>
        );
        return target && "taskId" in target ? (
          <button key={r.key} className={`it ${props.currentTaskId === target.taskId ? "on" : ""}`} onClick={() => props.onOpenTask(target.taskId)} title={r.title.text}>{body}</button>
        ) : target ? (
          <IssueLink key={r.key} className="it" title={r.title.text} {...target.issue}>{body}</IssueLink>
        ) : (
          <div key={r.key} className="it" title={r.title.text}>{body}</div>
        );
      })}
      {paged && rows.length > shown && (
        <button className="ghost rail-more" onClick={() => setShown((n) => n + PAGE)}>
          {t(home.more, { count: rows.length - shown })}
        </button>
      )}
      </div>
      <button className="ghost rail-feedback" onClick={props.onFeedback} title={t(home.feedbackTitle)}>{t(home.feedback)}</button>
    </aside>
  );
}
