/**
 * Records what moved since the last look as nudges, from the app's own records. No turn is started and nothing of a Task,
 * a question or a permission is changed.
 */
import { NotifyWhen, type Ask, type NotifyRule, type NudgeKind, type NudgeList } from "@switchboard/protocol";
import { quietAsk } from "../asks-holds.ts";
import { endKind, movedOf, nudgesDue, shownOf } from "../conductor-nudges.ts";
import { failedEnd } from "../conductor-watch.ts";
import { hiddenBy, RULES_KEY, rulesOf } from "../conductor-rules.ts";
import type { Db } from "../db.ts";
import type { NudgeRow } from "../db/nudges.ts";
import { AFTER_CHECK_MS } from "../depends-resume.ts";
import type { ServerContext } from "./context.ts";
import { returnOf } from "./conductor-returns.ts";
import { failedRun, refreshWatch } from "./conductor-watch.ts";

/** `at`: when the questions last looked at were read. `since`: the first look; ends before it are not told. */
const LOOK_KEY = "conductor.nudgeLook";
interface Look {
  at: number;
  since: number;
}
/** Ends older than this are no longer told (a Task not told of within it was held by a wait or another of its nudges). */
const ENDS_WITHIN_MS = 7 * 24 * 3600 * 1000;
const KEEP_CLOSED_MS = 30 * 24 * 3600 * 1000;

/** One look at a time: reading the questions takes a while. */
const looking = new WeakSet<Db>();

export async function lookForNudges(sc: Pick<ServerContext, "db" | "currentAsks" | "lastAsks" | "broadcast" | "opts" | "judgeStop" | "settings" | "queueRunningIn" | "decidedRunner" | "usageHeld" | "leftLines" | "watch">, now = Date.now()): Promise<void> {
  // reading the questions asks for the import of a backlog never imported: not by a daemon that imports nothing by itself
  if (!sc.opts.backlogAutoImport || looking.has(sc.db)) return;
  looking.add(sc.db);
  try {
    const lastLook = () => sc.db.getSetting<Look | null>(LOOK_KEY, null);
    const last = lastLook();
    // the questions somebody read since the last look, within the interval, are not read again
    const read = sc.lastAsks;
    if (!read || !last || read.at <= last.at || now - read.at >= (sc.opts.afterCheckMs ?? AFTER_CHECK_MS)) await sc.currentAsks();
    if (sc.judgeStop.signal.aborted) return;
    const got = sc.lastAsks!;
    // before the nudges are told, so a screen that reads again on them gets this look
    try {
      refreshWatch(sc, got.asks, got.backlog, got.at);
    } catch (e) {
      console.error(`[conductor] what it watches: ${String((e as Error)?.message ?? e)}`);
    }
    // read again: other work runs while the questions are read, and may have made the look start over
    if (record(sc.db, got, lastLook(), now)) changed(sc);
  } catch (e) {
    console.error(`[conductor] look for nudges: ${String((e as Error)?.message ?? e)}`);
  } finally {
    looking.delete(sc.db);
  }
}

/** The most a rule counts to. */
const STREAK_MOST = NotifyWhen.shape.streak.unwrap().maxValue!;

/**
 * The failures in a row of a nudge's schedule up to its Task, by the count the watched list shows: a later run that went
 * well changes nothing of what was told.
 */
function streakOf(db: Db, { scheduleId, taskId }: NudgeRow, idsOf: (scheduleId: string) => string[]): number {
  const ids = idsOf(scheduleId!);
  const at = taskId === null ? -1 : ids.indexOf(taskId);
  if (at < 0) return 0;
  return failedRun(db, ids.slice(at), STREAK_MOST);
}

/** A failed Task is the person's question too (asks-reply.ts): to the rules that one is the failure, said another way. */
const asRead = (db: Db, n: NudgeRow): NudgeRow => {
  const task = n.kind === "turn" && n.taskId !== null && n.askId?.startsWith("reply:") ? db.getTask(n.taskId) : null;
  return task && failedEnd(task) ? { ...n, kind: "failed" } : n;
};

/** Whether the person's rules keep a nudge from them (`morning`: from the morning's patrol). */
export function hiddenNow(db: Db, morning = false): (n: NudgeRow) => boolean {
  const rules = rulesOf(db);
  // all of a schedule's, read once: an older nudge's Task may be far down a schedule that runs often
  const read = new Map<string, string[]>();
  const idsOf = (id: string) => read.get(id) ?? read.set(id, db.recentScheduleTaskIds(id, -1)).get(id)!;
  return (n) => rules.length > 0 && hiddenBy(rules, asRead(db, n), (x) => streakOf(db, x, idsOf), morning);
}

/** The open nudges the person is told, newest raised first. */
export const shownNudges = (db: Db, morning = false): NudgeRow[] => shownOf(db.nudgesSince(0), hiddenNow(db, morning));

/**
 * Makes a change to the records, and counts what was held back until then, or still is, as raised now: a patrol and the
 * quiet time go by when the person was told. Returns whether what they are told changed.
 */
