import { useEffect, useMemo, useState } from "react";
import { type Ask, type AskAnswer, type AskChanged, type CreateTaskInput, type PendingApproval, type LedgerSummary, type ReportRow, type RunnerId, type Schedule, taskLane, type Task, type TaskStopMark, type TaskSummary, type Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { type Health } from "../api/daemon.ts";
import { fmtUsd, OriginTag, pct, ResumeTag, RunnerPill, ShadowTag, WorkspaceTag } from "./ui.tsx";
import { dotClass, waitLine, waitParts, workspaceTag } from "../taskList.ts";
import { activeLabel, attentionGroups, heldKey, listedTaskIds, waitingCount, endedLabel, needsLabel, queuePosition, type AttentionGroup, outcomeDotClass, outcomeLabel } from "../attention.ts";
import { reportMeta } from "../reports.ts";
import { accountMark, quotaAsOf, quotaStale, resetLabel, windowLabel } from "../quota.ts";
import { PresetReplies } from "./PresetReplies.tsx";
import { repliesFor } from "../presetReplies.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { common } from "../i18n/common.ts";
import { backlog } from "../i18n/backlog.ts";
import { ago } from "../inProgress.ts";
import { stuckLine, stuckSchedules } from "../stuck.ts";
import { readStall, STALL_PERSON_SHOWN, stallAskOf } from "../queueStall.ts";
import { StallRows } from "./Approvals.tsx";
import { ATTENTION_SHOWN, DeferredList, NeedsList, type SameCause } from "./NeedsList.tsx";
import { WaitInfo } from "./WaitInfo.tsx";
import { asksReadKey, hasChoices, needsCount, notResumed, unlistedApprovals } from "../asks.ts";
import { panels as pm } from "../i18n/panels.ts";
import { Compose } from "./Compose.tsx";

export function Home(props: {
  health: Health | null;
  workspaces: Workspace[];
  tasks: TaskSummary[];
  ledger: LedgerSummary | null;
  runnerOk: Set<RunnerId>;
  onCreate: (input: CreateTaskInput) => Promise<void>;
  onOpenTask: (id: string) => void;
  onOpenAsks: () => void;
  onError: (msg: string) => void;
  /** The live tool approvals; a change of them reads the questions again. */
  approvals: PendingApproval[];
  /** A live tool approval was answered from a row (it leaves the list the app keeps). */
  onApprovalAnswered: (a: PendingApproval) => void;
  /** Moves on each stop record: the stuck schedules are read again. */
  stopRev: number;
  /** The last stop of each Task; null until read. Home draws the marks from it. */
  stopMarks: Record<string, TaskStopMark> | null;
  onOpenSettings: () => void;
  /** The screen the instruction is sent from, by the name `screenLabel` gives. */
  screen: string;
  /** A Task that 「バックログに積む」 or 「要望にしてすぐ直す」 started: shown and opened. */
  onSent: (task: Task) => void;
  /** Settings scrolled to its Workspace card (the 「設定で追加 →」 when there is none yet). */
  onOpenWorkspaces: () => void;
  /** The newest report's line: opens Insights with it. */
  onOpenReport: (id: string) => void;
  /** Insights' レポート section with every artifact */
  onOpenArtifacts: () => void;
}) {
  // The newest report across Tasks, read once per visit to Home, and whether any artifact exists: the
  // レポート heading and its link to every artifact show when either does; nothing at all when neither does.
  const [latestReport, setLatestReport] = useState<ReportRow | null>(null);
  const [anyArtifact, setAnyArtifact] = useState(false);
  useEffect(() => {
    let alive = true;
    api.reports({ limit: 1 }).then((r) => alive && setLatestReport(r[0] ?? null), () => undefined);
    api.allArtifacts({ limit: 1 }).then((r) => alive && setAnyArtifact(r.length > 0), () => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const active = useMemo(() => props.tasks.filter((x) => taskLane(x) === "active"), [props.tasks]);
  const sendReply = (id: string) => async (text: string) => { await api.send(id, text); };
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
    setAsksRev((n) => n + 1);
  };
  // Schedules whose Tasks stopped the same way in a row: read on arriving, when any Task's row changed (a reply, the
  // next Task ending) and on each stop record (a stop or one resolved within a turn moves no row), not on other events
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const tasksAt = useMemo(() => props.tasks.reduce((m, x) => Math.max(m, x.updatedAt), 0), [props.tasks]);
  useEffect(() => {
    let alive = true;
    api.schedules().then((r) => alive && setSchedules(r), () => undefined);
    return () => {
      alive = false;
    };
  }, [tasksAt, props.tasks.length, props.stopRev]);
  // The questions (`GET /api/asks`) 要対応 is drawn from, and the stalled queue's one notice among them. Read on arriving, when a
  // tool approval comes or goes, on each stop record, when a Task's state changes (its status, its judged outcome, 確認済み — not
  // each `updatedAt`), after an answer or 確認済み from here, and when a stall reaches its limit (Settings): that raises its notice with no event, so the queue is read again at
  // that time (`stallTick` moves the effect; the limit is read only then, so a changed limit is seen)
  const [asksList, setAsksList] = useState<Ask[] | null>(null);
  const [stallTick, setStallTick] = useState(0);
  const [asksRev, setAsksRev] = useState(0);
  const statesKey = useMemo(() => asksReadKey(props.tasks), [props.tasks]);
  const approvalKeys = props.approvals.map((a) => `${a.taskId}/${a.id}`).join(" ");
  // a wait passing its limit sends no event: its question is read when the Tasks past their limit change
  const held = heldKey(props.tasks, props.stopMarks, minute * 60_000);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // the time before the request: the daemon judges the notice when it takes it, so a read that crosses the limit on its
    // way back still sets a clock
    const at = Date.now();
    api.asks().then(
      (l) => {
        if (!alive) return;
        setAsksList(l.asks);
        readStall(api, at, l.asks).then(({ wait }) => {
          if (alive && wait !== null) timer = setTimeout(() => setStallTick((n) => n + 1), wait);
        }, () => undefined);
      },
      // a read that failed leaves no older list in view (it would lack what changed): back to the Tasks' own rows
      () => alive && setAsksList(null),
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [statesKey, approvalKeys, props.stopRev, stallTick, asksRev, held]);
  // the answer of a row: the same call the 判断待ち screen makes; a 409 (the question changed) sends nothing and reads again
  const answerAsk = async (ask: Ask, answer: AskAnswer) => {
    try {
      const done = await api.answerAsk(ask.id, answer);
      // taken, but the Task did not go on (a refused send): said here, as the row is drawn again without it
      const why = notResumed(done);
      if (why !== null) props.onError(t(pm.answerNotResumed, { why }));
      const pending = props.approvals.find((a) => ask.id === `approval:${a.taskId}:${a.id}`);
      if (pending) props.onApprovalAnswered(pending);
    } catch (e) {
      const err = e as Error & { status?: number; body?: AskChanged };
      props.onError(err.status === 409 && err.body?.changes ? t(pm.answerChanged, { error: err.body.error, changes: err.body.changes.join(" / ") }) : t(pm.answerFailed, { error: String(err.message ?? err) }));
    }
    setAsksRev((n) => n + 1);
  };
  const stall = useMemo(() => (asksList ? stallAskOf(asksList) : null), [asksList]);
  const rowAsks = useMemo(() => (asksList ?? []).filter((a) => a !== stall), [asksList, stall]);
  const needsTotal = asksList ? needsCount(asksList) + unlistedApprovals(asksList, props.approvals).length : needs.length;
  const waitingTotal = useMemo(() => waitingCount(props.tasks, props.stopMarks, rowAsks, minute * 60_000), [props.tasks, props.stopMarks, rowAsks, minute]);
  const sameCause = useMemo(() => {
    const out: Record<string, SameCause> = {};
    for (const g of needs) if (g.count > 1) for (const x of g.tasks) out[x.id] = { n: g.count, onReview: () => void reviewGroup(g) };
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needs]);
  const stuck = useMemo(() => stuckSchedules(schedules), [schedules]);
  // the first ones: 60 rows pushed the cost and the reports five screens down on a phone
  const [allAttention, setAllAttention] = useState(false);
  const recent = useMemo(() => {
    return props.tasks.filter((x) => taskLane(x) === "ended").slice(0, 6);
  }, [props.tasks]);

  return (
    <main className="main home">
      {!props.workspaces.some((w) => w.kind === "repo") && (
        <section className="card">
          <div className="row">
            <span>{t(home.noWorkspace)}</span>
            <button onClick={props.onOpenWorkspaces}>{t(home.addInSettings)}</button>
          </div>
        </section>
      )}
      <Compose health={props.health} workspaces={props.workspaces} runnerOk={props.runnerOk} onCreate={props.onCreate} onError={props.onError} onOpenSettings={props.onOpenSettings} screen={props.screen} onSent={props.onSent} />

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
              <StallRows ask={stall} onOpenTask={props.onOpenTask} shown={STALL_PERSON_SHOWN} onOpenAsks={props.onOpenAsks} />
            </div>
          )}
          {asksList ? (
            <>
              {needsTotal === 0 && !stall && <div className="muted">{t(home.none)}</div>}
              <NeedsList asks={rowAsks} approvals={props.approvals} tasks={props.tasks} workspaces={props.workspaces} stopMarks={props.stopMarks} onAnswer={answerAsk} onOpenTask={props.onOpenTask} onOpenAsks={props.onOpenAsks} onError={props.onError} onApprovalAnswered={props.onApprovalAnswered} sameCause={sameCause} />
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
                      <WorkspaceTag name={workspaceTag(props.workspaces, x.workspaceId)} />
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
            const place = queuePosition(x, props.tasks);
            return (
              <button key={x.id} className="row link" onClick={() => props.onOpenTask(x.id)}>
                <span className={`dot ${dotClass(x.status)}`} />
                <span className="t">{x.title}</span>
                <WorkspaceTag name={workspaceTag(props.workspaces, x.workspaceId)} />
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
                <div key={w.task.id}>
                  <button className="row link" onClick={() => props.onOpenTask(w.task.id)}>
                    <span className="dot idle" />
                    <span className="t">{w.task.title}</span>
                    <WorkspaceTag name={workspaceTag(props.workspaces, w.task.workspaceId)} />
                    <RunnerPill runner={w.task.runner} />
                    <span className="m wait-what">
                      {waitParts(w.task, props.stopMarks?.[w.task.id], minute * 60_000).map((p) => waitLine(p, minute * 60_000)).join(" / ") || outcomeLabel(w.task.outcome)} · {ago(w.task.updatedAt, Date.now())}
                    </span>
                  </button>
                  <WaitInfo task={w.task} mark={props.stopMarks?.[w.task.id]} tasks={props.tasks} asks={asksList ?? []} now={minute * 60_000} />
                  <PresetReplies taskId={w.task.id} replies={repliesFor(w.task.status, props.stopMarks?.[w.task.id], hasChoices(asksList ?? [], w.task.id))} onSend={sendReply(w.task.id)} onError={props.onError} />
                </div>
              ))}
              <DeferredList asks={rowAsks} taskIds={listedTaskIds(props.tasks, props.stopMarks, minute * 60_000)} workspaces={props.workspaces} onAnswer={answerAsk} onOpenTask={props.onOpenTask} />
            </details>
          )}
          {recent.length > 0 && <h5 style={{ marginTop: 14 }}>{t(home.recentHeading, { lane: t(common.laneEnded), n: recent.length })}</h5>}
          {recent.map((x) => (
            <button key={x.id} className="row link" onClick={() => props.onOpenTask(x.id)}>
              <span className={`dot ${x.status === "error" ? "err" : "idle"}`} />
              <span className="t">{x.title}</span>
              <WorkspaceTag name={workspaceTag(props.workspaces, x.workspaceId)} />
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
    </main>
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
