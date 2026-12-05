/**
 * What every Task waits for, in one form (`WaitRecord`: what, since when, until when at the latest), and the one
 * watch that looks at them. A wait is not made here: it is read from where it already is — an
 * `ops-kit wait` record file, the Task's planned resume, its place in the queue, an open approval, its open stops'
 * conditions, the runner's last event — and each gets a limit. The watch stores the list on the Task (`Task.waits`), so
 * the list, the Task's header and the asks screen show the same thing; a wait past its limit (`waitOver`) is a question
 * for the person there, and a runner silent past its limit is shown as 応答なし.
 */
import { otherMachineOf } from "./machine.ts";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { personWait, waitOver, type QuotaAndResumeSettings, type StopRecord, type StopSummary, type Task, type WaitRecord } from "@switchboard/protocol";
import { WaitFile, waitsOnPerson } from "../../../ops-kit/src/wait.ts";
import { afterTime } from "../../../scripts/parallel-guard.ts";
import type { Db } from "./db.ts";
import { AFTER_CHECK_MS, STOP_WAITS_MS } from "./depends-resume.ts";
import { AFTER_KEY, issueOf, openStops, RUNNER_LIMIT_KEY, spanText, stopKey, stopRecordsFor, WAIT_KEY } from "./stops.ts";
import { isWorking } from "./task-status.ts";
import type { TaskManager } from "./tasks/manager.ts";

/** The limits of the waits. The defaults are the settings' (`quotaAndResume`): how long is too long depends on the machine and the work. */
export interface WaitBounds {
  /** A turn, or the runner's background jobs, with no event for this long is silent. */
  silentMs: number;
  /** A wait for something this machine does itself: a job, a run slot. */
  ownMs: number;
  /** A wait for someone else: a PR, an Issue, the person, a stop with no end of its own. */
  othersMs: number;
  /** How long after its time a planned resume or a date may still be on its way: the daemon looks every AFTER_CHECK_MS. */
  graceMs: number;
}

export const boundsOf = (s: Pick<QuotaAndResumeSettings, "silentAfterMs" | "waitLimitMs" | "dependsLimitMs">): WaitBounds => ({ silentMs: s.silentAfterMs, ownMs: s.waitLimitMs, othersMs: s.dependsLimitMs, graceMs: 6 * AFTER_CHECK_MS });

/** Where the `ops-kit wait` records of this daemon's Tasks are (the Tasks get it as OPS_KIT_WAITS_DIR). */
export const waitsDirOf = (home: string): string => join(home, "waits");

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The `ops-kit wait` records: `waiting` = the ones whose command still runs, by Task; `cut` = the ones a cut wait left
 * behind, each with its path (whoever takes one removes it). A record that cannot be read, or whose command is gone
 * without a cut, is removed: a killed command waits for nothing.
 */
export function readWaitFiles(dir: string, alive: (pid: number) => boolean = pidAlive): { waiting: Map<string, WaitFile[]>; cut: Array<{ file: WaitFile; path: string }> } {
  const waiting = new Map<string, WaitFile[]>();
  const cut: Array<{ file: WaitFile; path: string }> = [];
  if (!existsSync(dir)) return { waiting, cut };
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    let file: WaitFile | null = null;
    try {
      const r = WaitFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
      file = r.success ? r.data : null;
    } catch {
      file = null;
    }
    if (file?.cut) cut.push({ file, path });
    else if (file && alive(file.pid)) waiting.set(file.taskId, [...(waiting.get(file.taskId) ?? []), file]);
    else rmSync(path, { force: true });
  }
  return { waiting, cut };
}

const RESUME_LABEL: Record<NonNullable<Task["resumeReason"]>, string> = { limit: "使用上限の解除", github: "GitHub の API 上限の解除", disk: "ディスクの空き", start: "使用上限の解除（開始待ち）" };
const QUEUE_LABEL = { slot: "実行枠の空き", memory: "空きメモリ", promotion: "昇格（動いている Task の終わり）" } as const;

