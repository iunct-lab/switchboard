/**
 * What the conductor watches, from records already read: the screen's list and whatever else looks at the instance are
 * given the same `watchOf`. Nothing is read or written here.
 */
import { myTurnAsks, type Ask, type BacklogAction, type BacklogItem, type BacklogQueue, type ConductorWatch, type Schedule, type StopSummary, type Task, type WatchQueueWorkspace } from "@switchboard/protocol";
import { numbersOf } from "./backlog-queue.ts";
import { flowCounted, flowLimitOf, flowStopped, gateHeldIn, heldIn, notGateHeld, overlapIn, pickNext, type Picked } from "./backlog-pick.ts";
import { isOverlapLine, overlapLine } from "./backlog-overlap.ts";
import { canStartStoredBacklog } from "./backlog-stored.ts";
import { askKind, oneLine } from "./conductor-nudges.ts";
import { HELD_LINES, heldWhy } from "./server/helpers.ts";

/** A section lists this many; the rest are only counted. */
const ROWS = 20;
const shown = <T>(all: T[]) => all.slice(0, ROWS);

/** The part that comes of a read of the backlog and the questions, which takes too long to make at each request. */
export type KeptWatch = Pick<ConductorWatch, "queue" | "stalled">;

export interface KeptInput {
  queue: BacklogQueue;
  /** The stored backlog with its stage Tasks. */
  items: BacklogItem[];
  asks: Ask[];
  nameOf: (workspaceId: string) => string;
  taskOf: (id: string) => Task | null;
  flowLimit: number;
  /** As the queue counts a workspace's implementation Tasks against its limit. */
  runningIn: (workspaceId: string) => number;
  dueSoon: (workspaceId: string) => ReadonlySet<number>;
  /** Whether the runner of an action may not start now. */
  held: (action: BacklogAction) => boolean;
  /** Why items of a slot are left, as the queue's record says it. */
  leftLines: (items: BacklogItem[], slot: "implement" | "plan") => string[];
}

const ref = (i: BacklogItem) => ({ workspaceId: i.workspaceId, number: i.number, title: i.title });

/** The queued items of one workspace at rest, in the queue's order, each with the line the queue's record would say. */
function atRest(items: BacklogItem[], order: number[], flow: ReturnType<typeof flowLimitOf>, leftLines: KeptInput["leftLines"]) {
  const why = new Map<BacklogItem, string[]>();
  const say = (i: BacklogItem, line: string) => why.set(i, [...(why.get(i) ?? []), line]);
  const idle = items.filter((i) => !i.activeTaskId);
  for (const i of idle) if (i.stage === "needs-decision" && !i.onHold) say(i, `まだ Ready でない: #${i.number}（判断待ち）`);
  const unheld = idle.filter((i) => !i.onHold);
  for (const { item, pending, stuck } of heldIn(unheld, "implement")) {
    for (const [label, of] of HELD_LINES) {
      const named = of(pending, stuck);
      if (named.length) say(item, `${label}: #${item.number}（${named.map(heldWhy).join("・")}）`);
    }
  }
  // the record names some of these on another line than the gate's (a reply waited for, a claim, …)
  for (const slot of ["implement", "plan"] as const) for (const i of gateHeldIn(unheld, slot)) for (const line of leftLines([i], slot)) if (!isOverlapLine(line)) say(i, line);
  for (const i of overlapIn(unheld.filter(notGateHeld("implement")), "implement", order, flow)) for (const line of overlapLine([i])) say(i, line);
  return order.flatMap((n) => idle.filter((i) => i.number === n && why.has(i))).map((i) => ({ ...ref(i), why: why.get(i)!.join(" / ") }));
}

/** The one the queue starts next in a workspace, judged as `queueOnce` judges it; null = none. */
function nextIn(id: string, items: BacklogItem[], order: number[], flow: ReturnType<typeof flowLimitOf>, input: KeptInput): WatchQueueWorkspace["next"] {
  const limit = input.queue.limits[id];
  if (limit === 0) return null;
  const pick = (slot: "implement" | "plan"): Picked | null => {
    let free = items.filter((i) => canStartStoredBacklog(i).ok);
    for (;;) {
      const p = pickNext(free, slot, order, slot === "implement" ? flow : undefined, input.dueSoon(id));
      if (!p || !input.held(p.action)) return p;
      free = free.filter((i) => i !== p.item);
    }
  };
  const capped = limit !== undefined && input.runningIn(id) >= limit;
  const first = [capped ? null : pick("implement"), pick("plan")].flatMap((p) => (p ? [p] : [])).sort((a, b) => order.indexOf(a.item.number) - order.indexOf(b.item.number))[0];
  return first ? { ...ref(first.item), action: first.action } : null;
}

