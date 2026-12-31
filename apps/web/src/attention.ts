import { myTurnAsks, peersOf, personWait, taskLane, type Ask, type AskBatch, type StopMarkCondition, type StopReasonCode, type StopState, type Task, type TaskOutcome, type TaskListItem, type TaskStopMark, type TaskStatus, type TaskSummary, type TerminalStatus } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { task as m } from "./i18n/task.ts";
import { home } from "./i18n/home.ts";
import { TASK_STATUS } from "./inProgress.ts";
import { hiddenByBatches, waitingAskRows, type AskRow } from "./asks.ts";
import { waitLine, waitParts } from "./taskList.ts";

/**
 * The Tasks whose stop record `/api/tasks/stops` is read for: the ones not 確認済み that are stopped (`personWait` is not
 * `none`), for the reason of a 待ち row and the series of a 要対応 row. The mark decides no row: the outcome does.
 */
export function stopCandidates(tasks: TaskSummary[]): TaskSummary[] {
  return tasks.filter((t) => personWait(t) !== "none");
}

/** What the last read of the stop marks (or of the list that carried them) covered: the candidates (each `id:statusAt`) and the `stopRev` then. */
export type StopsSeen = { keys: ReadonlySet<string>; rev: number };

/**
 * Whether the stop marks are read again for this list of candidates (`stopCandidates`) and `stopRev`, after `prev`:
 * only when a candidate came or moved status, or a stop record came (`rev` moved: a record does not move a Task's row).
 * No candidate is nothing to read for. A candidate going away needs no read (its mark is no longer shown), nor does
 * one that only changed other fields (a title, a judged outcome: `updatedAt`). `seen` is what to pass as `prev` next time.
 */
export function stopsToRead(prev: StopsSeen | null, tasks: TaskSummary[], rev: number): { seen: StopsSeen; read: boolean } {
  const keys = new Set(stopCandidates(tasks).map((t) => `${t.id}:${t.statusAt}`));
  const read = keys.size > 0 && (prev === null || prev.rev !== rev || [...keys].some((k) => !prev.keys.has(k)));
  return { seen: { keys, rev }, read };
}

/** The stop marks the list `GET /api/tasks` already carries (`TaskListItem.stop`), by Task id: the Tasks with no stop have none. */
export function marksFromList(list: TaskListItem[]): Record<string, TaskStopMark> {
  const marks: Record<string, TaskStopMark> = {};
  for (const x of list) if (x.stop) marks[x.id] = x.stop;
  return marks;
}

/**
 * What a Task that holds or waits for a run slot is called: 実行中 / 承認待ち, and 開始前 for an idle Task in the
 * daemon's queue (`queuedAt`). A Task running in the background keeps its own word. Home, the Task screen's head and the
 * Schedules queue say it with this one function.
 */
export function activeLabel(x: Pick<TaskSummary, "status" | "queuedAt">): string | null {
  if (x.status === "running") return t(m.running);
  if (x.status === "waiting") return t(m.statusWaiting);
  if (x.status === "background") return t(m.statusBackground);
  return x.status === "idle" && x.queuedAt !== null ? t(m.statusQueued) : null;
}

/** A Task's place in the run-slot queue, from 1: the Tasks with a `queuedAt`, oldest first, the one made first on a tie (the daemon's order). Null when it is not queued. */
export function queuePosition(x: TaskSummary, tasks: TaskSummary[]): number | null {
  if (x.queuedAt === null) return null;
  const at = x.queuedAt;
  return 1 + tasks.filter((o) => o.queuedAt !== null && (o.queuedAt < at || (o.queuedAt === at && o.createdAt < x.createdAt))).length;
}

/** What a row of 要対応 says: 承認 for an open approval, else the outcome (要対応 / 失敗). */
export function needsLabel(x: TaskSummary): string {
  return x.status === "waiting" ? t(home.needsApproval) : outcomeLabel(x.outcome);
}

