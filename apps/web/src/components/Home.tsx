import { useEffect, useMemo, useState } from "react";
import { type Ask, type AskBatch, type AskAnswer, type AskAnswerResult, type AskChanged, type GrantHead, type CreateTaskInput, type PendingApproval, type LedgerSummary, type RunnerId, type Schedule, type Task, type TaskStopMark, type TaskSummary, type TerminalStatus, type Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { type Health } from "../api/daemon.ts";
import { fmtUsd, pct } from "./ui.tsx";
import { accountMark, windowLabel } from "../quota.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { stuckSchedules } from "../stuck.ts";
import { notResumed } from "../asks.ts";
import { homeBand } from "../homeBand.ts";
import { panels as pm } from "../i18n/panels.ts";
import { WorkspaceBand } from "./WorkspaceBand.tsx";
import { Compose } from "./Compose.tsx";
import { Conductor, type ConversationSource } from "./Conductor.tsx";
import { HomeCards } from "./HomeCards.tsx";
import type { FeedbackTarget } from "../feedbackTarget.ts";

export function Home(props: {
  health: Health | null;
  workspaces: Workspace[];
  /** Where the instruction box starts: the header's scope (undefined = 自動). */
  initialWorkspace?: FeedbackTarget;
  tasks: TaskSummary[];
  /** Every live Task, whatever the scope: the run-slot queue is one queue over all Workspaces, so a place in it is counted here. */
  queue: TaskSummary[];
  ledger: LedgerSummary | null;
  runnerOk: Set<RunnerId>;
  onCreate: (input: CreateTaskInput) => Promise<void>;
  onOpenTask: (id: string) => void;
  onOpenAsks: () => void;
  onError: (msg: string) => void;
  /** The questions `GET /api/asks` gave (`useAsksRead`, read once by the app); null until read or when the read failed. */
  asks: Ask[] | null;
  /** The stalled queue's one notice among them. */
  stall: Ask | null;
  /** The batches that came with them: their questions are answered on the 判断待ち screen's cards, not 待機中. */
  batches: AskBatch[];
  /** Claude Code in each Task's terminal tab: a Task whose terminal waits is 実行中. */
  terminals: Record<string, TerminalStatus>;
  /** An answer or 確認済み was given from here: the questions are read again. */
  onAsksChanged: () => void;
  /** The live tool approvals. */
  approvals: PendingApproval[];
  /** A live tool approval was answered from a row (it leaves the list the app keeps). */
  onApprovalAnswered: (a: PendingApproval) => void;
  /** The Tasks are listed: the stuck schedules are read with them, not before. */
  listed: boolean;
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
  /** The scope's Workspace when the scope is one (null for すべて or an id no longer registered): its band is drawn first. */
  scopeWorkspace: Workspace | null;
  /** The band's 「ターミナル」: undefined when the daemon cannot open a shell. */
  onOpenTerminal?: (workspaceId: string) => void;
  /** The band's 「設定」. */
  onOpenWorkspaceSettings: (workspaceId: string) => void;
  /** The newest report's line: opens Insights with it. */
  onOpenReport: (id: string) => void;
  /** Insights' レポート section with every artifact */
  onOpenArtifacts: () => void;
  /** What the conductor's conversation at the top reads; its questions are not narrowed by the scope. */
  conversation: ConversationSource;
}) {
  // Schedules whose Tasks stopped the same way in a row: read on arriving, when any Task's row changed (a reply, the
  // next Task ending) and on each stop record (a stop or one resolved within a turn moves no row), not on other events
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  // a running Task is left out: a Task that starts, or moves while it runs, stops no schedule's Tasks in a row; its end and its resume are seen as it enters and leaves
  const settled = useMemo(() => props.tasks.filter((x) => x.status !== "running"), [props.tasks]);
  const tasksAt = useMemo(() => settled.reduce((m, x) => Math.max(m, x.updatedAt), 0), [settled]);
  useEffect(() => {
    if (!props.listed) return;
    let alive = true;
    api.schedules().then((r) => alive && setSchedules(r), () => undefined);
    return () => {
      alive = false;
    };
  }, [props.listed, tasksAt, settled.length, props.stopRev]);
  // the answer of a row: the same call the 判断待ち screen makes; a 409 (the question changed) sends nothing and reads again
  const answerAsk = async (ask: Ask, answer: AskAnswer, seen?: GrantHead[]) => {
    let done: AskAnswerResult | undefined;
    try {
      done = await api.answerAsk(ask, answer, undefined, seen);
      // taken, but the Task did not go on (a refused send): said here, as the row is drawn again without it
      const why = notResumed(done);
      if (why !== null) props.onError(t(pm.answerNotResumed, { why }));
      const pending = props.approvals.find((a) => ask.id === `approval:${a.taskId}:${a.id}`);
      if (pending) props.onApprovalAnswered(pending);
    } catch (e) {
      const err = e as Error & { status?: number; body?: AskChanged };
      props.onError(err.status === 409 && err.body?.changes ? t(pm.answerChanged, { error: err.body.error, changes: err.body.changes.join(" / ") }) : t(pm.answerFailed, { error: String(err.message ?? err) }));
    }
    props.onAsksChanged();
    return done;
  };
  const stuck = useMemo(() => stuckSchedules(schedules), [schedules]);
  // the cards are drawn when the band is pressed, and stay open while this screen is shown
  const [cardsOpen, setCardsOpen] = useState(false);
  const band = homeBand(props.ledger, stuck, props.stall);
  // a phone held upright: closed on every arrival, and not kept
  const [digestOpen, setDigestOpen] = useState(false);
  return (
    <main className="main home" data-digest={digestOpen ? "open" : undefined}>
      {props.scopeWorkspace && <WorkspaceBand workspace={props.scopeWorkspace} onOpenTerminal={props.onOpenTerminal} onOpenSettings={props.onOpenWorkspaceSettings} />}
      {!props.workspaces.some((w) => w.kind === "repo") && (
        <section className="card home-no-ws">
          <div className="row">
            <span>{t(home.noWorkspace)}</span>
            <button onClick={props.onOpenWorkspaces}>{t(home.addInSettings)}</button>
          </div>
        </section>
      )}
      <button className={`card home-band${band.alert ? " alert" : ""}`} aria-expanded={cardsOpen} onClick={() => setCardsOpen(!cardsOpen)}>
        {band.todayUsd !== null && <span>{t(home.bandToday, { cost: fmtUsd(band.todayUsd) })}</span>}
        {band.quota && (
          <>
            <span className="home-band-window">{[band.quota.runner, accountMark(props.ledger!.quota, band.quota), windowLabel(band.quota.window)].filter(Boolean).join(" ")}</span>
            <span>{pct(band.quota.utilization)}</span>
          </>
        )}
        <span className={band.stuck ? "warn" : undefined}>{t(home.bandStuck, { n: band.stuck })}</span>
        {band.stalled && <span className="warn">{t(home.bandStalled)}</span>}
        <span className="home-band-fold">{cardsOpen ? t(home.bandClose) : t(home.bandOpen)}</span>
      </button>
      {cardsOpen && <HomeCards {...props} stuck={stuck} onAnswer={answerAsk} />}

      <Conductor
        {...props.conversation}
        digestOpen={digestOpen}
        onDigest={setDigestOpen}
        alert={band.alert}
        workspaces={props.workspaces}
        stopMarks={props.stopMarks}
        onAnswer={answerAsk}
        onApprovalAnswered={props.onApprovalAnswered}
        onAsksChanged={props.onAsksChanged}
        onOpenTask={props.onOpenTask}
        onOpenAsks={props.onOpenAsks}
        onError={props.onError}
        compose={(draft, attach) => <Compose health={props.health} workspaces={props.workspaces} initialWorkspace={props.initialWorkspace} runnerOk={props.runnerOk} onCreate={props.onCreate} onError={props.onError} onOpenSettings={props.onOpenSettings} screen={props.screen} onSent={props.onSent} draft={draft} attach={attach} />}
      />
    </main>
  );
}
