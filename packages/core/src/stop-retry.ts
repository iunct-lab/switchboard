import type { StopRecord } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import { STOP_WAITS_MS } from "./depends-resume.ts";
import { lastAttempt, openStops, RETRY_DELAYS_MS, type StopReport } from "./stops.ts";
import { ResumeSupersededError } from "./tasks/state.ts";
import type { TaskManager } from "./tasks/manager.ts";

// The app's own continuation of a transient stop the runner reported as `retrying`: the runner reports and ends its
// turn, the app numbers the try and sends the continuation once the interval has passed. The records carry it: the
// runner's report ends with the planned try (`retryPlannedAction`), and the send adds `RETRY_SENT_ACTION` (or
// `RETRY_SUPERSEDED_ACTION` when a reply came first). A try the daemon makes for `exec.run` never carries the planned
// action, so it is never sent to the runner.

/** The try the app numbers and says it will send: the last action of the runner's `retrying` report. */
export const retryPlannedAction = (attempt: number) => `アプリが ${RETRY_DELAYS_MS[attempt - 1]! / 1000} 秒後に続きを送る（再試行 ${attempt} 回目）`;
/** The continuation was handed to the Task. */
export const RETRY_SENT_ACTION = (attempt: number) => `アプリが続きを送った（再試行 ${attempt} 回目）`;
/** A reply (or another resume) reached the Task before the continuation: nothing was sent for this try. */
export const RETRY_SUPERSEDED_ACTION = (attempt: number) => `利用者の返信などが先に来たため続きを送らない（再試行 ${attempt} 回目）`;

/** The retry the app planned for a runner's report, as `recordStop` returns it. */
export interface RetryPlan {
  attempt: number;
  delayMs: number;
  /** The tries left after this one. */
  left: number;
}

/** A planned try whose continuation is not sent yet. */
export interface PlannedRetry extends RetryPlan {
  stop: StopRecord;
  /** When the continuation may go: the planned action's time plus the interval. */
  due: number;
}

/** Whether the newest record's last action is one of the app's marks for its try (sent or superseded): a record kept, not a new try. */
export function isRetryMark(stop: Pick<StopRecord, "actions">): boolean {
  const last = stop.actions.at(-1);
  if (!last) return false;
  return last.what === RETRY_SENT_ACTION(last.attempt) || last.what === RETRY_SUPERSEDED_ACTION(last.attempt);
}

/** The planned try of a stop's newest record, when its continuation is not sent yet; null otherwise. */
export function plannedRetry(stop: StopRecord): PlannedRetry | null {
  if (stop.state !== "retrying") return null;
  const last = stop.actions.at(-1);
  const attempt = last?.attempt ?? 0;
  if (!last || attempt < 1 || attempt > RETRY_DELAYS_MS.length || last.what !== retryPlannedAction(attempt)) return null;
  const delayMs = RETRY_DELAYS_MS[attempt - 1]!;
  return { stop, attempt, delayMs, left: RETRY_DELAYS_MS.length - attempt, due: last.at + delayMs };
}

/** The message a continued session is sent: the operation, the try's number and how many are left. */
export function retryResumePrompt(stop: Pick<StopRecord, "op">, attempt: number, left: number): string {
  return `一時障害で止まった操作「${stop.op}」を再試行してください（再試行 ${attempt} 回目、残り ${left} 回）。成功したら state "resolved"、また失敗したら state "retrying" で報告してターンを終えてください。`;
}

/** When the continuation may be sent: the wait and the clock are the daemon's, a test replaces them. */
export interface RetryClock {
  now(): number;
  wait(ms: number): Promise<void>;
}
const SYSTEM_CLOCK: RetryClock = { now: () => Date.now(), wait: (ms) => Bun.sleep(ms) };

/** A try whose continuation is being waited for or sent: the turn end and the start both look, the send goes once. */
const inFlight = new Set<string>();

/** The planned tries of a Task's open stops (its own work only). */
function plannedRetriesOf(db: Db, taskId: string): PlannedRetry[] {
  return openStops(db.listStopRecords([taskId])).filter((s) => s.work.taskId === taskId).flatMap((s) => {
    const p = plannedRetry(s);
    return p ? [p] : [];
  });
}

/** The newest record of this stop, as the report it was made from (the answer and the work are the record's own). */
function reportOf(s: StopRecord, over: Partial<StopRecord>): StopReport {
  const { work: _work, at: _at, answer: _answer, ...rest } = { ...s, ...over };
  return { ...rest, id: s.id.slice(s.work.taskId.length + 1), actions: (over.actions ?? s.actions).slice(-20) } as StopReport;
}

/**
 * The newest record of this stop, when it is still this try's: retrying, and its last action is the planned try or the
 * send's own mark for it. A record a runner reported since (a new state, or a later try) is not this try's.
 */
function tryStillMine(db: Db, taskId: string, stopId: string, attempt: number): StopRecord | null {
  const s = db.listStopRecords([taskId]).filter((r) => r.id === stopId).at(-1);
  const last = s?.actions.at(-1);
  if (!s || s.state !== "retrying" || !last || last.attempt !== attempt) return null;
  return last.what === retryPlannedAction(attempt) || last.what === RETRY_SENT_ACTION(attempt) ? s : null;
}

