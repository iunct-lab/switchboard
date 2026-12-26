/**
 * A Task that stopped, with no stop that wakes it and no work left for it to do, gets one turn. A runner can end its
 * turn without a stop report the reader takes (no fence, a fence it cannot read, a fence without what closes its wait),
 * and nothing then calls the Task back: this sweep (every AFTER_CHECK_MS, `resumeDueWaits`) looks at the Tasks changed in
 * the last week and sends the ones that are left stopped with work open one turn that says where things stand. A Task
 * that stops again without a new wait since that turn (`lastWake`) goes to the person instead (`exhausted`, which the
 * person's answer moves).
 *
 * What wakes a Task is read from the app's own records only (the Task, its stops, its jobs, the stored backlog), never from
 * the Issue's or the PR's comments. A Task is left alone when a stop wakes it or the person is asked (`resumableDepends`,
 * a planned retry, `waitsOnPerson`, a question of the question tool), when the person ended its wait (止める), when a turn or a job of its own is running, or when its work is over (`stageWorkOpen`).
 */
import type { BacklogAction, BacklogItem, Job, StopRecord, Task } from "@switchboard/protocol";
import { afterTime } from "../../../scripts/parallel-guard.ts";
import type { Db } from "./db.ts";
import { AUTO_RESUME_HEAD, isAutomaticUserText } from "./evals.ts";
import { DIRECT_RETURNED_LABEL } from "./backlog-item.ts";
import { carryAnswerLine } from "./backlog-prompt.ts";
import { isUnblocked, isWaiting } from "./backlog-pick.ts";
import { readStoredBacklog, withStageTask } from "./backlog-stored.ts";
import { decisionIssueWaits, jobLine, STOP_WAITS_MS, stateFromRecords, type WaitState } from "./depends-resume.ts";
import { allTasksClosed } from "./pbi-progress.ts";
import { storedBacklogOf } from "./task-overview.ts";
import { isWorking } from "./task-status.ts";
import { AFTER_KEY, openStops, resumableDepends, unansweredOpenStops, waitsOnPerson, WAIT_KEY, type StopReport } from "./stops.ts";
import { plannedRetry } from "./stop-retry.ts";
import { ResumeSupersededError } from "./tasks/state.ts";
import { WAIT_STOPPED_ACTION } from "./waits.ts";
import type { TaskManager } from "./tasks/manager.ts";

/** The `op` of the stop written when a woken Task stops again: the person's to answer. */
export const STALLED_RESUME_OP = "stalled-resume";
/** The start of the turn a stalled Task is woken with: a message the daemon sends (the person's text does not begin with it). */
export const STALLED_RESUME_HEAD = `${AUTO_RESUME_HEAD} 待ちの記録が無いまま止まっています。`;
/** The status line a Task gets once a stalled turn was sent to it. */
export const STALLED_RESUME_MARK = "止まったままなので状況を添えて起こした";

/** How many of a Task's jobs the turn names when none ended since its last turn started. */
const JOBS_SHOWN = 3;

/**
 * The turn a stalled Task is woken with: what is open for its work (the stage Issue's children and their PRs, the Task's
 * jobs), and why its last turn's report could not be read when that is so.
 */
export function stalledResumePrompt(situation: string[]): string {
  return `${STALLED_RESUME_HEAD} 状況を読み直し、続けるか、待つなら停止の報告をし直してください。利用者の答えが要るなら判断待ちで止まってください。${situation.length ? `\n\n${situation.join("\n")}` : ""}\n\n結果を読んでから続けてください。`;
}

/**
 * The stop a second stall is written as: it waits for the person, and nothing else is written for the Task. A new id for
 * each woken turn (`turnAt`, when it came): under one id a later stall would carry the answer given to the earlier one.
 */
export const stalledStop = (turnAt: number): StopReport => ({
  id: `${STALLED_RESUME_OP}/${turnAt}`,
  op: STALLED_RESUME_OP,
  target: "",
  reason: "unknown",
  evidence: "止まったままなので状況を添えて 1 回起こしたが、起こした続きも待ちを記録せずに止まった（起こしても待ちが決まらなかった）",
  safety: "read-only",
  conditions: [],
  actions: [],
  state: "exhausted",
});

