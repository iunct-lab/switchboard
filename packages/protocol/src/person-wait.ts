import type { StopReasonCode } from "./events.ts";
import type { TaskStatus } from "./model/shared.ts";
import { overWaits, type Task, type TaskStopMark } from "./model/task.ts";

/** Statuses where the Task is at work or not started, so it waits on no one. `waiting` (an open approval) is not here. */
const AT_WORK: ReadonlySet<TaskStatus> = new Set(["running", "background", "idle"]);

/** Whether a Task waits on the person: needs them, failed, not judged yet, only waits on something else, or nothing. */
export type PersonWait = "needs" | "failed" | "unjudged" | "waits" | "none";

/** Stop reasons that wait for the person's decision or operation. `unknown` is here on purpose: not knowing is not a reason to hide it. */
export const HUMAN_STOP_REASONS: ReadonlySet<StopReasonCode> = new Set(["decision", "auth", "permission", "input", "disk-full", "unknown"]);

/**
 * The one rule for "is this Task waiting on the person", called by every place that shows or acts on it. Reviewed (確認済み)
 * or working > approval open > the outcome. The outcome is written from the stop records when they are recorded (the
 * stops' own signal), so no stop is read here: `needs_action` needs the person, `waits` waits on something else.
 */
export function personWait(t: Pick<Task, "status" | "reviewedAt" | "outcome">): PersonWait {
  if (t.reviewedAt !== null || AT_WORK.has(t.status)) return "none";
  if (t.status === "waiting") return "needs";
  switch (t.outcome) {
    case "needs_action": return "needs";
    case "failed": return "failed";
    case "unknown": return "unjudged";
    case "waits": return "waits";
    default: return "none";
  }
}

/** Statuses of a Task that is at work now: the turn runs, or a background process is left. */
const RUNNING: ReadonlySet<TaskStatus> = new Set(["running", "background"]);

/** The four states a list shows a Task in: the person's to act on, running, on hold for something else, ended. */
export type TaskLane = "needs" | "active" | "waits" | "ended";

/**
 * Why a Task whose outcome is `waits` is the person's to look at after all: a wait of it is past its limit (`over`), or
 * its newest stop is still open though every condition it waits on is met (`met`): nothing resumed it, or a wait of it is
 * longer than usual for its kind (`slow`, from the mark's `usual`: past `slowAt`, and the person did not answer 待ち続ける
 * to it after that).
 */
export type WaitHeld = { kind: "over" } | { kind: "met" } | { kind: "slow"; key: string } | { kind: "idle-other"; key: string } | { kind: "lost"; key: string };

/** The other Task a wait is on (the owner of a PR / an Issue it waits for), as the caller holds it: what `taskLane` reads and when its status last changed. */
export type WaitPeer = Parameters<typeof taskLane>[0] & Pick<Task, "statusAt">;
/** Whether a Task may be the other side of a wait: not archived. */
export const isPeer = (t: Partial<Pick<Task, "archivedAt">>): boolean => t.archivedAt == null;
/** How a caller finds a Task by id from the Tasks it already holds; undefined = it holds none by that id. */
export type WaitPeers = (taskId: string) => WaitPeer | undefined;

/**
 * A `WaitPeers` over the Tasks a screen or a read already holds. An archived Task is none: the screens hold archived Tasks
 * only once the rail shows them, so core leaves them out too (`isPeer`) and both read the same lane.
 */
export const peersOf = (tasks: readonly (WaitPeer & Pick<Task, "id"> & Partial<Pick<Task, "archivedAt">>)[]): WaitPeers => {
  const byId = new Map(tasks.filter(isPeer).map((t) => [t.id, t]));
  return (id) => byId.get(id);
};

/**
 * Whether the Task's wait record `waitKey` is the wait on the stop condition `conditionKey`: the same key (a job, a PR, an
 * Issue), the condition under its stop (`<stop id>:<key>`), or a date with its value (`after:<value>`).
 */
export const waitNamesCondition = (waitKey: string, conditionKey: string): boolean => waitKey === conditionKey || waitKey.endsWith(`:${conditionKey}`) || waitKey.startsWith(`${conditionKey}:`);