/** The two answers to a question for a wait past its limit (`Ask.choices`, in this order), and what each leaves in the stop's actions (`<action>: <wait key>`). */
export const WAIT_STOP_CHOICE = "止める";
export const WAIT_KEEP_CHOICE = "待ち続ける";
export const WAIT_STOPPED_ACTION = "利用者が止めた";
export const WAIT_KEPT_ACTION = "利用者が待ち続けると答えた";
/** What the question says each answer does (`Ask.next`). */
const WAIT_STOP_NEXT = `${WAIT_STOP_CHOICE}: この待ちを片づけ、相手が片づいても再開しない`;
export const WAIT_ANSWER_NEXT = `${WAIT_STOP_NEXT} / ${WAIT_KEEP_CHOICE}: 上限をいまから数え直す`;
/** `WAIT_ANSWER_NEXT` when the stop that makes the wait makes others too (`others`: their labels): stopping resolves the whole stop, so they go with it. */
export const waitAnswerNext = (others: string[]): string => (others.length ? `${WAIT_ANSWER_NEXT}（同じ停止の ${others.join("、")} も一緒に片づく）` : WAIT_ANSWER_NEXT);
/** What the question says when only a stop that is retrying makes the wait: it goes on by itself, so the one answer is to stop it. */
export const WAIT_RETRYING_NEXT = `${WAIT_STOP_NEXT}（再試行中なので、待ち続けるならこのまま何もしない）`;
/** The action an answer leaves on each stop of the wait `key`, cut as a stop's action is stored. */
export const waitAnswerAction = (action: typeof WAIT_STOPPED_ACTION | typeof WAIT_KEPT_ACTION | typeof WAIT_CONTINUED_ACTION, key: string): string => `${action}: ${key}`.slice(0, 200);

/**
 * A wait whose conditions all met but that nothing resumed (`waitmet:<task>:<stop key>@<when>`): the two answers, and what
 * each leaves in the stop's actions. 片づける is 止める (`WAIT_STOPPED_ACTION`): the stop is resolved and nothing resumes it.
 */
export const WAIT_CONTINUE_CHOICE = "続ける";
export const WAIT_CLEAR_CHOICE = "片づける";
export const WAIT_CONTINUED_ACTION = "利用者が続けると答えた";
const WAIT_MET_CONTINUE_NEXT = `${WAIT_CONTINUE_CHOICE}: 済んだ条件を伝えて、中断した箇所から 1 回だけ続けさせる`;
const WAIT_MET_CLEAR_NEXT = `${WAIT_CLEAR_CHOICE}: この停止を片づけ、再開しない`;

/** A condition's key in the screen's words: a pull request, an Issue or the job asked for, as the screen words them; any other key as it is. */
const conditionWord = (key: string): string => {
  const m = WAIT_KEY.exec(key);
  return m ? (m[1] === "job" ? `頼んだ仕事 ${key}` : `${m[1] === "pr" ? "PR" : "Issue"} #${m[2]}`) : key;
};

/** The id of the question for a stop whose conditions all met: its series key (the NUL that joins its parts shown as `|`) and when it last changed. */
export const waitMetAskId = (taskId: string, stop: Pick<StopSummary, "key" | "lastAt">): string => `waitmet:${taskId}:${stop.key.replaceAll("\u0000", "|")}@${stop.lastAt}`;

/** The Task and the stop series a `waitmet:` id names (the series key as the id writes it). */
export const waitMetOfAskId = (id: string): { taskId: string; key: string } | null => {
  if (!id.startsWith("waitmet:")) return null;
  const rest = id.slice("waitmet:".length);
  const colon = rest.indexOf(":");
  const at = rest.lastIndexOf("@");
  return colon > 0 && at > colon + 1 ? { taskId: rest.slice(0, colon), key: rest.slice(colon + 1, at) } : null;
};

