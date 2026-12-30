/**
 * Puts the end of a Task the conductor started or told into the conductor's conversation, from the records alone. No turn
 * is started for it, and nothing in the Task's words is carried out.
 */
import type { AgentEvent, Task } from "@switchboard/protocol";
import type { Db } from "../db.ts";
import { decidesNothing } from "../machine.ts";
import { decisionIssueWaits } from "../depends-resume.ts";
import { plannedRetry } from "../stop-retry.ts";
import { openStops, resumableDepends, unansweredOpenStops, waitsOnPerson } from "../stops.ts";
import { TERMINAL } from "../task-status.ts";
import { ensureConductor } from "./conductor.ts";
import type { ServerContext } from "./context.ts";

type Return = Extract<AgentEvent, { t: "conduct.return" }>;
/** The Tasks whose end is still to be told, by id. `since`: the Task's next event number when it was asked, so a reply before it is not this result. */
const AWAITED_KEY = "conductor.awaited";
type Waiting = Record<string, { since: number }>;
/** The app records a wait as over before it sends the continuation: in between, the Task looks finished with no stop open. */
const CONTINUE_GAP_MS = 60_000;
const TEXT_CHARS = 1_200;
/** Adapters cut a reply longer than this. */
const REPLY_CAP = 2_000;
/** The app's own fences (stop reports, artifacts, operations), one never closed included. */
const APP_FENCE = /^```switchboard-[^\n]*\n(?:[\s\S]*?^```[ \t]*\r?$|[\s\S]*)/gm;

export function awaitReturn(sc: Pick<ServerContext, "db">, taskId: string, since: number): void {
  sc.db.setSetting(AWAITED_KEY, { ...sc.db.getSetting<Waiting>(AWAITED_KEY, {}), [taskId]: { since } });
}

/** What the Task said last in the turn that ended at `end`: a runner may end its turn with no summary. */
function lastMessage(db: Db, taskId: string, end: number): string {
  let text = "";
  let id: string | undefined;
  let apart = true;
  for (const { seq, ev } of db.listEvents(taskId)) {
    if (seq >= end) break;
    // words that arrive while a reply is written do not part it
    if (ev.t === "message.delta" && ev.role !== "assistant") continue;
    if (ev.t !== "message.delta") {
      // a new turn has said nothing yet; anything else only parts one message from the next
      if (ev.t === "session.end") text = "";
      apart = true;
    } else {
      text = ev.messageId === id && (id !== undefined || !apart) ? text + ev.text : ev.text;
      id = ev.messageId;
      apart = false;
    }
  }
  return text;
}

/** What to tell of `task`, or null while it is not over: at work, or waiting for something the app goes on after. */
export function returnOf(db: Db, task: Task, since: number, now = Date.now()): Return | null {
  if (!TERMINAL.has(task.status) || task.resumeAt !== null || task.queuedAt !== null) return null;
  const records = db.listStopRecords([task.id]);
  const unanswered = unansweredOpenStops(records);
  const onPerson = unanswered.some(waitsOnPerson) || decisionIssueWaits(unanswered).length > 0;
  // only a stop the app itself goes on after holds the end back: any other (retries used up, a retry cut off) is never continued
  if (!onPerson && openStops(records).some((r) => plannedRetry(r) !== null || resumableDepends(r))) return null;
  const last = db.lastReply(task.id);
  if (last && db.listEvents(task.id, last.seq).some((e) => e.ev.t === "stop.record" && now - e.ts < CONTINUE_GAP_MS)) return null;
  const ended = last && last.seq >= since ? last : null;
  if (task.status === "done" && !ended) return null;
  const raw = ended ? ended.text || lastMessage(db, task.id, ended.seq) : "";
  const chars = [...raw.replace(APP_FENCE, "").trim()];
  return {
    t: "conduct.return",
    taskId: task.id,
    title: task.title,
    ...(task.workspaceId ? { workspaceId: task.workspaceId } : {}),
    status: task.status === "done" ? "ok" : task.status === "aborted" ? "aborted" : "error",
    asks: onPerson || (!!ended && !!db.lastTurnQuestions(task.id)?.questions.length),
    text: chars.slice(0, TEXT_CHARS).join(""),
    cut: chars.length > TEXT_CHARS || raw.length > REPLY_CAP,
    endedAt: ended ? db.getEvent(task.id, ended.seq)!.ts : task.updatedAt,
  };
}

/**
 * Tells the ends of the awaited Tasks. The record and the change of what is awaited are one transaction, so an end is told
 * once; one that could not be recorded stays awaited. A Task that ended asking the person stays awaited for the end after
 * the answer (not one that failed or was cut: the same end would be told again and again).
 */
export function returnDone(sc: Pick<ServerContext, "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "resumer">, now = Date.now()): void {
  for (const [taskId, { since }] of Object.entries(sc.db.getSetting<Waiting>(AWAITED_KEY, {}))) {
    try {
      sc.db.sqlite.transaction(() => {
        const task = sc.db.getTask(taskId);
        // after GitHub's limit the resume is planned only once its budget has been read
        if (task && sc.resumer.planning(taskId)) return;
        const found = task ? returnOf(sc.db, task, since, now) : null;
        if (task && !found) return;
        if (found) sc.tasks.record(ensureConductor(sc).id, found);
        const all = sc.db.getSetting<Waiting>(AWAITED_KEY, {});
        if (found?.status === "ok" && found.asks) all[taskId] = { since: sc.db.nextSeq(taskId) };
        else delete all[taskId];
        sc.db.setSetting(AWAITED_KEY, all);
      })();
    } catch (e) {
      console.error(`[conductor] result of ${taskId}: ${String((e as Error)?.message ?? e)}`);
    }
  }
}

/** Looks once a turn of an awaited Task has ended; what ends otherwise is found by the timed look (lifecycle.ts). */
export function setupConductorReturns(sc: Pick<ServerContext, "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "resumer" | "judgeStop">): void {
  if (decidesNothing(sc.cfg)) return;
  sc.tasks.onTurnEnd((taskId) => {
    if (!(taskId in sc.db.getSetting<Waiting>(AWAITED_KEY, {}))) return;
    // after everything else this end sets off (a resume after a limit, the stops' records)
    setTimeout(() => {
      if (!sc.judgeStop.signal.aborted) returnDone(sc);
    }, 0);
  });
}
