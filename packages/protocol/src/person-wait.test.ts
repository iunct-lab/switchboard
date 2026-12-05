import { describe, expect, test } from "bun:test";
import type { Task } from "./model/task.ts";
import { TaskOutcome, TaskStatus } from "./model/shared.ts";
import type { WaitRecord } from "./model/waits.ts";
import { peersOf, personWait, taskLane, waitHeld, type PersonWait, type TaskLane, type WaitPeer } from "./person-wait.ts";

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

const wait = (kind: WaitRecord["kind"], until: number): WaitRecord => ({ kind, key: `${kind}:k`, label: kind, since: 0, until });
const NOW = 1000;

describe("waitHeld and taskLane with a time", () => {
  test("a wait past its limit is held (over); within it, or none, is not", () => {
    expect(waitHeld({ waits: [wait("depends", NOW - 1)] }, undefined, NOW)).toEqual({ kind: "over" });
    expect(waitHeld({ waits: [wait("depends", NOW)] }, undefined, NOW)).toEqual({ kind: "over" });
    expect(waitHeld({ waits: [wait("depends", NOW + 1)] }, undefined, NOW)).toBeNull();
    expect(waitHeld({ waits: [] }, undefined, NOW)).toBeNull();
    expect(waitHeld({}, undefined, NOW)).toBeNull();
  });

  test("a hook wait past its limit and the person's own wait are not held (asked elsewhere)", () => {
    expect(waitHeld({ waits: [wait("hook", NOW - 1)] }, undefined, NOW)).toBeNull();
    expect(waitHeld({ waits: [wait("person", NOW - 1)] }, undefined, NOW)).toBeNull();
    expect(waitHeld({ waits: [wait("hook", NOW - 1), wait("job", NOW - 1)] }, undefined, NOW)).toEqual({ kind: "over" });
  });

  test("a waits Task with a held wait is needs once a time is passed; without a time, or within its limit, it stays waits", () => {
    const over = { ...lane("done", "waits", false), waits: [wait("depends", NOW - 1)] };
    const within = { ...lane("done", "waits", false), waits: [wait("depends", NOW + 1)] };
    expect(taskLane(over, undefined, NOW)).toBe("needs");
    expect(taskLane(over)).toBe("waits");
    expect(taskLane(within, undefined, NOW)).toBe("waits");
  });

  test("a held wait moves only a waits Task: others keep their lane", () => {
    const waits = [wait("depends", NOW - 1)];
    expect(taskLane({ ...lane("done", "finished", false), waits }, undefined, NOW)).toBe("ended");
    expect(taskLane({ ...lane("done", "waits", true), waits }, undefined, NOW)).toBe("ended");
    expect(taskLane({ ...lane("done", "waits", false, { resumeAt: 1 }), waits }, undefined, NOW)).toBe("active");
  });
});

describe("waitHeld: every condition of the open stop met", () => {
  const cond = (met: boolean, key = "issue#1") => ({ key, value: "open", met });
  const mark = (state: "waiting" | "retrying" | "resolved" | "exhausted", conditions: ReturnType<typeof cond>[]) => ({ state, conditions });

  test("a waiting stop whose conditions are all met is held (met)", () => {
    expect(waitHeld({ waits: [] }, mark("waiting", [cond(true), cond(true, "pr#2")]), NOW)).toEqual({ kind: "met" });
  });

  test("one unmet condition, no condition, or a stop that is not waiting is not held", () => {
    expect(waitHeld({ waits: [] }, mark("waiting", [cond(true), cond(false, "pr#2")]), NOW)).toBeNull();
    expect(waitHeld({ waits: [] }, mark("waiting", []), NOW)).toBeNull();
    expect(waitHeld({ waits: [] }, mark("resolved", [cond(true)]), NOW)).toBeNull();
    expect(waitHeld({ waits: [] }, mark("retrying", [cond(true)]), NOW)).toBeNull();
    expect(waitHeld({ waits: [] }, undefined, NOW)).toBeNull();
  });

  test("a wait past its limit is read first: one Task is held for one reason", () => {
    expect(waitHeld({ waits: [wait("depends", NOW - 1)] }, mark("waiting", [cond(true)]), NOW)).toEqual({ kind: "over" });
  });

  test("a waits Task with its conditions met is needs once a mark and a time are passed", () => {
    const task = lane("done", "waits", false);
    expect(taskLane(task, mark("waiting", [cond(true)]), NOW)).toBe("needs");
    expect(taskLane(task, mark("waiting", [cond(true)]))).toBe("waits");
    expect(taskLane(task, mark("waiting", [cond(false)]), NOW)).toBe("waits");
    expect(taskLane(lane("done", "finished", false), mark("waiting", [cond(true)]), NOW)).toBe("ended");
  });
});