/** The Task's open stop of the series `key` (as a `waitmet:` id writes it) that waits on conditions that are all met: what 続ける / 片づける act on. null when it is not one any more. */
export const metStopOf = (records: StopRecord[], taskId: string, key: string): StopRecord | null =>
  openStops(records).find((s) => s.work.taskId === taskId && s.state === "waiting" && stopKey(s).replaceAll("\u0000", "|") === key && s.conditions.length > 0 && s.conditions.every((c) => c.met)) ?? null;

/** Every open stop of the Task that waits on conditions that are all met (several series, or several ids of one series): what one answer to a `waitmet:` question settles. */
export const metStopsOf = (records: StopRecord[], taskId: string): StopRecord[] =>
  openStops(records).filter((s) => s.work.taskId === taskId && s.state === "waiting" && s.conditions.length > 0 && s.conditions.every((c) => c.met));

/** The words of the question for a stop whose conditions all met. `superseded`: a later stage Task of its Issue started, which 続ける would not belong to, so only 片づける is offered. */
export function waitMetWords(stop: Pick<StopSummary, "conditions" | "lastAt">, superseded: boolean): { reason: string; choices: string[]; next: string } {
  const met = stop.conditions.filter((c) => c.met && c.key !== AFTER_KEY).map((c) => conditionWord(c.key));
  const word = met.length ? met.join("、") : stop.conditions.map((c) => conditionWord(c.key)).join("、");
  const at = new Date(stop.lastAt).toISOString().slice(0, 16).replace("T", " ");
  return {
    reason: `条件が済んだ: ${word} が ${at} UTC に済んだが再開していない`,
    choices: superseded ? [WAIT_CLEAR_CHOICE] : [WAIT_CONTINUE_CHOICE, WAIT_CLEAR_CHOICE],
    next: superseded ? WAIT_MET_CLEAR_NEXT : `${WAIT_MET_CONTINUE_NEXT} / ${WAIT_MET_CLEAR_NEXT}`,
  };
}

/** One wait an open stop makes, before its times: `until` gives the limit from when the wait began. */
type StopWait = Pick<WaitRecord, "kind" | "key" | "label"> & { until: (since: number, b: WaitBounds) => number };

/**
 * The waits of one open stop — the one place a wait's key is built from a stop (`waitsOf` and `stopsOfWait` both read
 * it): each unmet condition is a wait — a job (`job#<n>`), a PR / an Issue (`pr#<n>` / `issue#<n>`), a date
 * (`after:<value>`), another runner's limit (`runner#<id>`), anything else (`<stop id>:<condition key>`); a `depends`
 * stop with no unmet condition is one by itself (`<stop id>`).
 */
function stopWaits(s: Pick<StopRecord, "id" | "reason" | "op" | "target" | "conditions">): StopWait[] {
  const unmet = s.conditions.filter((c) => !c.met);
  const out = unmet.map((c): StopWait => {
    const m = WAIT_KEY.exec(c.key);
    const runner = RUNNER_LIMIT_KEY.exec(c.key);
    if (m && m[1] === "job") return { kind: "job", key: c.key, label: `頼んだ仕事 ${c.key}`, until: (since, b) => since + b.ownMs };
    if (m) return { kind: "depends", key: c.key, label: `${m[1] === "pr" ? "PR" : "Issue"} #${m[2]}`, until: (since, b) => since + b.othersMs };
    if (c.key === AFTER_KEY && !Number.isNaN(afterTime(c.value))) return { kind: "date", key: `${AFTER_KEY}:${c.value}`, label: `期日 ${c.value}`, until: (_since, b) => afterTime(c.value) + b.graceMs };
    if (runner) {
      const at = Date.parse(c.value);
      return { kind: "resume", key: c.key, label: `${runner[1]} の使用上限の解除`, until: (since, b) => (Number.isNaN(at) ? since + b.ownMs : at + b.graceMs) };
    }
    return { kind: "stop", key: `${s.id}:${c.key}`, label: `${c.key}: ${c.value}`, until: (since, b) => since + b.othersMs };
  });
  // a stop that names nothing to wait for and is not the person's: nothing would ever end it (a cut `ops-kit wait` with no key is `transient`)
  if (!unmet.length && (s.reason === "depends" || (s.reason === "transient" && s.op === WAIT_OP))) out.push({ kind: "stop", key: s.id, label: `${s.op}${s.target ? ` ${s.target}` : ""}`, until: (since, b) => since + b.othersMs });
  return out;
}

