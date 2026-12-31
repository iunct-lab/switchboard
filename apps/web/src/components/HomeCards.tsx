import { useEffect, useMemo, useState } from "react";
import { type Ask, type AskBatch, type AskAnswer, type AskAnswerResult, type GrantHead, type LedgerSummary, type PendingApproval, type ReportRow, taskLane, type TaskStopMark, type TaskSummary, type TerminalStatus, type Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { fmtUsd, OriginTag, pct, ResumeTag, RunnerPill, ShadowTag, WorkspaceTag } from "./ui.tsx";
import { dotClass, waitParts, workspaceTag } from "../taskList.ts";
import { activeLabel, attentionGroups, listedTaskIds, countedAsks, runningTasks, waitingCount, endedLabel, outcomeLabel, needsLabel, queuePosition, type AttentionGroup, outcomeDotClass } from "../attention.ts";
import { reportMeta } from "../reports.ts";
import { accountMark, quotaAsOf, quotaStale, resetLabel, windowLabel } from "../quota.ts";
import { PresetReplies } from "./PresetReplies.tsx";
import { repliesFor } from "../presetReplies.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { common } from "../i18n/common.ts";
import { backlog } from "../i18n/backlog.ts";
import { ago } from "../inProgress.ts";
import { stuckLine, type StuckSchedule } from "../stuck.ts";
import { STALL_ROWS_SHOWN } from "../queueStall.ts";
import { StallRows } from "./Approvals.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";
import { ATTENTION_SHOWN, DeferredList, FixWaitList, NeedsList, type SameCause } from "./NeedsList.tsx";
import { WaitInfo } from "./WaitInfo.tsx";
import { fixWaitRows, hasChoices, needsTotal as needsTotalOf } from "../asks.ts";
import type { FeedbackTarget } from "../feedbackTarget.ts";

/** The cards behind Home's band: the stuck schedules, 要対応 and the lanes, the cost, usage and reports. */
export function HomeCards(props: {
  workspaces: Workspace[];
  initialWorkspace?: FeedbackTarget;
  tasks: TaskSummary[];
  queue: TaskSummary[];
  ledger: LedgerSummary | null;
  onOpenTask: (id: string) => void;
  onOpenAsks: () => void;
  onError: (msg: string) => void;
  asks: Ask[] | null;
  stall: Ask | null;
  batches: AskBatch[];
  terminals: Record<string, TerminalStatus>;
  onAsksChanged: () => void;
  approvals: PendingApproval[];
  onApprovalAnswered: (a: PendingApproval) => void;
  stopMarks: Record<string, TaskStopMark> | null;
  onOpenReport: (id: string) => void;
  onOpenArtifacts: () => void;
  /** The schedules stuck on a stop: Home reads them for the band. */
  stuck: StuckSchedule[];
  onAnswer: (ask: Ask, answer: AskAnswer, seen?: GrantHead[]) => Promise<AskAnswerResult | void>;
}) {
  // The newest report across Tasks, read each time the cards are opened, and whether any artifact exists: the
  // レポート heading and its link to every artifact show when either does; nothing at all when neither does. Both are read
  // in the header's Workspace, as Insights' lists are: the report this row names is one the list it opens holds.
  const [latestReport, setLatestReport] = useState<ReportRow | null>(null);
  const [anyArtifact, setAnyArtifact] = useState(false);
  const reportScope = props.initialWorkspace?.id;
  useEffect(() => {
    let alive = true;
    api.reports({ limit: 1, workspaceId: reportScope }).then((r) => alive && setLatestReport(r[0] ?? null), () => undefined);
    api.allArtifacts({ limit: 1, workspaceId: reportScope }).then((r) => alive && setAnyArtifact(r.length > 0), () => undefined);
    return () => {
      alive = false;
    };
  }, [reportScope]);
  const active = useMemo(() => runningTasks(props.tasks, props.terminals), [props.tasks, props.terminals]);
  const sendReply = (id: string) => async (text: string, seenHeads: GrantHead[]) => { await api.send(id, text, undefined, seenHeads); };
  // a wait past its limit moves to 要対応 as time passes: the lanes are read again each minute a draw happens in
  const minute = Math.floor(Date.now() / 60_000);
  const { needs, waiting } = useMemo(() => attentionGroups(props.tasks, props.stopMarks, minute * 60_000), [props.tasks, props.stopMarks, minute]);
  // 確認済み of a group: the existing setOutcome for each Task, not a new API; the rows leave with the tasks' events
  const reviewGroup = async (g: AttentionGroup) => {
    try {
      await Promise.all(g.tasks.map((x) => api.setOutcome(x.id, { reviewed: true })));
    } catch (e) {
      props.onError(String((e as Error).message ?? e));
    }
    props.onAsksChanged();
  };
  const { asks: asksList, stall, batches, stuck, onAnswer: answerAsk } = props;
  // 要対応's rows: the notice has its card above them
  const rowAsks = useMemo(() => countedAsks(asksList ?? [], { stall, batches: [] }), [asksList, stall]);
  const fixWaits = useMemo(() => fixWaitRows(rowAsks).reduce((n, r) => n + r.asks.length, 0), [rowAsks]);
  const needsTotal = needsTotalOf(asksList, props.approvals, needs.length);
  const waitingTotal = useMemo(() => waitingCount(props.tasks, props.stopMarks, asksList ?? [], minute * 60_000, { stall, batches }), [props.tasks, props.stopMarks, asksList, stall, batches, minute]);
  // the last answer of 待機中 takes its fold away: why the work waits is said after it, outside of it
  const { said, read } = useSaidLines({ waits: true });
  const answerDeferred = async (ask: Ask, answer: AskAnswer) => {
    const done = await answerAsk(ask, answer);
    if (done) read(ask, answer, done);
  };
  const sameCause = useMemo(() => {
    const out: Record<string, SameCause> = {};
    for (const g of needs) if (g.count > 1) for (const x of g.tasks) out[x.id] = { n: g.count, onReview: () => void reviewGroup(g) };
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needs]);
  // the first ones: 60 rows pushed the cost and the reports five screens down on a phone
  const [allAttention, setAllAttention] = useState(false);
  const recent = useMemo(() => {
    return props.tasks.filter((x) => taskLane(x) === "ended").slice(0, 6);
  }, [props.tasks]);

  return (
    <>
      {stuck.length > 0 && (
        <section className="card stuck-schedules">
          <h5>{t(home.stuckHeading, { count: stuck.length })}</h5>
          {stuck.map((s) => (
            <button key={s.id} className="row link stuck" onClick={() => props.onOpenTask(s.stuck.taskId)}>
              <span className="dot err" />
              <span className="t">
                {s.title}
                <br />
                <span className="why">{stuckLine(s, Date.now())}</span>
              </span>
              <span className="m">{t(home.stuckOpen)}</span>
            </button>
          ))}
        </section>
      )}

      <div className="grid2">
        <section className="card">
          <h5>{t(home.attentionHeading, { lane: t(common.laneNeeds), count: needsTotal })}</h5>
          {stall && (
            <div className="stall-card" data-ask={stall.id}>
              <div className="stall-q">⚠ {stall.question}</div>
              {stall.reason && <div className="stall-sub">{stall.reason}</div>}
              <StallRows ask={stall} onOpenTask={props.onOpenTask} shown={STALL_ROWS_SHOWN} onOpenAsks={props.onOpenAsks} />
            </div>
          )}
          {asksList ? (
            <>
              {needsTotal === 0 && !stall && <div className="muted">{t(home.none)}</div>}
              <NeedsList asks={rowAsks} approvals={props.approvals} tasks={props.tasks} workspaces={props.workspaces} stopMarks={props.stopMarks} onAnswer={answerAsk} onOpenTask={props.onOpenTask} onOpenAsks={props.onOpenAsks} onError={props.onError} onApprovalAnswered={props.onApprovalAnswered} sameCause={sameCause} />
              {fixWaits > 0 && (
                <details className="fixwait-folded">
                  <summary>{t(home.fixWaitTitle, { n: fixWaits })}</summary>
                  <FixWaitList asks={rowAsks} workspaces={props.workspaces} onOpenTask={props.onOpenTask} />
                </details>
              )}
            </>
          ) : (
            // the questions are not read yet or cannot be: the Tasks' own rows, so 要対応 is never shown empty
            <>
              {needs.length === 0 && <div className="muted">{t(home.none)}</div>}
              {(allAttention ? needs : needs.slice(0, ATTENTION_SHOWN)).map((g) => {
                const x = g.tasks[0]!;
                return (
                  <div key={g.key} className="attn-group">
                    <button className="row link" onClick={() => props.onOpenTask(x.id)}>
                      <span className={`dot ${outcomeDotClass(x.outcome)}`} />
                      <span className="t">{x.title}</span>
                      <WorkspaceTag ws={workspaceTag(props.workspaces, x.workspaceId)} />
                      <RunnerPill runner={x.runner} />
                      <OriginTag origin={x.origin} />
                      <ShadowTag task={x} />
                      {/* when it last moved: two Tasks of the same stage of one PBI have the same title */}
                      <span className="m">
                        {needsLabel(x)} · {ago(x.updatedAt, Date.now())}
                      </span>
                    </button>
                    <PresetReplies taskId={x.id} replies={repliesFor(x.status, props.stopMarks?.[x.id], hasChoices(asksList ?? [], x.id))} onSend={sendReply(x.id)} onError={props.onError} />
                    {g.count > 1 && (
                      <div className="row sub same-cause">
                        <span className="m">{t(home.sameCause, { n: g.count })}</span>
                        <button onClick={() => void reviewGroup(g)}>{t(home.reviewGroup, { n: g.count })}</button>
                      </div>
                    )}
                  </div>
                );
              })}
              {needs.length > ATTENTION_SHOWN && (
                <button className="ghost link" onClick={() => setAllAttention(!allAttention)}>
                  {allAttention ? t(home.attentionFewer) : t(home.attentionAll, { n: needs.length })}
                </button>
              )}
            </>
          )}
          <h5 style={{ marginTop: 14 }}>{t(home.activeHeading, { lane: t(common.laneActive), count: active.length })}</h5>
          {active.length === 0 && <div className="muted">{t(home.none)}</div>}
          {active.map((x) => {
            const place = queuePosition(x, props.queue);
            return (
              <button key={x.id} className="row link" onClick={() => props.onOpenTask(x.id)}>
                <span className={`dot ${dotClass(x.status)}`} />
                <span className="t">{x.title}</span>
                <WorkspaceTag ws={workspaceTag(props.workspaces, x.workspaceId)} />
                <RunnerPill runner={x.runner} />
                <ResumeTag resumeAt={x.resumeAt} reason={x.resumeReason} plannedAt={x.resumePlannedAt} />
                <ShadowTag task={x} />
                <span className="m">{place !== null ? t(backlog.queuedPosition, { n: place }) : (activeLabel(x) ?? endedLabel(x))}</span>
              </button>
            );
          })}
          {waitingTotal > 0 && (
            <details className="waiting-folded">
              <summary>{t(home.waitingFolded, { lane: t(common.laneWaits), n: waitingTotal })}</summary>
              {waiting.map((w) => (
                <div key={w.task.id} className="waiting-group">
                  <button className="row link" onClick={() => props.onOpenTask(w.task.id)}>
                    <span className="dot idle" />
                    <span className="t">{w.task.title}</span>
                    <WorkspaceTag ws={workspaceTag(props.workspaces, w.task.workspaceId)} />
                    <RunnerPill runner={w.task.runner} />
                    <span className="m">
                      {waitParts(w.task, props.stopMarks?.[w.task.id], minute * 60_000).length === 0 && <>{outcomeLabel(w.task.outcome)} · </>}
                      {ago(w.task.updatedAt, Date.now())}
                    </span>
                  </button>
                  <WaitInfo task={w.task} mark={props.stopMarks?.[w.task.id]} tasks={props.tasks} asks={asksList ?? []} now={minute * 60_000} />
                  <PresetReplies taskId={w.task.id} replies={repliesFor(w.task.status, props.stopMarks?.[w.task.id], hasChoices(asksList ?? [], w.task.id))} onSend={sendReply(w.task.id)} onError={props.onError} />
                </div>
              ))}
              <DeferredList asks={countedAsks(rowAsks, { stall, batches })} taskIds={listedTaskIds(props.tasks, props.stopMarks, minute * 60_000)} workspaces={props.workspaces} onAnswer={answerDeferred} onOpenTask={props.onOpenTask} />
            </details>
          )}
          <SaidLines lines={said} />
          {recent.length > 0 && <h5 style={{ marginTop: 14 }}>{t(home.recentHeading, { lane: t(common.laneEnded), n: recent.length })}</h5>}
          {recent.map((x) => (
            <button key={x.id} className="row link" onClick={() => props.onOpenTask(x.id)}>
              <span className={`dot ${x.status === "error" ? "err" : "idle"}`} />
              <span className="t">{x.title}</span>
              <WorkspaceTag ws={workspaceTag(props.workspaces, x.workspaceId)} />
              <RunnerPill runner={x.runner} />
              <OriginTag origin={x.origin} />
              <ResumeTag resumeAt={x.resumeAt} reason={x.resumeReason} plannedAt={x.resumePlannedAt} />
              <ShadowTag task={x} />
              <span className="m">{x.executionMode === "cloud" ? t(home.cloudUnchecked) : endedLabel(x)}</span>
            </button>
          ))}
        </section>

        <section className="card">
          <h5>{t(home.costToday)}</h5>
          <div className="bigno">
            {fmtUsd(props.ledger?.todayUsd ?? 0)}
            <small>
              {t(home.costLine, { billed: fmtUsd(props.ledger?.billedTodayUsd ?? 0), week: fmtUsd(props.ledger?.weekUsd ?? 0) })}
            </small>
          </div>
          <div className="kv" style={{ marginTop: 10 }}>
            {(props.ledger?.quota ?? []).map((q) => (
              <QuotaRow key={`${q.runner}-${q.account}-${q.window}`} label={[q.runner, accountMark(props.ledger!.quota, q), windowLabel(q.window)].filter(Boolean).join(" · ")} utilization={q.utilization} resetsAt={q.resetsAt} ts={q.ts} />
            ))}
            {(props.ledger?.quota ?? []).length === 0 && <span className="muted">{t(home.quotaEmpty)}</span>}
          </div>
          {props.ledger && props.ledger.topTasks.length > 0 && (
            <>
              <h5 style={{ marginTop: 14 }}>{t(home.byTaskHeading)}</h5>
              {props.ledger.topTasks.map((x) => (
                <button key={x.taskId} className="row link" onClick={() => props.onOpenTask(x.taskId)}>
                  <span className="t">{x.title}</span>
                  <RunnerPill runner={x.runner} />
                  <span className="m num">
                    {fmtUsd(x.costUsd)} · {t(home.tokens, { count: Math.round(x.tokens / 1000) })}
                  </span>
                </button>
              ))}
            </>
          )}
          {(latestReport || anyArtifact) && (
            <>
              <div className="row head" style={{ marginTop: 14 }}>
                <h5>{t(home.reportsHeading)}</h5>
                <button className="ghost" onClick={props.onOpenArtifacts}>
                  {t(home.allArtifacts)}
                </button>
              </div>
              {latestReport && (
                <button className="row link home-report" onClick={() => props.onOpenReport(latestReport.id)} title={t(home.openInInsights)}>
                  <span className="t">{latestReport.title}</span>
                  <span className="m">{reportMeta(latestReport)}</span>
                </button>
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}

function QuotaRow(props: { label: string; utilization: number; resetsAt: number; ts: number }) {
  // the same words as the Ledger's 使用量（枠）; a window not reported for a day is faded
  const stale = quotaStale(props.ts);
  return (
    <>
      <span className={stale ? "stale" : undefined}>{props.label}</span>
      <span className={`num${stale ? " stale" : ""}`} title={`${resetLabel(props.resetsAt)} · ${quotaAsOf(props.ts)}`}>
        {pct(props.utilization)}
        <span className={`meter ${props.utilization > 0.8 ? "warn" : ""}`}>
          <i style={{ width: `${Math.min(100, props.utilization * 100)}%` }} />
        </span>
      </span>
    </>
  );
}