describe("waitHeld: a wait longer than usual for its kind", () => {
  const usual = (slowAt: number, keptAt?: number, since?: number) => ({ key: "job#3", medianMs: 60_000, slowAt, n: 30, ...(keptAt === undefined ? {} : { keptAt }), ...(since === undefined ? {} : { since }) });
  const mark = (usualOf: ReturnType<typeof usual>[], met = false, state: "waiting" | "resolved" = "waiting") => ({ state, conditions: [{ key: "job#3", value: "open", met }], usual: usualOf });
  /** The Task still waits on the job (its wait record names the condition). */
  const on = { waits: [{ ...wait("depends", NOW + 1e9), key: "depends:job#3" }] };

  test("held (slow) from slowAt on, naming the wait's condition key; before it, with no usual, or once the Task no longer waits on it, not", () => {
    expect(waitHeld(on, mark([usual(NOW)]), NOW)).toEqual({ kind: "slow", key: "job#3" });
    expect(waitHeld(on, mark([usual(NOW + 1)]), NOW)).toBeNull();
    expect(waitHeld(on, mark([]), NOW)).toBeNull();
    expect(waitHeld(on, { state: "waiting", conditions: [{ key: "job#3", value: "open", met: false }] }, NOW)).toBeNull();
    expect(waitHeld({ waits: [] }, mark([usual(NOW)]), NOW)).toBeNull();
  });

  test("the person's 待ち続ける holds it as long again as the wait had run to slowAt; without a start, one after slowAt holds it; one before does not", () => {
    // started at NOW-100, slow at NOW-10 (90 in): kept at NOW-5 holds until NOW+85
    expect(waitHeld(on, mark([usual(NOW - 10, NOW - 5, NOW - 100)]), NOW)).toBeNull();
    expect(waitHeld(on, mark([usual(NOW - 10, NOW - 5, NOW - 100)]), NOW + 85)).toEqual({ kind: "slow", key: "job#3" });
    expect(waitHeld(on, mark([usual(NOW - 10, NOW - 5)]), NOW + 1e6)).toBeNull();
    expect(waitHeld(on, mark([usual(NOW - 10, NOW - 10)]), NOW)).toBeNull();
    expect(waitHeld(on, mark([usual(NOW - 10, NOW - 20)]), NOW)).toEqual({ kind: "slow", key: "job#3" });
  });

  test("a met condition, a stop that is not waiting, and a wait past its limit read first", () => {
    expect(waitHeld(on, mark([usual(0)], true), NOW)).toEqual({ kind: "met" });
    expect(waitHeld(on, mark([usual(0)], false, "resolved"), NOW)).toBeNull();
    expect(waitHeld({ waits: [wait("depends", NOW - 1)] }, mark([usual(0)]), NOW)).toEqual({ kind: "over" });
  });

  test("a waits Task with a slow wait is needs once a mark and a time are passed", () => {
    const task = { ...lane("done", "waits", false), ...on };
    expect(taskLane(task, mark([usual(NOW - 1)]), NOW)).toBe("needs");
    expect(taskLane(task, mark([usual(NOW - 1)]))).toBe("waits");
    expect(taskLane(task, mark([usual(NOW + 1)]), NOW)).toBe("waits");
  });
});