/** The Task's own open stops that make the wait `key` (the newest record of each): what an answer to that wait's question moves. */
export const stopsOfWait = (stops: StopRecord[], taskId: string, key: string): StopRecord[] => openStops(stops).filter((s) => s.work.taskId === taskId && stopWaits(s).some((w) => w.key === key));

type WaitMaker = Pick<StopRecord, "id" | "reason" | "op" | "target" | "conditions" | "state">;
const isOpen = (s: Pick<StopRecord, "state">) => s.state === "waiting" || s.state === "retrying";

/** The open stops (of one Task's, the newest of each) that make the wait `key`: what the question for that wait past its limit is about. */
export const stopsMakingWait = <S extends WaitMaker>(stops: S[], key: string): S[] => stops.filter((s) => isOpen(s) && stopWaits(s).some((w) => w.key === key));

/** The labels of the other waits those stops make: stopping the wait `key` resolves them all. */
export const siblingWaitLabels = (stops: WaitMaker[], key: string): string[] => [...new Set(stopsMakingWait(stops, key).flatMap((s) => stopWaits(s).filter((w) => w.key !== key).map((w) => w.label)))];

/**
 * Whether the person already stopped the wait `key` of the Task: the newest record of one of its stops is resolved, made
 * that wait before it was resolved, and carries the person's stop action, and no open stop of the Task makes that
 * wait now. Another wait of the same stop was stopped first, which resolved the whole stop, so this answer finds
 * nothing left to stop and nothing to resume. A newer open stop on the same key is still to be answered.
 */
export const stoppedWait = (stops: StopRecord[], taskId: string, key: string): boolean => {
  if (stopsOfWait(stops, taskId, key).length) return false;
  const latest = new Map<string, StopRecord>();
  for (const r of stops) latest.set(r.id, r);
  return [...latest.values()].some((s) => s.state === "resolved" && s.work.taskId === taskId && stopWaits(s).some((w) => w.key === key) && s.actions.some((a) => a.what.startsWith(WAIT_STOPPED_ACTION)));
};

/** The Task and the wait's key a wait question's id names (`waitover:<task>:<key>@<until>`, or `waitodd:` for a wait longer than usual): the key may hold `:`, never ends in `@<until>`. */
export const waitOfAskId = (id: string): { taskId: string; key: string } | null => {
  const prefix = /^wait(?:over|odd):/.exec(id)?.[0];
  if (!prefix) return null;
  const rest = id.slice(prefix.length);
  const colon = rest.indexOf(":");
  const at = rest.lastIndexOf("@");
  return colon > 0 && at > colon + 1 ? { taskId: rest.slice(0, colon), key: rest.slice(colon + 1, at) } : null;
};

/**
 * Whether the question for this wait past its limit takes the two answers: a wait that comes from a stop (a PR / an
 * Issue, a job, a date, another condition, another runner's limit) of a Task whose turn is over. A wait of a Task at
 * work (a command, the runner's output, the queue) and a planned resume take none: ending one means cutting the turn.
 */
export const answerableWait = (t: Pick<Task, "status" | "resumeAt">, w: Pick<WaitRecord, "kind" | "key">): boolean =>
  !isWorking(t, "gate") && (w.kind === "depends" || w.kind === "job" || w.kind === "date" || w.kind === "stop" || (w.kind === "resume" && RUNNER_LIMIT_KEY.test(w.key)));