/** What a row of 終了 says: the state in the screen's words (完了 / 失敗 / 中断 / 未開始), never the stored value. */
export function endedLabel(x: TaskSummary): string {
  return TASK_STATUS[x.status];
}

/** Whether the Task's outcome follows from its status (an open approval, a failure, an abort) and so cannot be set by hand: the same statuses the daemon refuses an outcome write for. */
export function outcomeIsDerived(status: TaskStatus): boolean {
  return status === "waiting" || status === "error" || status === "aborted";
}

/** Whether a person can set the outcome by hand: only once the turn has ended (done / background). A derived one cannot, and idle / running store none yet (the server refuses with 409). */
export function outcomeIsSettable(status: TaskStatus): boolean {
  return !outcomeIsDerived(status) && status !== "idle" && status !== "running";
}

/** The outcomes a person can pick by hand. `waits` comes from the stop records and `failed` from the status, so neither is picked. */
const HAND_SET = ["needs_action", "finished", "unknown"] as const satisfies readonly TaskOutcome[];

/** The outcome select's options: the three a person can pick, then the Task's own value, shown but not pickable, when it is none of them (failed / waits). */
export function outcomeOptions(outcome: TaskOutcome): Array<{ value: TaskOutcome; disabled: boolean }> {
  const set: readonly TaskOutcome[] = HAND_SET;
  return [...set.map((value) => ({ value, disabled: false })), ...(set.includes(outcome) ? [] : [{ value: outcome, disabled: true }])];
}

const RANK: Record<TaskOutcome, number> = { needs_action: 0, failed: 1, finished: 2, waits: 2, unknown: 2 };

/** One row of 要対応: the Tasks stopped by the same series (`TaskStopMark.key`), newest first; `tasks[0]` is the one the row opens. */
export type AttentionGroup = { key: string; tasks: TaskSummary[]; count: number; reason: StopReasonCode | null; state: StopState | null };

/** A Task that needs nothing from the person for now (the folded 待ち section): its outcome is `waits`. The reason and conditions come from its last stop mark, null while that is not read or there is none. */
export type WaitingRow = { task: TaskSummary; key: string; reason: StopReasonCode | null; state: StopState | null; conditions: StopMarkCondition[] };

/** The Tasks of one lane: 要対応 (an open approval, then 要対応, then 失敗) or 待機中, newest first within each. */
function sortedByLane(tasks: TaskSummary[], lane: "needs" | "waits", marks: Record<string, TaskStopMark> | null, now: number): TaskSummary[] {
  const rank = (t: TaskSummary) => (t.status === "waiting" ? 0 : RANK[t.outcome]);
  const peers = peersOf(tasks);
  return tasks.filter((t) => taskLane(t, marks?.[t.id], now, peers) === lane).sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}

/**
 * Splits the Tasks into 要対応 — the Tasks whose `taskLane` is `needs` (an open approval, 要対応, failed), grouped by
 * stop series — and the folded 待機中, the Tasks whose lane is `waits`. A Task not judged yet, aborted, or with a resume
 * time is in neither. The stop mark gives a row its series key (要対応) or its reason and conditions (待機中). Home and
 * the rail read both here and count the rows of `needs`. Marks not loaded yet (`marks` null) hide nothing. A `waits`
 * Task with a wait past its limit (`waitHeld` at `now`) is in 要対応: it is asked as a question, not left folded.
 */
export function attentionGroups(tasks: TaskSummary[], marks: Record<string, TaskStopMark> | null, now: number): { needs: AttentionGroup[]; waiting: WaitingRow[] } {
  const byKey = new Map<string, AttentionGroup>();
  const waiting: WaitingRow[] = sortedByLane(tasks, "waits", marks, now).map((task) => {
    const mark = marks?.[task.id];
    return { task, key: mark?.key ?? `task:${task.id}`, reason: mark?.reason ?? null, state: mark?.state ?? null, conditions: mark?.conditions ?? [] };
  });
  for (const task of sortedByLane(tasks, "needs", marks, now)) {
    const mark = marks?.[task.id];
    const key = mark?.key ?? `task:${task.id}`;
    const g = byKey.get(key);
    if (g) {
      g.tasks.push(task);
      g.count++;
    } else byKey.set(key, { key, tasks: [task], count: 1, reason: mark?.reason ?? null, state: mark?.state ?? null });
  }
  // sortedByLane is sorted (承認・要対応 → 失敗, newest first), so a group sits where its first Task does
  return { needs: [...byKey.values()], waiting };
}