/**
 * Whether a `waits` Task still holds something the person is asked about, so its lane is 要対応 and not 待機中. A wait past
 * its limit is asked as a question (core's asks) once nothing ends it by itself; a hook wait past its limit is asked as
 * 応答なし at the wait watch's next look, not as a wait, so it does not count. `mark` is the Task's stop mark: its stop
 * still waiting with at least one condition and all of them met is a wait that ended and went on to nothing (`met`).
 * A wait past its limit is read first, so one Task is asked about one of the two. Then, in this order, one that is not
 * going as it should: longer than usual (`slow`), a job that failed or has waited in the queue half the limit, or whose
 * owner Task is stopped (`idle-other`; `peers` finds that Task, and a caller that passes none never reads this one),
 * and a background run lost with a daemon restart (`lost`). Each is null once the person answered 待ち続ける to it.
 */
export function waitHeld(t: Pick<Task, "waits">, mark: Pick<TaskStopMark, "state" | "conditions" | "usual" | "jobs" | "lostSince"> | undefined, now: number, peers?: WaitPeers): WaitHeld | null {
  if (overWaits(t, now).some((w) => w.kind !== "hook")) return { kind: "over" };
  if (mark === undefined || mark.state !== "waiting") return null;
  if (mark.conditions.length > 0 && mark.conditions.every((c) => c.met)) return { kind: "met" };
  // only a wait the Task still has a record of is asked about (core's question is built from `Task.waits`; a Task a later
  // stage one took over has none): without it there would be nothing to answer
  const waited = (key: string) => !!t.waits?.some((w) => waitNamesCondition(w.key, key));
  const unmet = (key: string) => mark.conditions.some((c) => c.key === key && !c.met) && waited(key);
  const slow = mark.usual?.find((u) => now >= slowDue(u) && unmet(u.key));
  if (slow) return { kind: "slow", key: slow.key };
  const job = mark.jobs?.find((j) => j.state !== "running" && now >= j.oddAt && (j.keptAt ?? 0) < j.oddAt && unmet(j.key));
  if (job) return { kind: "idle-other", key: job.key };
  const stopped = mark.conditions.find((c) => {
    const peer = !c.met && c.owner?.taskId && waited(c.key) ? peers?.(c.owner.taskId) : undefined;
    return peer !== undefined && ["needs", "ended"].includes(taskLane(peer)) && (c.keptAt ?? 0) < peer.statusAt;
  });
  if (stopped) return { kind: "idle-other", key: stopped.key };
  const first = mark.conditions.find((c) => !c.met && waited(c.key));
  return mark.lostSince != null && first ? { kind: "lost", key: first.key } : null;
}

/**
 * When a wait longer than usual is the person's: at `slowAt`, or — after they answered 待ち続ける to it (`keptAt`, after the
 * wait began) — once as long again has passed from that answer, so a moving 90th percentile does not bring a kept wait back
 * at once. The question's id names the Task's wait record's start (its stop's opening or the last 待ち続ける), not this time,
 * so it stays while the time moves and is new when the stop comes back.
 */
export const slowDue = (u: { since?: number; slowAt: number; keptAt?: number }): number => {
  const kept = u.keptAt ?? 0;
  return u.since !== undefined && kept >= u.since ? Math.max(u.slowAt, kept + (u.slowAt - u.since)) : kept >= u.slowAt ? Infinity : u.slowAt;
};

/**
 * The one lane a Task is shown in, decided top-down: working > an open approval > a run slot or a resume/start time
 * pending > reviewed > aborted or not started > the outcome (`needs_action` / `failed` need the person, `waits` is on hold,
 * `finished` / `unknown` have ended). Unlike `personWait`, which core reads to claim and settle Tasks, this is the screen's
 * classification: a Task not judged yet is ended, and a Task with a resume time is still active. A caller that passes
 * `now` (and the Task's stop `mark`, undefined when it has none) also moves a `waits` Task whose wait is held (`waitHeld`, with `peers`)
 * to `needs`; one that passes no `now` gets the lane without it.
 */
export function taskLane(t: Pick<Task, "status" | "reviewedAt" | "outcome" | "queuedAt" | "resumeAt"> & Partial<Pick<Task, "waits">>, mark?: Pick<TaskStopMark, "state" | "conditions" | "usual" | "jobs" | "lostSince">, now?: number, peers?: WaitPeers): TaskLane {
  if (RUNNING.has(t.status)) return "active";
  if (t.status === "waiting") return "needs";
  if (t.queuedAt !== null || t.resumeAt !== null) return "active";
  if (t.reviewedAt !== null) return "ended";
  if (t.status === "aborted" || t.status === "idle") return "ended";
  switch (t.outcome) {
    case "needs_action":
    case "failed": return "needs";
    case "waits": return now !== undefined && waitHeld(t, mark, now, peers) !== null ? "needs" : "waits";
    default: return "ended";
  }
}