type Deps = { db: Db; tasks: Pick<TaskManager, "send" | "record" | "recordStop">; now: number; settings: { stalledResume: boolean } };

/** The Backlog of one workspace, read once per sweep: its Issue states, when its Issues and PRs closed (ms), and the stored items (when read). */
type WorkspaceRead = { stateOf: (n: number) => WaitState; closedAt: Map<number, number>; items: BacklogItem[] | null; fetchedAt: number | null };

/** One sweep at a time: a sweep that starts while another still awaits a send returns nothing (no Task is sent to twice). */
let sweeping = false;

/**
 * Wakes the stalled Tasks of this machine (changed in the last week): one turn each, or the person's question on a second
 * stall. Returns the Tasks it sent a turn to. Does nothing while `stalledResume` is off.
 */
export async function wakeStalledTasks(deps: Deps): Promise<string[]> {
  if (!deps.settings.stalledResume || sweeping) return [];
  sweeping = true;
  try {
    const { db, tasks, now } = deps;
    const reads = new Map<string, WorkspaceRead>();
    const readOf = (workspaceId: string | null): WorkspaceRead => {
      const key = workspaceId ?? "";
      let r = reads.get(key);
      if (!r) {
        const source = workspaceId === null ? null : db.getWorkspaceBacklogSource(workspaceId);
        const stored = source ? db.listBacklogRecords(source) : [];
        const stateOf = source ? stateFromRecords(stored, source.project) : (): WaitState => "unknown";
        const closedAt = new Map<number, number>();
        for (const s of stored) if ((s.objectKind === "issue" || s.objectKind === "pull-request") && s.remote?.closedAt) closedAt.set(s.remote.number, Date.parse(s.remote.closedAt));
        r = { stateOf, closedAt, items: null, fetchedAt: null };
        reads.set(key, r);
      }
      return r;
    };
    const sent: string[] = [];
    for (const { id } of db.listTasksUpdatedSince(now - STOP_WAITS_MS)) {
      // read again for each Task: the turns sent before it may have moved it
      const task = db.getTask(id);
      if (!task) continue;
      const verdict = decide(db, task, now, readOf);
      if (verdict === null) continue;
      if (verdict !== "wake") {
        const r = tasks.recordStop(task.id, stalledStop(verdict.gaveUp));
        if (!r.ok) console.error(`[stalled] ${task.id}: the second stall was not recorded: ${r.why}`);
        continue;
      }
      const situation = situationOf(db, task);
      try {
        await tasks.send(task.id, stalledResumePrompt(situation), { daemon: true });
      } catch (e) {
        // someone else's turn came first (a reply, a planned resume): it goes on without this one
        if (e instanceof ResumeSupersededError) continue;
        console.error(`[stalled] ${task.id}: the turn was not sent: ${String((e as Error)?.message ?? e).slice(0, 150)}`);
        continue;
      }
      // recorded once the turn was sent: a send that failed leaves no line saying it went on
      tasks.record(task.id, { t: "status", text: STALLED_RESUME_MARK });
      sent.push(task.id);
    }
    return sent;
  } finally {
    sweeping = false;
  }
}

/**
 * Whether a stop of these moves the Task: one that wakes it (a wait the app resumes, a retry planned; a `retrying` stop
 * whose continuation was sent, or superseded, has nothing planned any more), or one that asks the person, in the
 * conversation or on an Issue whose answer the app reads.
 */
function moved(records: StopRecord[]): boolean {
  if (openStops(records).some((r) => plannedRetry(r) !== null || resumableDepends(r))) return true;
  const unanswered = unansweredOpenStops(records);
  return unanswered.some(waitsOnPerson) || decisionIssueWaits(unanswered).length > 0;
}

/** What a stop waits on, to tell the same wait named again: its unmet conditions (a date with its time), or its id when it has none. */
const waitKeys = (r: StopRecord): string[] => {
  const keys = r.conditions.filter((c) => !c.met).map((c) => (c.key === AFTER_KEY ? `${AFTER_KEY}:${c.value}` : c.key));
  return keys.length ? keys : [r.id];
};