/** What a screen shows on a card of its own, so 待機中 does not count it again: the stalled queue's notice and the batches. */
export type HiddenAsks = { stall: Ask | null; batches: AskBatch[] };

/** The questions 待機中 is made of: all but the stalled queue's notice and the ones a batch's card answers (`hiddenByBatches`). */
export function countedAsks(asks: Ask[], hide: HiddenAsks): Ask[] {
  return hiddenByBatches(asks.filter((a) => a.id !== hide.stall?.id), hide.batches);
}

/**
 * What 待機中 lists: the Tasks of that lane, and the question rows (`waitingAskRows`: the questions that cannot be answered now
 * and the waits that go on by themselves, one row per PBI else per Task) whose Task is not listed by itself. The rail, Home's
 * folded list and the 判断待ち screen's 待機中 group draw these, and `waitingCount` counts them. `asks` is the whole list of
 * questions (empty while it is not read); `hide` says which of them are on a card of their own (`countedAsks`).
 */
export function waitingRows(tasks: TaskSummary[], marks: Record<string, TaskStopMark> | null, asks: Ask[], now: number, hide: HiddenAsks): { tasks: WaitingRow[]; asks: AskRow[] } {
  const waiting = attentionGroups(tasks, marks, now).waiting;
  return { tasks: waiting, asks: waitingAskRows(countedAsks(asks, hide), listedTaskIds(tasks, marks, now)) };
}

/** The Tasks under 実行中: the lane `active`, and one whose terminal waits for the person. */
export function runningTasks(tasks: TaskSummary[], terminals: Record<string, TerminalStatus>): TaskSummary[] {
  return tasks.filter((t) => taskLane(t) === "active" || terminals[t.id] === "waiting");
}

/**
 * The Tasks a screen lists by themselves with their wait: under 待機中 (`waits`) or, past its limit, under 要対応 (`needs`). A
 * Task running or ended is not one: its open wait question is a row of 待機中 of its own.
 */
export function listedTaskIds(tasks: TaskSummary[], marks: Record<string, TaskStopMark> | null, now: number): Set<string> {
  const peers = peersOf(tasks);
  return new Set(tasks.filter((t) => { const lane = taskLane(t, marks?.[t.id], now, peers); return lane === "waits" || lane === "needs"; }).map((t) => t.id));
}

/** How many are 待機中 (`waitingRows`), the number Home's folded heading says. */
export function waitingCount(tasks: TaskSummary[], marks: Record<string, TaskStopMark> | null, asks: Ask[], now: number, hide: HiddenAsks): number {
  const rows = waitingRows(tasks, marks, asks, now, hide);
  return rows.tasks.length + rows.asks.length;
}

/**
 * The Tasks whose wait is past its limit at `now` (`waits` without the time, `needs` with it), as one key: a screen reads
 * its questions again when it changes, since passing a limit sends no event and the wait's question is only in a new read.
 */
export function heldKey(tasks: TaskSummary[], marks: Record<string, TaskStopMark> | null, now: number): string {
  const peers = peersOf(tasks);
  return tasks.filter((t) => taskLane(t) === "waits" && taskLane(t, marks?.[t.id], now, peers) === "needs").map((t) => t.id).sort().join(" ");
}

