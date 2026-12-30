/**
 * The records behind what the conductor watches (conductor-watch.ts). The part that takes a read of the backlog is made
 * at the look for nudges, from its own read, and kept in memory; the rest is read at each request. No turn is started.
 */
import type { Ask, Backlog, ConductorWatch } from "@switchboard/protocol";
import { dueSoonOf } from "../backlog-pick.ts";
import { readQueue } from "../backlog-queue.ts";
import { failedEnd, keptOf, watchOf, type WatchInput } from "../conductor-watch.ts";
import { openStops, stuckSchedule } from "../stops.ts";
import { TERMINAL } from "../task-status.ts";
import type { ServerContext } from "./context.ts";
import { returnOf } from "./conductor-returns.ts";

/** A Task asked for through the conductor stays listed this long after it is over. */
const ASKED_KEPT_MS = 24 * 3600 * 1000;
/** A schedule's failures in a row are counted over this many of its newest Tasks. */
const STREAK_TASKS = 30;

/** `at`: when `asks` and `backlog` were read. */
export function refreshWatch(sc: Pick<ServerContext, "db" | "settings" | "queueRunningIn" | "decidedRunner" | "usageHeld" | "leftLines" | "watch">, asks: Ask[], backlog: Backlog, at: number): void {
  const queue = readQueue(sc.db);
  const dueSoon = new Map<string, ReadonlySet<number>>();
  const kept = keptOf({
    queue,
    items: backlog.items,
    asks,
    nameOf: (id) => sc.db.getWorkspace(id)?.name ?? id,
    taskOf: (id) => sc.db.getTask(id),
    flowLimit: sc.settings().quotaAndResume.flowLimit,
    runningIn: (id) => sc.queueRunningIn(queue, id),
    dueSoon: (id) => dueSoon.get(id) ?? dueSoon.set(id, dueSoonOf(sc.db.getWorkspace(id)?.path ?? "")).get(id)!,
    held: (action) => !sc.decidedRunner(action) || !!sc.usageHeld(action),
    leftLines: sc.leftLines,
  });
  sc.watch = { at, ...kept };
}

/** The failed Tasks in a row from the head of `ids` (a schedule's, newest first), counted up to `most`. */
export function failedRun(db: ServerContext["db"], ids: string[], most = Infinity): number {
  let n = 0;
  for (const id of ids) {
    const t = n < most ? db.getTask(id) : null;
    if (!t || !failedEnd(t)) break;
    n++;
  }
  return n;
}

const schedulesNow = (sc: Pick<ServerContext, "db">): WatchInput["schedules"] =>
  sc.db.listSchedules().filter((s) => s.enabled).map((schedule) => {
    const last = schedule.lastTaskId ? sc.db.getTask(schedule.lastTaskId) : null;
    let streak = 0;
    if (last && failedEnd(last)) {
      const ids = sc.db.recentScheduleTaskIds(schedule.id, STREAK_TASKS);
      streak = failedRun(sc.db, ids.slice(Math.max(ids.indexOf(last.id), 0)));
    }
    return { schedule, last, streak, stuck: stuckSchedule(sc.db, schedule) };
  });

/** The Tasks of the conductor's operations that are not over (by the rule its results are told with) or are just over. */
function askedNow(sc: Pick<ServerContext, "db">, now: number): WatchInput["asked"] {
  const conductor = sc.db.conductorTask();
  if (!conductor) return [];
  return sc.db.conductResultTasks(conductor.id).flatMap((id) => {
    const task = sc.db.getTask(id);
    if (!task || task.id === conductor.id) return [];
    // most are long over: told so from the row and its stops alone
    if (task.updatedAt < now - ASKED_KEPT_MS && TERMINAL.has(task.status) && task.resumeAt === null && task.queuedAt === null && !openStops(sc.db.listStopRecords([id])).length) return [];
    const over = returnOf(sc.db, task, 0, now);
    return over && over.endedAt < now - ASKED_KEPT_MS ? [] : [{ task, ended: !!over }];
  });
}

/** The kept part with the rest as of now. Before the first look the kept part is empty and `at` null: nothing is waited for. */
export function watchNow(sc: Pick<ServerContext, "db" | "watch">, now = Date.now()): ConductorWatch {
  const empty = () => {
    const queue = readQueue(sc.db);
    return { at: null, queue: { enabled: queue.enabled, stalledSince: queue.stall?.since ?? null, workspaces: [] }, stalled: { count: 0, tasks: [] } };
  };
  const { at, ...kept } = sc.watch ?? empty();
  return watchOf({ at, kept, working: sc.db.listWorkingTasks("display"), schedules: schedulesNow(sc), asked: askedNow(sc, now) });
}