export interface WaitFacts {
  task: Task;
  /** The Task's own stop records, oldest first (`Db.listStopRecords([task.id])`). */
  stops: StopRecord[];
  /** Its `ops-kit wait` commands still running. */
  files: WaitFile[];
  /** When its attached runner last gave an event; null = no runner attached. */
  lastEventAt: number | null;
  /** The hook the runner runs now, from its heartbeats (`TaskManager.lastHooks`); null = none. */
  hook?: { name: string; since: number; beatAt: number } | null;
  /** A later stage Task of the same Issue took the work over: this Task's stops are waited on by nobody any more. */
  superseded: boolean;
  /** Why the queue waits (`TaskManager.queueWait`). */
  queue: "slot" | "memory" | "promotion" | null;
  /** Why this Task's queued reply was refused at its last start (`TaskManager.queueRefusal`): it waits for that, not for the queue. */
  refusal?: string | null;
  now: number;
  bounds: WaitBounds;
}

/**
 * Everything the Task waits for now. The same facts give the same list.
 * - a running `ops-kit wait`: its own limit;
 * - a turn, or the runner's background jobs: the runner's next event, `silentMs` after the last one — unless a command
 *   wait says what the quiet is for (its limit is the limit then);
 * - an open approval, or a turn that ended needing the person: the person, `othersMs`;
 * - a planned resume: its time and `graceMs` (with a try before a long wait, the later of the two);
 * - a place in the queue: `ownMs`;
 * - of a Task stopped on its stops (the stored outcome `waits` / `needs_action`, not reviewed, and no later stage Task
 *   of its Issue has taken the work over), each unmet condition of an open stop:
 *   a PR / an Issue `othersMs` after the stop came, a job `ownMs`, a date its time and `graceMs`, another runner's limit
 *   its time and `graceMs`, anything else `othersMs`; an open stop that waits by itself with no condition, `othersMs`.
 *   A wait the person answered 待ち続ける to (the stop's action says so) counts from that answer.
 */
