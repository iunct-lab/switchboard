import { describe, expect, test } from "bun:test";
import type { Task } from "./model/task.ts";
import { TaskOutcome, TaskStatus } from "./model/shared.ts";
import { personWait, taskLane, type PersonWait, type TaskLane } from "./person-wait.ts";

type T = Pick<Task, "status" | "reviewedAt" | "outcome">;
const t = (status: T["status"], outcome: T["outcome"], reviewedAt: number | null = null): T => ({ status, outcome, reviewedAt });

const rows: Array<[string, T, PersonWait]> = [
  ["reviewed beats everything", t("waiting", "needs_action", 5), "none"],
  ["running", t("running", "needs_action"), "none"],
  ["background", t("background", "failed"), "none"],
  ["idle", t("idle", "unknown"), "none"],
  ["approval open", t("waiting", "finished"), "needs"],
  ["approval open beats a failed outcome", t("waiting", "failed"), "needs"],
  ["failed", t("error", "failed"), "failed"],
  ["needs_action", t("done", "needs_action"), "needs"],
  ["unknown", t("done", "unknown"), "unjudged"],
  ["waits: only waits on something else", t("done", "waits"), "waits"],
  ["finished", t("done", "finished"), "none"],
];

describe("personWait", () => {
  for (const [name, task, want] of rows) test(name, () => expect(personWait(task)).toBe(want));
});

type L = Pick<Task, "status" | "reviewedAt" | "outcome" | "queuedAt" | "resumeAt">;
const lane = (status: L["status"], outcome: L["outcome"], reviewed: boolean, at: Partial<Pick<L, "queuedAt" | "resumeAt">> = {}): L => ({ status, outcome, reviewedAt: reviewed ? 5 : null, queuedAt: null, resumeAt: null, ...at });

type Row = Record<TaskOutcome, TaskLane>;
const same = (l: TaskLane): Row => ({ finished: l, needs_action: l, waits: l, failed: l, unknown: l });
const byOutcome: Row = { finished: "ended", needs_action: "needs", waits: "waits", failed: "needs", unknown: "ended" };

/** The expected lane of every status x reviewed x outcome (7 x 2 x 5 = 70), with no run slot and no resume time. */
const TABLE: Record<TaskStatus, { open: Row; reviewed: Row }> = {
  idle: { open: same("ended"), reviewed: same("ended") },
  running: { open: same("active"), reviewed: same("active") },
  waiting: { open: same("needs"), reviewed: same("needs") },
  background: { open: same("active"), reviewed: same("active") },
  done: { open: byOutcome, reviewed: same("ended") },
  error: { open: byOutcome, reviewed: same("ended") },
  aborted: { open: same("ended"), reviewed: same("ended") },
};

describe("taskLane", () => {
  for (const status of TaskStatus.options) {
    for (const outcome of TaskOutcome.options) {
      for (const reviewed of [false, true]) {
        test(`${status} / ${outcome} / ${reviewed ? "reviewed" : "not reviewed"}`, () => {
          const got = taskLane(lane(status, outcome, reviewed));
          expect(["needs", "active", "waits", "ended"]).toContain(got);
          expect(got).toBe(TABLE[status][reviewed ? "reviewed" : "open"][outcome]);
        });
      }
    }
  }

  test("the table covers 70 combinations", () => expect(TaskStatus.options.length * TaskOutcome.options.length * 2).toBe(70));

  test("a run slot or a resume time keeps an idle, done (waits) or reviewed Task active", () => {
    expect(taskLane(lane("idle", "unknown", false, { queuedAt: 1 }))).toBe("active");
    expect(taskLane(lane("idle", "unknown", false, { resumeAt: 1 }))).toBe("active");
    expect(taskLane(lane("done", "waits", false, { resumeAt: 1 }))).toBe("active");
    expect(taskLane(lane("done", "finished", true, { queuedAt: 1 }))).toBe("active");
  });

  test("an open approval stays needs when a resume time is also set", () => {
    expect(taskLane(lane("waiting", "finished", false, { resumeAt: 1 }))).toBe("needs");
  });
});
