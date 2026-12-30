/**
 * Which changes become a nudge and which nudges are over, from records already read: the questions (`myTurnAsks` is the
 * only rule for "the person's turn") and the Tasks. Nothing is read or written here.
 */
import { myTurnAsks, type Ask, type NudgeKind, type Task } from "@switchboard/protocol";
import type { NudgeRow } from "./db/nudges.ts";
import { STALLED_RESUME_OP } from "./stalled-resume.ts";

const DETAIL_CHARS = 120;
/** Of a Task's nudges the first of these is told (`shownOf`). */
const RANK: Record<NudgeKind, number> = { stalled: 4, failed: 3, turn: 2, done: 1, queue: 0 };

export const oneLine = (text: string) => [...text.replace(/\s+/g, " ").trim()].slice(0, DETAIL_CHARS).join("");

/** What the question tells of, when it is the person's turn. */
export const askKind = (a: Ask): NudgeKind => {
  if (a.id.startsWith("notice:queue-stall@")) return "queue";
  // the id of a stop's question names its operation
  return a.kind === "wait" || (a.kind === "stop" && a.id.includes(`|${STALLED_RESUME_OP}|`)) ? "stalled" : "turn";
};

/** `done`, `failed`, or nothing to tell of the end of this Task. */
export const endKind = (t: Task): "done" | "failed" | null => {
  if (t.origin === "conductor" || t.shadowOf !== null || t.archivedAt !== null || t.reviewedAt !== null) return null;
  if (t.status === "error" || t.outcome === "failed") return "failed";
  // a reply not judged yet may still turn out to ask the person
  return t.status === "done" && t.judgingAt === null && t.outcome !== "waits" && t.outcome !== "needs_action" ? "done" : null;
};

const ofTask = (t: Task | null) => ({ scheduleId: t?.scheduleId ?? null, auto: !!t && (t.scheduleId !== null || t.stage?.auto === true), mark: t ? String(t.statusAt) : "" });

/**
 * The nudges to add: one for each question and each end of a Task not recorded yet (`shownOf` picks the one told of a Task).
 * `tasks`: the ended Tasks not told of yet, each with what it said last. `recorded`: every nudge kept, closed ones too.
 * `first`: the first look, whose questions are recorded as never told.
 */
export function nudgesDue({ asks, tasks, taskOf, recorded, first = false, now }: { asks: Ask[]; tasks: Array<{ task: Task; text: string }>; taskOf: (id: string) => Task | null; recorded: NudgeRow[]; first?: boolean; now: number }): NudgeRow[] {
  const known = new Set(recorded.filter((n) => n.goneAt === null).map((n) => n.id));
  const fresh = { raisedAt: now, raises: first ? 0 : 1, readAt: null, doneAt: first ? now : null, goneAt: null };
  const add: NudgeRow[] = [];
  for (const a of myTurnAsks(asks)) {
    const kind = askKind(a);
    const id = `${kind}:${a.id}`;
    if (known.has(id)) continue;
    const task = a.task ? taskOf(a.task.id) : null;
    const title = task?.title ?? a.pbi?.title ?? a.question ?? a.reason ?? a.source.label;
    add.push({ ...fresh, ...ofTask(task), id, kind, taskId: a.task?.id ?? null, askId: a.id, workspaceId: task?.workspaceId ?? a.workspace?.id ?? null, title: oneLine(title), detail: oneLine(a.question ?? a.reason ?? ""), at: a.at });
  }
  for (const { task, text } of tasks) {
    const kind = endKind(task);
    const id = `${kind}:${task.id}@${task.statusAt}`;
    if (!kind || known.has(id)) continue;
    add.push({ ...fresh, ...ofTask(task), id, kind, taskId: task.id, askId: null, workspaceId: task.workspaceId, title: task.title, detail: oneLine(text), at: task.statusAt });
  }
  return add;
}

/**
 * The open nudges to tell: of each Task the first of stalled, failed, turn, done, and of two alike the one told already.
 * The others stay recorded and take its place once it is over. While the Task has not moved (`mark`), nothing below one the
 * person closed is told, which would be the same in other words; and its end is no news after a question of that end.
 * `hidden`: those the person decided not to be told. Such a one takes no place, and holds nothing below it back unless the
 * person closed it, when it was still told.
 */
export function shownOf(recorded: NudgeRow[], hidden: (n: NudgeRow) => boolean = () => false): NudgeRow[] {
  const of = new Map<string, NudgeRow[]>();
  for (const n of recorded) of.set(n.taskId ?? n.id, [...(of.get(n.taskId ?? n.id) ?? []), n]);
  const shown = new Set<NudgeRow>();
  for (const own of of.values()) {
    const [first] = own.filter((n) => n.doneAt === null && n.goneAt === null && !hidden(n)).sort((a, b) => RANK[b.kind] - RANK[a.kind] || b.raises - a.raises || a.raisedAt - b.raisedAt || a.at - b.at || (a.id < b.id ? -1 : 1));
    if (first && !own.some((r) => r.mark === first.mark && r.raises > 0 && RANK[r.kind] > RANK[first.kind] && (first.askId === null || (r.doneAt !== null && r.goneAt === null)) && !(r.doneAt === null && hidden(r)))) shown.add(first);
  }
  return recorded.filter((n) => shown.has(n));
}

/**
 * What changed for the nudges kept. `placed`: a question that is there with the time it was asked at, or null for one that
 * is gone or no longer the person's. One there again as asked before is the same one, only missing for a moment (a held
 * tag's notice after a restart); one asked anew is left gone, for `nudgesDue`. `close`: the open ones whose ended Task
 * moved on, was marked 確認済み or archived.
 */
export function movedOf(recorded: NudgeRow[], { asks, taskOf }: { asks: Ask[]; taskOf: (id: string) => Task | null }): { placed: Array<{ id: string; at: number | null }>; close: string[] } {
  const mine = new Map(myTurnAsks(asks).map((a) => [a.id, a.at]));
  const placed = recorded.flatMap((n) => {
    if (n.askId === null) return [];
    const at = mine.get(n.askId) ?? null;
    // while it is there its time may move (a check's is its Task's last update): still the same question
    if (n.goneAt === null ? at === n.at : at !== n.at) return [];
    return [{ id: n.id, at }];
  });
  const close = recorded
    .filter((n) => {
      if (n.askId !== null || n.doneAt !== null) return false;
      const t = n.taskId === null ? null : taskOf(n.taskId);
      return !t || t.statusAt !== n.at || t.reviewedAt !== null || t.archivedAt !== null;
    })
    .map((n) => n.id);
  return { placed, close };
}