/**
 * Who moves what a stop's condition waits on (`pr#N`, `issue#N`), read from the mark's `owner` (the PBI and its last stage Task)
 * and what the screen already holds, never from the Backlog: `ask` = the PBI or its Task has a question the person can answer
 * now (`askId` is a row of Home's 要対応), `running` / `stopped` = the stage Task is at work or not, `unknown` = no owner on the
 * mark or its Task is not in the list. null = a condition with no owner to name (a job, a date, a promotion).
 */
export type WaitOwnerLine = { kind: "running" | "stopped" | "ask" | "unknown"; text: string; askId: string | null };

export function waitOwnerLine(cond: StopMarkCondition, tasks: TaskSummary[], asks: Ask[], workspaceId: string | null): WaitOwnerLine | null {
  if (!/^(pr|issue)#\d+$/.test(cond.key)) return null;
  const o = cond.owner;
  if (!o) return { kind: "unknown", text: t(home.ownerUnknown), askId: null };
  const stage = o.taskId !== null ? tasks.find((x) => x.id === o.taskId) : undefined;
  // a PBI's number names it in one Workspace only: the stage Task's, else the waiting Task's (`workspaceId`)
  const ws = stage?.workspaceId ?? workspaceId;
  const ask = myTurnAsks(asks).find(
    (a) =>
      ((o.taskId !== null && (a.task?.id === o.taskId || a.source.taskId === o.taskId)) || (ws !== null && a.workspace?.id === ws && (a.pbi?.number === o.pbi.number || a.issue?.number === o.pbi.number))),
  );
  if (ask) return { kind: "ask", text: t(home.ownerAsk, { pbi: o.pbi.number }), askId: ask.id };
  if (!stage) return { kind: "unknown", text: t(home.ownerUnknown), askId: null };
  // at work, or queued for a run slot or a planned resume (the 実行中 lane), is running
  return taskLane(stage) === "active" ? { kind: "running", text: t(home.ownerRunning, { pbi: o.pbi.number }), askId: null } : { kind: "stopped", text: t(home.ownerStopped, { pbi: o.pbi.number }), askId: null };
}

const LABEL: Record<TaskOutcome, string> = { needs_action: t(m.outcomeNeedsAction), failed: t(m.statusFailed), finished: t(m.statusDone), waits: t(m.outcomeWaits), unknown: t(m.outcomeUnknown) };

/** What a 待機中 Task waits on, a part each, for the rail's second line (Home's rows and the rail's title draw one line per wait with `waitPartLine`). A wait with no part says its outcome. */
export function waitText(task: TaskSummary, mark: TaskStopMark | undefined, now: number): string {
  return waitParts(task, mark, now).map((p) => waitLine(p, now)).join(" / ") || outcomeLabel(task.outcome);
}

export function outcomeLabel(o: TaskOutcome): string {
  return LABEL[o];
}

/**
 * What the Task screen shows next to the outcome: the judge's one-line reason, and in the tooltip who judged.
 * The result itself is not read here: the outcome is the one result the screen shows, and a judgement that differs from it is marked on the Evals list.
 */
export function judgementNote(x: Task): { text: string; title: string } | null {
  if (!x.judgedReason) return null;
  // `<runner>:` = judged on that runner's CLI default model (the setting's model is "")
  const by = x.judgedBy?.endsWith(":") ? t(m.cliDefaultBy, { runner: x.judgedBy }) : (x.judgedBy ?? "?");
  return { text: x.judgedReason, title: t(m.judgedTitle, { by }) };
}

/** The dot of a row under 要対応: coloured by the outcome, not the runner's status. */
export function outcomeDotClass(o: TaskOutcome): string {
  return o === "needs_action" ? "wait" : o === "failed" ? "err" : o === "finished" ? "ok" : "idle";
}

/** The rail's mark for Claude Code in a Task's terminal tab. Done shows nothing: it needs nothing from the person. */
export function terminalMark(status: TerminalStatus | undefined): { text: string; className: string } | null {
  return status === "working" ? { text: t(m.termWorking), className: "m" } : status === "waiting" ? { text: t(m.termWaiting), className: "m term-wait" } : null;
}