/**
 * The newest woken turn since the person last wrote (`wokenAt`), and whether the Task decided a wait after it (`decided`);
 * null = not woken since. The turns the daemon sent after it (a job's result, a cut turn continued) belong to it. A wait
 * is decided when a turn ended with it standing, it was not waited on before that wake, and it was not over already: an
 * Issue, a PR or a job closed before the wake, a date passed when it was reported. What closed without a time stored (a
 * Task whose Status moved, a promotion) counts once, and not when it is named again.
 */
function lastWake(db: Db, task: Task, closedAt: Map<number, number>): { wokenAt: number; decided: boolean } | null {
  const log = db.turnLog(task.id);
  const said = (from: (text: string) => boolean) => log.reduce((at, e, i) => (e.ev.t === "message.delta" && from(e.ev.text) ? i : at), -1);
  const person = said((text) => !isAutomaticUserText(text));
  const wake = said((text) => text.startsWith(STALLED_RESUME_HEAD));
  if (wake <= person) return null;
  const wokenAt = log[wake]!.ts;
  const before = new Set(log.slice(person + 1, wake).flatMap((e) => (e.ev.t === "stop.record" && moved([e.ev.stop]) ? waitKeys(e.ev.stop) : [])));
  const over = (r: StopRecord, key: string): boolean => {
    const m = WAIT_KEY.exec(key);
    if (m) return ((m[1] === "job" ? db.getJob(Number(m[2]))?.endedAt : closedAt.get(Number(m[2]))) ?? Infinity) < wokenAt;
    return key.startsWith(`${AFTER_KEY}:`) && afterTime(key.slice(AFTER_KEY.length + 1)) <= r.at;
  };
  const standing = new Map<string, StopRecord>();
  for (const { ev } of log.slice(wake + 1)) {
    if (ev.t === "stop.record") standing.set(ev.stop.id, ev.stop);
    else if (ev.t === "session.end" && [...standing.values()].some((r) => moved([r]) && waitKeys(r).some((k) => !before.has(k) && !over(r, k)))) return { wokenAt, decided: true };
  }
  return { wokenAt, decided: false };
}

/**
 * Whether a Task is woken now: "wake" (one turn), `gaveUp` (woken at that time, and it decided no wait since: the person is asked), or null
 * (left alone). Reads only the records; the caller sends right after, with no await between.
 */
function decide(db: Db, task: Task, now: number, readOf: (ws: string | null) => WorkspaceRead): "wake" | { gaveUp: number } | null {
  if (task.status !== "done" || task.archivedAt !== null || task.reviewedAt !== null || !task.runnerSessionId) return null;
  if (task.resumeAt !== null || task.queuedAt !== null || task.machine) return null;
  if (task.executionMode === "cloud" || task.shadowOf !== null) return null;
  if (isWorking(task, "dedupe")) return null;
  const jobs = db.jobsOfTask(task.id, now - STOP_WAITS_MS);
  if (jobs.some((j) => j.status === "running")) return null;
  const records = db.listStopRecords([task.id]);
  if (moved(records)) return null;
  // a question of the question tool waits for the person with or without a stop report beside it
  if (db.lastTurnQuestions(task.id)?.questions.length) return null;
  const last = db.lastUserMessage(task.id);
  // the person ended a wait of it (止める) since its last turn started: it stays stopped until they write to it
  if (records.some((r) => r.actions.some((a) => a.what.startsWith(WAIT_STOPPED_ACTION) && a.at >= (last?.ts ?? 0)))) return null;
  if (!workOpen(db, task, jobs, readOf)) return null;
  const woken = lastWake(db, task, readOf(task.workspaceId).closedAt);
  return woken === null || woken.decided ? "wake" : { gaveUp: woken.wokenAt };
}

/**
 * Whether the work of a stopped Task is still open. A stage Task: its Issue is open, it is the Issue's latest stage Task,
 * and the stored item says its stage's work is not done (`stageWorkOpen`). Any other Task: one of its jobs asked for a PR
 * that is not closed (a job with no PR, and a closed PR, are finished; a PR not read is open).
 */
