/**
 * What 「指揮が見ているもの」 draws from `GET /api/conductor/watch`: one line a section (the queue's one a workspace), what
 * each line opens to, and the words of how old it is. Nothing is read or sent here.
 */
import type { BacklogAction, ConductorWatch, PatrolState } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { backlog } from "./i18n/backlog.ts";
import { home } from "./i18n/home.ts";
import { task } from "./i18n/task.ts";
import { ago } from "./inProgress.ts";
import { jstClock } from "./time.ts";

/** One row of an opened line: it leads to its PBI, its Task, or both. */
export interface WatchItem {
  key: string;
  text: string;
  sub: string;
  workspaceId: string | null;
  at: number | null;
  taskId: string | null;
  pbi: { workspaceId: string; number: number } | null;
}

export interface WatchLine {
  key: string;
  dot: "run" | "wait" | "err" | "ok";
  title: string;
  /** What the line says after its title; `alert` draws one in red. */
  parts: Array<{ text: string; alert?: boolean }>;
  items: WatchItem[];
  /** How many of the section are not listed: the daemon lists the first ones alone. */
  more: number;
}

/** A line of the queue names this many PBIs that are in progress; the rest are a number. */
const NAMED = 3;

const STAGE: Record<BacklogAction, { ja: string; en: string }> = { "to-pbi": task.toPbi, "to-tasks": task.toTasks, complete: home.reportStageImplement, check: home.reportStageCheck, close: backlog.close, direct: task.direct };

const join = (...words: string[]) => words.filter(Boolean).join(t(home.watchSep));

const pbiItem = (kind: string, p: { workspaceId: string; number: number; title: string }, sub: string, taskId: string | null = null): WatchItem => ({
  key: `${kind}:${p.number}`,
  text: `#${p.number} ${p.title}`,
  sub,
  workspaceId: p.workspaceId,
  at: null,
  taskId,
  pbi: { workspaceId: p.workspaceId, number: p.number },
});

const taskItem = (kind: string, taskId: string, text: string, sub: string, workspaceId: string | null, at: number): WatchItem => ({ key: `${kind}:${taskId}`, text, sub, workspaceId, at, taskId, pbi: null });

function queueLines(watch: ConductorWatch): WatchLine[] {
  const title = t(home.watchQueue);
  if (watch.at === null) return [{ key: "queue", dot: "ok", title, parts: [{ text: t(home.watchGathering) }], items: [], more: 0 }];
  // no alarm: whether it has stood too long is the app's to say, as a nudge
  const off = watch.queue.enabled ? (watch.queue.stalledSince === null ? [] : [{ text: t(home.watchQueueIdle, { ago: ago(watch.queue.stalledSince, watch.at) }) }]) : [{ text: t(home.watchQueueOff) }];
  if (!watch.queue.workspaces.length) return [{ key: "queue", dot: "ok", title, parts: [{ text: t(home.watchQueueEmpty) }, ...off], items: [], more: 0 }];
  return watch.queue.workspaces.map((w) => {
    const numbers = w.running.tasks.slice(0, NAMED).map((r) => `#${r.number}`);
    const unnamed = w.running.count - numbers.length;
    const running = numbers.length ? [numbers.join("・"), ...(unnamed > 0 ? [t(home.watchMore, { n: unnamed })] : [])].join(" ") : String(w.running.count);
    const stopped = w.stopped.items[0];
    // the queue's line is `<label>: #n（…）`: the label alone fits the closed line, the whole of it is in the list
    const stop = stopped ? `: #${stopped.number} ${stopped.why.split(/[:：]/)[0]}${w.stopped.count > 1 ? ` ${t(home.watchMore, { n: w.stopped.count - 1 })}` : ""}` : "";
    return {
      key: `queue:${w.workspaceId}`,
      dot: w.stopped.count ? "wait" : w.running.count ? "run" : "ok",
      title: `${title} ${w.name}`,
      parts: [
        { text: t(home.watchRunning, { what: running }) },
        { text: t(home.watchNext, { what: w.next ? `#${w.next.number}` : t(home.watchNone) }) },
        { text: t(home.watchStopped, { what: `${w.stopped.count}${stop}` }), alert: w.stopped.count > 0 },
        { text: t(home.watchAsks, { n: w.asks }) },
        ...off,
      ],
      items: [
        ...w.running.tasks.map((r) => pbiItem("running", r, join(t(home.watchItemRunning), t(STAGE[r.action])), r.taskId)),
        ...(w.next ? [pbiItem("next", w.next, join(t(home.watchItemNext), t(STAGE[w.next.action])))] : []),
        ...w.stopped.items.map((s) => pbiItem("stopped", s, join(t(home.watchItemStopped), s.why))),
      ],
      more: w.running.count - w.running.tasks.length + (w.stopped.count - w.stopped.items.length),
    };
  });
}

export function watchLines(watch: ConductorWatch): WatchLine[] {
  const { stalled, schedules, working, asked } = watch;
  const gathering = watch.at === null;
  return [
    ...queueLines(watch),
    {
      key: "stalled",
      dot: stalled.count ? "err" : "ok",
      title: gathering ? t(home.watchStalledName) : t(home.watchStalled, { n: stalled.count }),
      parts: gathering ? [{ text: t(home.watchGathering) }] : [],
      items: stalled.tasks.map((s) => taskItem("stalled", s.taskId, s.title, s.detail, s.workspaceId, s.at)),
      more: stalled.count - stalled.tasks.length,
    },
    {
      key: "schedules",
      dot: schedules.count ? "err" : "ok",
      title: t(home.watchSchedules, { n: schedules.count }),
      parts: [],
      items: schedules.failed.map((s) => ({ ...taskItem("schedule", s.taskId, s.title, join(s.streak > 1 ? t(home.watchStreak, { n: s.streak }) : "", s.why), s.workspaceId, s.at), key: `schedule:${s.scheduleId}` })),
      more: schedules.count - schedules.failed.length,
    },
    {
      key: "work",
      dot: working.count ? "run" : "ok",
      title: t(home.watchWork, { working: working.count, asked: asked.count }),
      parts: [],
      items: [
        ...working.tasks.map((w) => taskItem("working", w.taskId, w.title, t(home.watchItemWorking), w.workspaceId, w.since)),
        ...asked.tasks.map((a) => taskItem("asked", a.taskId, a.title, t(a.ended ? home.watchItemAskedOver : home.watchItemAsked), a.workspaceId, a.at)),
      ],
      more: working.count - working.tasks.length + (asked.count - asked.tasks.length),
    },
  ];
}

/** How old the read behind the queue and the stalled Tasks is. */
export const watchAsOf = (at: number | null, now: number): string => (at === null ? t(home.watchGathering) : t(home.watchAsOf, { ago: ago(at, now) }));

export const patrolText = (p: PatrolState, now: number): string =>
  t(home.watchPatrol, { last: p.lastAt === null ? t(home.watchPatrolNever) : jstClock(p.lastAt, now), next: p.nextAt === null ? t(home.watchPatrolNoNext) : jstClock(p.nextAt, now) });