function moving(db: Db, now: number, change: () => void): boolean {
  return db.sqlite.transaction(() => {
    const told = () => new Set(shownNudges(db).map((n) => n.id));
    const before = told();
    const held = new Set(db.openNudges().flatMap((n) => (before.has(n.id) ? [] : [n.id])));
    change();
    const after = told();
    // what a rule hides keeps its time: the morning's patrol is given what was recorded since the one before
    const hidden = hiddenNow(db);
    for (const n of db.openNudges()) if (after.has(n.id) ? held.has(n.id) : !hidden(n)) db.holdNudge(n.id, now);
    return after.size !== before.size || [...after].some((id) => !before.has(id));
  })();
}

/** Keeps the rules. What they bring back counts as raised now, and the screens hear when what is told changed. */
export function keepRules(sc: Pick<ServerContext, "db" | "broadcast">, rules: NotifyRule[], now: number): void {
  if (moving(sc.db, now, () => sc.db.setSetting(RULES_KEY, rules))) changed(sc);
}

/** Returns whether what the person is told changed. */
function record(db: Db, { at, asks }: NonNullable<ServerContext["lastAsks"]>, last: Look | null, now: number): boolean {
  const taskOf = (id: string) => db.getTask(id);
  if (!last) {
    return db.sqlite.transaction(() => {
      for (const n of nudgesDue({ asks, tasks: [], taskOf, recorded: [], first: true, now })) db.addNudge(n);
      db.setSetting(LOOK_KEY, { at, since: now } satisfies Look);
      return false;
    })();
  }
  return moving(db, now, () => {
    const moved = movedOf(db.nudgesSince(0), { asks, taskOf });
    for (const p of moved.placed) db.placeNudge(p.id, p.at, now);
    for (const id of moved.close) db.closeNudge(id, now);
    const recorded = db.nudgesSince(0);
    const known = new Set(recorded.map((n) => n.id));
    const from = Math.max(last.since, now - ENDS_WITHIN_MS);
    const tasks = db.listTasksUpdatedSince(from).flatMap((task) => {
      if (task.statusAt <= from || !endKind(task) || known.has(`done:${task.id}@${task.statusAt}`) || known.has(`failed:${task.id}@${task.statusAt}`)) return [];
      // over by the same rule as the result told to the conductor: not while it waits for something the app goes on after
      const end = returnOf(db, task, 0, now);
      return end ? [{ task, text: end.text }] : [];
    });
    for (const n of nudgesDue({ asks, tasks, taskOf, recorded, now })) db.addNudge(n);
    db.pruneNudges(now - KEEP_CLOSED_MS);
    db.setSetting(LOOK_KEY, { at, since: last.since } satisfies Look);
  });
}

/**
 * Raises again the open nudges, but those of an ended Task, that nothing has moved on for `quietMs` since they were last
 * raised. A Task whose status changed since counts as quiet from that change. One of a question of `asks` nothing is urged
 * about (`quietAsk`) is not raised. Returns their ids.
 */
export function raiseQuiet(sc: Pick<ServerContext, "db" | "broadcast">, now: number, quietMs: number, asks: Ask[]): string[] {
  const quiet = new Set(asks.filter(quietAsk).map((a) => a.id));
  const raised: string[] = [];
  for (const n of shownNudges(sc.db)) {
    if (n.kind === "done" || (n.askId !== null && quiet.has(n.askId))) continue;
    const task = n.taskId === null ? null : sc.db.getTask(n.taskId);
    const mark = task ? String(task.statusAt) : "";
    const quietSince = task && mark !== n.mark ? Math.max(n.raisedAt, task.statusAt) : n.raisedAt;
    if (now - quietSince < quietMs) continue;
    sc.db.raiseNudge(n.id, now, mark);
    raised.push(n.id);
  }
  if (raised.length) changed(sc);
  return raised;
}

const ENDED_WITH: ReadonlySet<NudgeKind> = new Set<NudgeKind>(["done", "failed", "turn"]);

/**
 * The open nudges and how many are unread: the ended Tasks that ran by themselves count as one, and what a Task ended with
 * (done, failed or asking) is not counted a second time where that end is in the conductor's conversation, but when it is
 * raised again.
 */
export function nudgeList(sc: Pick<ServerContext, "db">): NudgeList {
  const open = shownNudges(sc.db);
  const conductor = sc.db.conductorTask();
  const told = conductor ? sc.db.conductReturnTimes(conductor.id) : [];
  const unread = open.filter((n) => n.readAt === null && !(ENDED_WITH.has(n.kind) && n.raises < 2 && told.some((r) => r.taskId === n.taskId && r.ts >= n.at)));
  const grouped = unread.filter((n) => n.kind === "done" && n.auto).length;
  return { nudges: open.map(({ mark: _, goneAt: __, ...n }) => n), unread: unread.length - grouped + (grouped ? 1 : 0) };
}

const changed = (sc: Pick<ServerContext, "db" | "broadcast">) => sc.broadcast({ type: "nudges.updated", unread: nudgeList(sc).unread });

/** The person opened these. */
export function readNudges(sc: Pick<ServerContext, "db" | "broadcast">, ids: string[], now = Date.now()): NudgeList {
  if (ids.filter((id) => sc.db.readNudge(id, now)).length) changed(sc);
  return nudgeList(sc);
}

/** The person is done with these. */
export function doneNudges(sc: Pick<ServerContext, "db" | "broadcast">, ids: string[], now = Date.now()): NudgeList {
  if (moving(sc.db, now, () => ids.forEach((id) => sc.db.closeNudge(id, now)))) changed(sc);
  return nudgeList(sc);
}