export function waitsOf(f: WaitFacts): WaitRecord[] {
  const { task: t, now, bounds: b } = f;
  const out: WaitRecord[] = [];
  for (const w of f.files) out.push({ kind: "command", key: `command:${w.pid}`, label: w.label, since: w.startedAt, until: w.timeoutAt, progressAt: w.stallSec === null ? null : w.progressAt, stallSec: w.stallSec });
  // a turn, or the runner's background jobs: the runner is expected to say something
  const atWork = isWorking(t, "output");
  if (atWork && t.executionMode !== "cloud" && f.lastEventAt !== null && !f.files.some((w) => !waitOver({ until: w.timeoutAt }, now))) {
    // heartbeats of a hook still arriving: the runner is working, not silent. Once they stop for `silentMs` it is the silence again.
    // Judged by the last heartbeat, not the last event: a send to the live runner moves `lastEventAt` without a heartbeat.
    if (f.hook && now - f.hook.beatAt < b.silentMs)
      out.push({ kind: "hook", key: "hook", label: f.hook.name, since: f.hook.since, until: f.hook.beatAt + b.silentMs, progressAt: f.hook.beatAt, stallSec: null });
    else out.push({ kind: "output", key: "output", label: t.status === "background" ? "裏の処理の知らせ" : "ランナーの出力", since: f.lastEventAt, until: f.lastEventAt + b.silentMs });
  }
  if (t.status === "waiting") out.push({ kind: "person", key: "approval", label: "ツールの承認", since: t.statusAt, until: t.statusAt + b.othersMs });
  else if (personWait(t) === "needs") out.push({ kind: "person", key: "person", label: "利用者の対応", since: t.statusAt, until: t.statusAt + b.othersMs });
  if (t.resumeAt !== null) {
    const at = Math.max(t.resumeAt, t.resumePlannedAt ?? 0);
    out.push({ kind: "resume", key: "resume", label: t.resumeReason ? RESUME_LABEL[t.resumeReason] : "中断からの自動再開", since: t.resumeSince ?? Math.min(t.updatedAt, t.resumeAt), until: at + b.graceMs });
  }
  if (t.queuedAt !== null) out.push({ kind: "queue", key: "queue", label: f.refusal ? `返信の開始の条件（${f.refusal}）` : QUEUE_LABEL[f.queue ?? "slot"], since: t.queuedAt, until: t.queuedAt + b.ownMs });
  if (atWork || t.status === "waiting" || t.reviewedAt !== null || f.superseded || (t.outcome !== "waits" && t.outcome !== "needs_action")) return out;
  // since when each stop has been open: its first record, or the first after it was last resolved (it came back)
  const openSince = new Map<string, number>();
  for (const r of f.stops) {
    if (r.state === "resolved") openSince.delete(r.id);
    else if (!openSince.has(r.id)) openSince.set(r.id, r.at);
  }
  for (const s of openStops(f.stops)) {
    if (s.work.taskId !== t.id) continue;
    const opened = openSince.get(s.id) ?? s.at;
    for (const { until, ...w } of stopWaits(s)) {
      // 待ち続ける: the limit counts again from the person's last answer to this wait
      const kept = waitAnswerAction(WAIT_KEPT_ACTION, w.key);
      // an answer from before the stop was resolved and came back is not an answer to this wait
      const keptAt = Math.max(0, ...s.actions.filter((a) => a.what === kept && a.at >= opened).map((a) => a.at));
      const since = Math.max(opened, keptAt);
      // a wait whose limit is a fixed time (a date, a runner's limit) would stay over after the answer: it gets one more limit from the answer too
      const again = keptAt ? keptAt + (w.kind === "resume" || w.kind === "job" ? b.ownMs : b.othersMs) : 0;
      out.push({ ...w, since, until: Math.max(until(since, b), again) });
    }
  }
  // one wait per key: two stops on the same PR are one wait, from the earlier
  const byKey = new Map<string, WaitRecord>();
  for (const w of out) {
    const had = byKey.get(w.key);
    if (!had || w.since < had.since) byKey.set(w.key, w);
  }
  return [...byKey.values()];
}

/**
 * What is stored and shown of `waitsOf`: every wait, but the runner's output only once it is over its limit — a runner
 * that keeps talking is not a wait worth a row, and its `since` moves with every event.
 */
export const shownWaits = (waits: WaitRecord[], now: number): WaitRecord[] => waits.filter((w) => w.kind !== "output" || waitOver(w, now));

/** The defaults of the settings `silentAfterMs` / `waitLimitMs` / `dependsLimitMs` (a test keeps the settings' defaults equal to these). */
export const SILENT_AFTER_MS = 10 * 60_000;
export const WAIT_LIMIT_MS = 6 * 3600_000;
export const DEPENDS_LIMIT_MS = 3 * 86_400_000;

/** The op of the stop a cut `ops-kit wait` is recorded as (its reason: `cutWaitReason`). */
export const WAIT_OP = "wait";
/** The id the look gives the stop of a cut wait (`<task>/wait/<pid>-<cut at>`), apart from a stop the Task reported itself. */
export const CUT_STOP_ID = new RegExp(`/${WAIT_OP}/\\d+-\\d+$`);
/** The note an open cut-wait stop gets when the app resumes its Task at the date the Task stopped on (`resumeDepends`): the second cut of that wait is then the person's. */
export const WAIT_WOKEN_ACTION = "期日で起こした";
/**
 * The cut-wait stops the daemon closed when it woke the Task at its time and no reply has answered yet: a person's
 * reply answers these as it answers open stops (a reply that is nobody's answer does not), and the same wait cut after
 * it is a first cut.
 */