/**
 * Sends the planned try's continuation once its interval has passed. It re-reads the stop: a try already sent, or one a
 * runner's report has since moved on, is not sent again. A reply (or another resume) that reaches the Task while the
 * interval runs supersedes the try: nothing is sent and the try is recorded as superseded when the reply comes. The sent mark is written right
 * before the hand-over (`going`), so the runner's report of this turn comes after it. Any other failure leaves the stop
 * waiting, with the reason. Returns whether the continuation was sent.
 */
async function sendPlannedRetry(db: Db, tasks: Pick<TaskManager, "send" | "recordStop" | "onPlanForgotten">, planned: PlannedRetry, clock: RetryClock): Promise<boolean> {
  const taskId = planned.stop.work.taskId;
  const key = `${planned.stop.id}#${planned.attempt}`;
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  // a reply or 中断 for this Task while the interval runs (the plan the daemon forgets, `onPlanForgotten`)
  let moved = false;
  const superseded = (s: StopRecord) => reportOf(s, { actions: [...s.actions, { attempt: planned.attempt, at: clock.now(), what: RETRY_SUPERSEDED_ACTION(planned.attempt), ok: null }] });
  // The superseded mark is written when the reply comes, not when the interval ends: a report the runner makes in the
  // reply's turn then finds no planned try, so it is a new try with its own continuation, not this one's again.
  const off = tasks.onPlanForgotten((id) => {
    if (id !== taskId) return;
    moved = true;
    const s = tryStillMine(db, taskId, planned.stop.id, planned.attempt);
    if (s && plannedRetry(s)) tasks.recordStop(taskId, superseded(s));
  });
  try {
    const wait = planned.due - clock.now();
    if (wait > 0) await clock.wait(wait);
    const now = tryStillMine(db, taskId, planned.stop.id, planned.attempt);
    if (!now) return false;
    if (moved) {
      tasks.recordStop(taskId, superseded(now));
      return false;
    }
    try {
      await tasks.send(taskId, retryResumePrompt(now, planned.attempt, planned.left), {
        daemon: true,
        // synchronous, right before the text is handed over: refusing here (a throw) sends nothing
        going: () => {
          const s = tryStillMine(db, taskId, planned.stop.id, planned.attempt);
          if (!s) throw new Error("the try moved meanwhile");
          tasks.recordStop(taskId, reportOf(s, { actions: [...s.actions, { attempt: planned.attempt, at: clock.now(), what: RETRY_SENT_ACTION(planned.attempt), ok: true }] }));
        },
      });
      return true;
    } catch (e) {
      const again = tryStillMine(db, taskId, planned.stop.id, planned.attempt);
      if (!again) return false;
      if (e instanceof ResumeSupersededError) {
        tasks.recordStop(taskId, superseded(again));
        return false;
      }
      const why = `続きを送れなかった: ${String((e as Error)?.message ?? e).slice(0, 150)}`;
      tasks.recordStop(taskId, reportOf(again, { state: "waiting", actions: [...again.actions, { attempt: planned.attempt, at: clock.now(), what: why, ok: false }] }));
      return false;
    }
  } finally {
    off();
    inFlight.delete(key);
  }
}

/**
 * The turn of a Task ended: a planned try of its stops goes on once its interval has passed. Like `resumeJobsOnTurnEnd`,
 * the send is the daemon's (`daemon: true`), so a Task that is running or has a plan for a reply is not sent to. Returns the unsubscribe.
 */
export function resumeRetriesOnTurnEnd(db: Db, tasks: Pick<TaskManager, "send" | "recordStop" | "onTurnEnd" | "onPlanForgotten">, clock: RetryClock = SYSTEM_CLOCK): () => void {
  return tasks.onTurnEnd((id: string) => {
    for (const planned of plannedRetriesOf(db, id)) void sendPlannedRetry(db, tasks, planned, clock).catch((e) => console.error(`[stops] retry after the turn of ${id}: ${String((e as Error)?.message ?? e)}`));
  });
}

/**
 * The daemon started: the planned tries of the Tasks updated within the stop-wait window go on (the timers of a stopped
 * daemon are gone, so one whose interval passed while it was down is sent now, and one still waiting is waited for). Tries
 * of one Task go one after the other. Returns the Tasks whose continuation was sent.
 */
export async function resumeDueRetries(db: Db, tasks: Pick<TaskManager, "send" | "recordStop" | "onPlanForgotten">, now: number, clock: RetryClock = SYSTEM_CLOCK): Promise<string[]> {
  const sent: string[] = [];
  for (const t of db.listTasksUpdatedSince(now - STOP_WAITS_MS)) {
    for (const planned of plannedRetriesOf(db, t.id)) if (await sendPlannedRetry(db, tasks, planned, clock)) sent.push(t.id);
  }
  return [...new Set(sent)];
}