describe("waitHeld: the other side does not move", () => {
  const owner = { pbi: { number: 40, title: "相手" }, taskId: "t_peer" };
  const peerTask = (status: WaitPeer["status"], outcome: WaitPeer["outcome"], statusAt = NOW - 100, reviewedAt: number | null = null): WaitPeer => ({ ...lane(status, outcome, false), reviewedAt, statusAt });
  const peers = (p: WaitPeer) => peersOf([{ ...p, id: "t_peer" }]);
  /** The Task's wait records for the conditions below (a PR under its stop, a job, a date). */
  const W = { waits: [{ ...wait("depends", NOW + 1e9), key: "tk/s1:pr#9" }, { ...wait("job", NOW + 1e9), key: "job#3" }, { ...wait("date", NOW + 1e9), key: "after:2026-12-20" }] };
  const onPr = (over: { keptAt?: number; met?: boolean; owner?: typeof owner | undefined } = {}) => ({ state: "waiting" as const, conditions: [{ key: "pr#9", value: "open", met: over.met ?? false, ...("owner" in over ? (over.owner ? { owner: over.owner } : {}) : { owner }), ...(over.keptAt === undefined ? {} : { keptAt: over.keptAt }) }] });

  test("a PR's owner Task that needs the person or has ended holds the wait (idle-other, naming the condition); one at work, still waiting itself, unknown, or with no Task does not", () => {
    for (const p of [peerTask("done", "needs_action"), peerTask("waiting", "unknown"), peerTask("error", "failed"), peerTask("done", "finished"), peerTask("aborted", "unknown")])
      expect(waitHeld(W, onPr(), NOW, peers(p))).toEqual({ kind: "idle-other", key: "pr#9" });
    for (const p of [peerTask("running", "unknown"), peerTask("background", "unknown"), peerTask("done", "waits")]) expect(waitHeld(W, onPr(), NOW, peers(p))).toBeNull();
    expect(waitHeld(W, onPr(), NOW, peersOf([]))).toBeNull();
    // an archived owner Task is no peer (the screens hold archived Tasks only once the rail shows them)
    expect(waitHeld(W, onPr(), NOW, peersOf([{ ...peerTask("done", "finished"), id: "t_peer", archivedAt: NOW - 1 }]))).toBeNull();
    // a Task with no record of the wait (a later stage Task took it over) is not held: there is nothing to answer
    expect(waitHeld({ waits: null }, onPr(), NOW, peers(peerTask("done", "finished")))).toBeNull();
    expect(waitHeld(W, onPr({ owner: undefined }), NOW, peers(peerTask("done", "finished")))).toBeNull();
    expect(waitHeld(W, onPr({ owner: { ...owner, taskId: null as never } }), NOW, peers(peerTask("done", "finished")))).toBeNull();
    // a caller that holds no Tasks never reads it; a met condition is not waited on
    expect(waitHeld(W, onPr(), NOW)).toBeNull();
    expect(taskLane({ ...lane("done", "waits", false), ...W }, onPr(), NOW, peers(peerTask("done", "finished")))).toBe("needs");
    expect(taskLane({ ...lane("done", "waits", false), ...W }, onPr(), NOW)).toBe("waits");
  });

  test("the person's 待ち続ける ends it until the other Task stopped again after it", () => {
    expect(waitHeld(W, onPr({ keptAt: NOW - 50 }), NOW, peers(peerTask("done", "finished", NOW - 100)))).toBeNull();
    expect(waitHeld(W, onPr({ keptAt: NOW - 150 }), NOW, peers(peerTask("done", "finished", NOW - 100)))).toEqual({ kind: "idle-other", key: "pr#9" });
  });

  const jobs = (j: Partial<{ state: "queued" | "running" | "failed"; oddAt: number; keptAt: number }> = {}) => ({ state: "waiting" as const, conditions: [{ key: "job#3", value: "open", met: false }], jobs: [{ key: "job#3", state: "failed" as const, since: NOW - 100, oddAt: NOW - 100, word: "見直し", ...j }] });

  test("a failed job, or one in the queue past oddAt, holds the wait; a running one, one not yet at oddAt, and one answered 待ち続ける after oddAt do not", () => {
    expect(waitHeld(W, jobs(), NOW)).toEqual({ kind: "idle-other", key: "job#3" });
    expect(waitHeld(W, jobs({ state: "queued", oddAt: NOW }), NOW)).toEqual({ kind: "idle-other", key: "job#3" });
    expect(waitHeld(W, jobs({ state: "queued", oddAt: NOW + 1 }), NOW)).toBeNull();
    expect(waitHeld(W, jobs({ state: "running" }), NOW)).toBeNull();
    expect(waitHeld(W, jobs({ keptAt: NOW - 50 }), NOW)).toBeNull();
    expect(waitHeld(W, jobs({ keptAt: NOW - 200 }), NOW)).toEqual({ kind: "idle-other", key: "job#3" });
    expect(waitHeld({ waits: [] }, jobs(), NOW)).toBeNull();
  });

  test("lostSince holds the wait (lost, naming its first unmet condition); null or absent does not; a slow wait is read before it", () => {
    const cond = [{ key: "pr#9", value: "open", met: true }, { key: "job#3", value: "open", met: false }];
    expect(waitHeld(W, { state: "waiting", conditions: cond, lostSince: NOW - 1 }, NOW)).toEqual({ kind: "lost", key: "job#3" });
    expect(waitHeld(W, { state: "waiting", conditions: cond, lostSince: null }, NOW)).toBeNull();
    expect(waitHeld(W, { state: "waiting", conditions: cond }, NOW)).toBeNull();
    // a date's wait record is `after:<value>`; a condition with no wait record is passed over
    expect(waitHeld(W, { state: "waiting", conditions: [{ key: "issue#7", value: "closed", met: false }, { key: "after", value: "2026-12-20", met: false }], lostSince: NOW - 1 }, NOW)).toEqual({ kind: "lost", key: "after" });
    expect(waitHeld({ waits: [] }, { state: "waiting", conditions: cond, lostSince: NOW - 1 }, NOW)).toBeNull();
    expect(waitHeld(W, { state: "waiting", conditions: cond, lostSince: NOW - 1, usual: [{ key: "job#3", medianMs: 1, slowAt: NOW - 1, n: 20 }] }, NOW)).toEqual({ kind: "slow", key: "job#3" });
  });
});