export function wokenCutStops(records: StopRecord[]): StopRecord[] {
  const latest = new Map<string, StopRecord>();
  for (const r of records) latest.set(r.id, r);
  // "not answered yet" is since the wake: a cut record can carry a copy of an older reply's answer from the start
  return [...latest.values()].filter((r) => {
    const woke = r.actions.at(-1);
    return r.state === "resolved" && r.op === WAIT_OP && CUT_STOP_ID.test(r.id) && !!woke?.what.startsWith(WAIT_WOKEN_ACTION) && !(r.answer && r.answer.at >= (woke.at ?? 0));
  });
}
/** The note left on a Task whose turn was stopped at the second cut of the same wait. */
export const WAIT_REPEATED_NOTE = "同じ待ちが 2 回切れたので止めました（返信すると続けます）";

/** How often the watch looks. */
export const WAIT_CHECK_MS = 30_000;

export interface WaitWatchDeps {
  db: Db;
  tasks: Pick<TaskManager, "lastEvents" | "lastHooks" | "queueWait" | "queueRefusal" | "recordStop" | "record" | "abort">;
  dir: string;
  bounds: () => WaitBounds;
  broadcastTask: (task: Task) => void;
  alive?: (pid: number) => boolean;
}

/**
 * One look at every wait: the waits of each Task that can have one are worked out again and stored when they changed
 * (the screens are told), and each `ops-kit wait` cut since the last look becomes a stop of its Task (`cutWaitReason`).
 * The same wait cut again with no answer from the person in between is recorded as an exhausted decision and the turn
 * is stopped: a Task must not go back into the wait it was just cut from without being told to.
 */
/**
 * One Task's waits worked out again and stored when they changed (the screens are told): what the watch does for each
 * Task it looks at, and what an answer to a wait's question does at once, so the question does not stay until the next look.
 */
export function refreshTaskWaits(deps: Pick<WaitWatchDeps, "db" | "broadcastTask" | "bounds">, task: Task, extra: Pick<WaitFacts, "files" | "lastEventAt" | "hook" | "queue" | "refusal">, now: number): void {
  const { db } = deps;
  const issue = issueOf(task);
  const superseded = issue !== null && db.lastStageTask(task.workspaceId!, issue)?.id !== task.id;
  const waits = task.archivedAt !== null ? [] : shownWaits(waitsOf({ task, stops: db.listStopRecords([task.id]), ...extra, superseded, now, bounds: deps.bounds() }), now);
  if (JSON.stringify(waits) === JSON.stringify(task.waits ?? [])) return;
  db.setTaskWaits(task.id, waits);
  const next = db.getTask(task.id);
  if (next) deps.broadcastTask(next);
}

/**
 * The reason of the stop a cut wait becomes, by what the wait was for: one with keys has another side that ends
 * (`depends`: the Task is resumed when it does, and asked about at the wait limit if it does not), one with no key
 * that is not for the person's answer is a plain failure to try again (`transient`), and a wait for the person's own
 * answer stays `decision`.
 */
export const cutWaitReason = (file: WaitFile): "depends" | "transient" | "decision" => (file.keys.length ? "depends" : waitsOnPerson(file.label) ? "decision" : "transient");