function workOpen(db: Db, task: Task, jobs: Job[], readOf: (ws: string | null) => WorkspaceRead): boolean {
  const read = readOf(task.workspaceId);
  if (task.stage && task.workspaceId) {
    const { issue, action } = task.stage;
    if (read.stateOf(issue) === "closed" || db.lastStageTask(task.workspaceId, issue)?.id !== task.id) return false;
    // the stored Backlog is read once per workspace in the sweep, and only for a stage Task that got this far
    if (read.items === null) {
      const ws = db.getWorkspace(task.workspaceId);
      if (!ws) return false;
      const stored = readStoredBacklog(db, ws);
      read.items = stored.items;
      read.fetchedAt = stored.fetchedAt;
    }
    // not stored: what is open cannot be told, so nothing is sent
    if (read.fetchedAt === null) return false;
    const item = read.items.find((i) => i.number === issue) ?? null;
    return stageWorkOpen(db, task.id, action, item);
  }
  const prs = jobs.filter((j) => j.pr !== 0);
  return prs.some((j) => read.stateOf(j.pr) !== "closed");
}

/**
 * Whether a stage's work is still open for the item it runs on (null = the item is not stored, so nothing is open to
 * wake for). A waiting item (a question, a wait on another Issue or a date, one that the next stage will take up) is
 * left to what wakes it; otherwise the stage's own end decides.
 */
function stageWorkOpen(db: Db, taskId: string, action: BacklogAction, item: BacklogItem | null): boolean {
  if (item !== null && (item.stage === "needs-decision" || isWaiting(item) || isUnblocked(withStageTask(db, item)))) return false;
  switch (action) {
    case "to-pbi":
      // the request's PBI is made: the request is no longer in the `request` stage. One with PBIs is open again for the Task
      // told to carry out an answer (its prompt has `carryAnswerLine`), until a `## 結果` follows the answer (`answeredAt`)
      return item !== null && (item.stage === "request" || (item.stage === "derived" && item.answeredAt !== null && db.turnLog(taskId).some((e) => e.ev.t === "message.delta" && e.ev.text.includes(carryAnswerLine(item)))));
    case "to-tasks":
      return item !== null && item.stage === "needs-tasks";
    case "complete":
    case "close":
      // every child is closed: what is left is a check after the merge, the person's, or the closing itself
      return item !== null && (item.tasks === null || !allTasksClosed(item.tasks));
    case "check":
      // a status check only reads and reports: its turn's end is its end
      return false;
    case "direct":
      // PBIs took the request's work over: it is no longer in the `request` stage
      return item !== null && item.stage === "request" && !item.labels.includes(DIRECT_RETURNED_LABEL);
    default: {
      const never: never = action;
      return never;
    }
  }
}

/**
 * The state a woken turn says: the stage Issue's and its children's (with their PRs), the Task's jobs since its last turn
 * started (or the newest few), and why its last turn's report could not be read when that is the reason.
 */
function situationOf(db: Db, task: Task): string[] {
  const lines: string[] = [];
  const turnStart = db.lastUserMessage(task.id)?.ts ?? 0;
  if (task.stage && task.workspaceId) {
    const b = storedBacklogOf(db, task, []);
    if (b) {
      lines.push(`工程の Issue #${b.number}（${b.kind}）: 受け入れ条件のうち未了 ${b.criteria.filter((c) => !c.checked).length} 件`);
      for (const c of b.children) lines.push(`子 Task #${c.number}: ${c.closed ? "閉じている" : "開いている"}${c.pulls.map((p) => `、PR #${p.number} ${p.state}`).join("")}`);
    }
  }
  const jobs = db.jobsOfTask(task.id, 0);
  const since = jobs.filter((j) => (j.endedAt ?? Infinity) >= turnStart);
  for (const j of since.length ? since : jobs.slice(-JOBS_SHOWN)) lines.push(j.status === "running" ? `job#${j.id} ${j.kind} は実行中です` : jobLine(j));
  const unread = db.stopUnread(task.id);
  if (unread && unread.at >= turnStart) lines.push(`停止の報告を読めませんでした（${unread.why}）`);
  return lines;
}

