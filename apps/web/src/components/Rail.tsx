import { useEffect, useState } from "react";
import { taskLane, type TaskStopMark, type TaskSummary, type TerminalStatus, type Workspace } from "@switchboard/protocol";
import { MachineTag, OriginTag, BackgroundTag, ResumeTag, ShadowTag, WaitTag } from "./ui.tsx";
import { attentionGroups, needsLabel, outcomeDotClass, outcomeLabel, terminalMark } from "../attention.ts";
import { taskTimes } from "../inProgress.ts";
import { shownWorkspaces } from "../workspaceList.ts";
import { dotClass, filterTasks, PAGE, STATUS_FILTERS, taskDot, waitTitle, type StatusFilter } from "../taskList.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { common } from "../i18n/common.ts";
import { listTitle } from "../taskTitle.ts";

/** The tooltip's line of when a Task started and since when it is in its status, JST; the row itself has no room. */
const timesLine = (t: TaskSummary) => {
  const x = taskTimes(t, Date.now());
  return `${x.started} · ${x.since}`;
};

/** Claude Code in the Task's terminal tab: working / waiting for the person. */
function TerminalMark(props: { status: TerminalStatus | undefined }) {
  const mark = terminalMark(props.status);
  return mark && <span className={mark.className}>{mark.text}</span>;
}

export function Rail(props: { workspaces: Workspace[]; releaseOnly?: boolean; tasks: TaskSummary[]; currentTaskId?: string; approvals: number; approvalsOpen: boolean; onApprovals: () => void; listOpen: boolean; onToggleList: () => void; onOpenTask: (id: string) => void; onHome: () => void; onFeedback: () => void; onShowArchived: () => void; /** opens that Workspace's shell with no Task; absent = this daemon cannot open a shell */ onOpenTerminal?: (workspaceId: string) => void; terminalWorkspaceId?: string; terminals: Record<string, TerminalStatus>; stopMarks: Record<string, TaskStopMark> | null }) {
  // the Tasks group: searched and filtered in what the page holds, drawn PAGE rows at a time
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [archived, setArchived] = useState(false);
  const [wsFilter, setWsFilter] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [q, status, archived, wsFilter]);
  const wsName = new Map(props.workspaces.map((w) => [w.id, w.name]));
  const rowTitle = (x: TaskSummary) => {
    const wait = taskDot(x) === "hold" ? (waitTitle(props.stopMarks?.[x.id]) ?? outcomeLabel(x.outcome)) : null;
    return [x.title, wsName.get(x.workspaceId ?? ""), wait, timesLine(x), x.cwd, x.origin === "terminal" ? t(home.terminalImported) : null].filter(Boolean).join("\n");
  };
  // a filter on a Workspace that was removed since shows everything again
  const wsId = props.workspaces.some((w) => w.id === wsFilter) ? wsFilter : null;
  const rows = filterTasks(props.tasks, { q, status, archived, workspaceId: wsId });
  // the groups above and the counts leave the archived ones out
  const live = props.tasks.filter((t) => t.archivedAt === null);
  const byWs = new Map<string | null, TaskSummary[]>();
  for (const t of live) {
    const k = t.workspaceId;
    byWs.set(k, [...(byWs.get(k) ?? []), t]);
  }
  const active = live.filter((t) => taskLane(t) === "active" || props.terminals[t.id] === "waiting");
  const attention = attentionGroups(live, props.stopMarks).needs;
  return (
    <aside className={`rail ${props.listOpen ? "open" : ""}`}>
      <button className={`it rail-approvals ${props.approvalsOpen ? "on" : ""}`} onClick={props.onApprovals} title={t(home.approvalsTitle)}>
        <span className="t">{t(home.approvals)}</span>
        {props.approvals > 0 && <span className="badge">{props.approvals}</span>}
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
      {attention.length > 0 && (
        <>
          <div className="grp">{t(home.railAttention, { lane: t(common.laneNeeds), count: attention.length })}</div>
          {attention.map((g) => {
            const t = g.tasks[0]!;
            return (
              <button key={g.key} className={`it ${g.tasks.some((x) => x.id === props.currentTaskId) ? "on" : ""}`} onClick={() => props.onOpenTask(t.id)} title={`${t.title}\n${needsLabel(t)}\n${timesLine(t)}`}>
                <span className="t">{listTitle(t.title)}</span>
                <span className="m">{g.count > 1 ? `${needsLabel(t)} ×${g.count}` : needsLabel(t)}</span>
                <span className={`dot ${outcomeDotClass(t.outcome)}`} />
              </button>
            );
          })}
        </>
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
      {props.tasks.length > 0 && rows.length === 0 && <div className="it muted">{t(home.noMatch)}</div>}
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
          <span className={`dot ${taskDot(x)}`} />
        </button>
      ))}
      {rows.length > shown && (
        <button className="ghost rail-more" onClick={() => setShown((n) => n + PAGE)}>
          {t(home.more, { count: rows.length - shown })}
        </button>
      )}
      </div>
      <button className="ghost rail-feedback" onClick={props.onFeedback} title={t(home.feedbackTitle)}>{t(home.feedback)}</button>
    </aside>
  );
}