export async function checkWaits(deps: WaitWatchDeps, now: number): Promise<void> {
  const { db, tasks } = deps;
  const { waiting, cut } = readWaitFiles(deps.dir, deps.alive);
  for (const { file, path } of cut) {
    rmSync(path, { force: true });
    const task = db.getTask(file.taskId);
    // a wait file names its Task itself: one that names another machine's Task is not acted on here
    if (!task || otherMachineOf(task)) continue;
    // the cut before this one of the same wait (same work, same label), as the look recorded it — not a stop the Task
    // reported itself about the same wait — unless the person answered it since: then this is a first cut again. A
    // resolved stop is a first cut again, but for one the daemon resolved (no 止める) because its keys ended, when this
    // same Task waits again on nothing but those ended keys: that wait can only be cut again, and the daemon would
    // resume it again. A reply of the person marks no stop resolved that way, so that one stays the second cut after a reply
    // too; it does mark the stop the daemon closed when it woke the Task (wokenCutStops)
    const prior = stopRecordsFor(db, task).filter((r) => r.op === WAIT_OP && r.target === file.label && CUT_STOP_ID.test(r.id));
    // the newest cut by when it first came: a reply that marks an older one writes it again, after the newer
    const newest = [...new Set(prior.map((r) => r.id))].at(-1);
    const last = prior.filter((r) => r.id === newest).at(-1);
    const lastCame = last ? prior.find((r) => r.id === last.id)!.at : 0;
    const answered = !!last?.answer?.ref.startsWith("seq:") && last.answer.at >= lastCame;
    const ended = !!last && last.state === "resolved" && last.reason === "depends" && last.work.taskId === task.id && !last.actions.some((a) => a.what.startsWith(WAIT_STOPPED_ACTION)) && file.keys.length > 0 && file.keys.every((k) => last.conditions.some((c) => c.key === k && c.met));
    const woken = !!last && last.state === "resolved" && last.actions.some((a) => a.what.startsWith(WAIT_WOKEN_ACTION));
    const repeated = !!last && !answered && (last.state !== "resolved" || ended || woken);
    // the second cut is the person's to decide whatever the wait was for, as it always was: a depends or transient stop
    // would wait on its own and leave the person unasked
    const reason = repeated ? "decision" : cutWaitReason(file);
    const r = tasks.recordStop(task.id, {
      // a new id each time: the same wait cut again is the series stopping again, not an update of the first stop
      id: `${WAIT_OP}/${file.pid}-${file.cut!.at}`,
      op: WAIT_OP,
      target: file.label,
      reason,
      evidence: `待ちが${file.cut!.reason === "stalled" ? `無進捗（${file.stallSec} 秒）` : `上限（${spanText(file.timeoutAt - file.startedAt)}）`}で切れた`,
      safety: "unknown",
      conditions: reason === "depends" ? file.keys.map((key) => ({ key, value: "open", met: false })) : [],
      actions: [],
      state: repeated ? "exhausted" : "waiting",
    });
    if (!r.ok || !repeated) continue;
    const cur = db.getTask(task.id);
    if (cur && isWorking(cur, "gate")) {
      tasks.record(task.id, { t: "status", text: `${WAIT_REPEATED_NOTE}: ${file.label}` });
      await tasks.abort(task.id).catch((e) => console.error(`[waits] task ${task.id}: the turn was not stopped: ${String((e as Error)?.message ?? e)}`));
    }
  }
  const lastEvents = tasks.lastEvents();
  const hooks = tasks.lastHooks();
  const queue = tasks.queueWait();
  const candidates = new Map<string, Task>();
  // a Task stopped on its stops is looked at while the daemon still resumes it (STOP_WAITS_MS after its last change);
  // once a wait of it is stored it stays in the look until that wait ends, so a wait the daemon gave up on is not dropped unseen
  for (const t of [...db.listTasksWithWaits(), ...db.listTasksOnStops(now - STOP_WAITS_MS), ...db.listTasksWithResume(), ...db.listQueuedTasks(), ...db.listTasksByStatus("waiting")]) candidates.set(t.id, t);
  for (const id of [...lastEvents.keys(), ...waiting.keys()]) {
    const t = candidates.has(id) ? null : db.getTask(id);
    if (t && !otherMachineOf(t)) candidates.set(id, t);
  }
  const bounds = deps.bounds();
  for (const task of candidates.values()) refreshTaskWaits({ ...deps, bounds: () => bounds }, task, { files: waiting.get(task.id) ?? [], lastEventAt: lastEvents.get(task.id) ?? null, hook: hooks.get(task.id) ?? null, queue, refusal: tasks.queueRefusal(task.id) }, now);
}