export function keptOf(input: KeptInput): KeptWatch {
  const { queue, asks } = input;
  const mine = myTurnAsks(asks);
  const workspaces = [...new Set(queue.items.map((e) => e.workspaceId))].map((id): WatchQueueWorkspace => {
    const order = numbersOf(queue.items.filter((e) => e.workspaceId === id));
    const stored = input.items.filter((i) => i.workspaceId === id);
    const queued = order.flatMap((n) => stored.filter((i) => i.number === n));
    const flow = flowLimitOf(input.flowLimit, flowCounted(stored, order).map((i) => i.number), flowStopped(stored, order));
    const running = queued.flatMap((i) => {
      const action = i.activeTaskId ? input.taskOf(i.activeTaskId)?.stage?.action : undefined;
      return action ? [{ ...ref(i), action, taskId: i.activeTaskId! }] : [];
    });
    const stopped = atRest(queued, order, flow, input.leftLines);
    return { workspaceId: id, name: input.nameOf(id), running: { count: running.length, tasks: shown(running) }, next: nextIn(id, queued, order, flow, input), stopped: { count: stopped.length, items: shown(stopped) }, asks: mine.filter((a) => a.workspace?.id === id).length };
  });
  // one row a Task, by the rule the nudges call stalled
  const stalled = new Map<string, ConductorWatch["stalled"]["tasks"][number]>();
  for (const a of mine) {
    if (!a.task || stalled.has(a.task.id) || askKind(a) !== "stalled") continue;
    const task = input.taskOf(a.task.id);
    stalled.set(a.task.id, { taskId: a.task.id, title: task?.title ?? a.source.label, workspaceId: task?.workspaceId ?? a.workspace?.id ?? null, detail: oneLine(a.question ?? a.reason ?? ""), at: a.at });
  }
  return { queue: { enabled: queue.enabled, stalledSince: queue.stall?.since ?? null, workspaces }, stalled: { count: stalled.size, tasks: shown([...stalled.values()]) } };
}

export interface WatchInput {
  at: number | null;
  kept: KeptWatch;
  /** The Tasks at work as a list shows them. */
  working: Task[];
  /** `last`: its last Task; `streak`: the failed Tasks in a row from it; `stuck`: `stuckSchedule`'s. */
  schedules: Array<{ schedule: Schedule; last: Task | null; streak: number; stuck: Pick<StopSummary, "count" | "evidence"> | null }>;
  /** Asked for through the conductor, newest asked first: those not over and those just over. */
  asked: Array<{ task: Task; ended: boolean }>;
}

export const failedEnd = (t: Task) => t.status === "error" || t.outcome === "failed";

export function watchOf({ at, kept, working, schedules, asked }: WatchInput): ConductorWatch {
  const atWork = working.filter((t) => t.origin !== "conductor" && t.archivedAt === null);
  const failed = schedules.flatMap(({ schedule, last, streak, stuck }) => {
    if (!schedule.enabled || !last || (!failedEnd(last) && !stuck)) return [];
    const why = stuck?.evidence ?? "最後の回が失敗しました";
    return [{ scheduleId: schedule.id, title: schedule.title, workspaceId: schedule.workspaceId, taskId: last.id, streak: Math.max(failedEnd(last) ? streak : 0, stuck?.count ?? 0, 1), why, at: last.statusAt }];
  });
  return {
    at,
    queue: kept.queue,
    working: { count: atWork.length, tasks: shown(atWork).map((t) => ({ taskId: t.id, title: t.title, workspaceId: t.workspaceId, status: t.status, since: t.statusAt })) },
    stalled: kept.stalled,
    schedules: { count: failed.length, failed: shown(failed) },
    asked: { count: asked.length, tasks: shown(asked).map(({ task: t, ended }) => ({ taskId: t.id, title: t.title, workspaceId: t.workspaceId, status: t.status, ended, at: t.statusAt })) },
  };
}
