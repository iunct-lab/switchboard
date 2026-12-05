import type { StopReasonCode } from "./events.ts";
import type { TaskStatus } from "./model/shared.ts";
import type { Task } from "./model/task.ts";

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
 * The one lane a Task is shown in, decided top-down: working > an open approval > a run slot or a resume/start time
 * pending > reviewed > aborted or not started > the outcome (`needs_action` / `failed` need the person, `waits` is on hold,
 * `finished` / `unknown` have ended). Unlike `personWait`, which core reads to claim and settle Tasks, this is the screen's
 * classification: a Task not judged yet is ended, and a Task with a resume time is still active.
 */
export function taskLane(t: Pick<Task, "status" | "reviewedAt" | "outcome" | "queuedAt" | "resumeAt">): TaskLane {
  if (RUNNING.has(t.status)) return "active";
  if (t.status === "waiting") return "needs";
  if (t.queuedAt !== null || t.resumeAt !== null) return "active";
  if (t.reviewedAt !== null) return "ended";
  if (t.status === "aborted" || t.status === "idle") return "ended";
  switch (t.outcome) {
    case "needs_action":
    case "failed": return "needs";
    case "waits": return "waits";
    default: return "ended";
  }
}
