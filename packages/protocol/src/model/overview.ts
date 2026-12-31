import { z } from "zod";
import { RunnerId } from "../events.ts";
import { WaitKind } from "./waits.ts";
import { JobKind, JobStatus } from "./job.ts";
import { BacklogAction } from "./shared.ts";

/** One child Task of the Issue a Task runs, with the stored pull requests that name it and when this Task's record first and last named it. */
export const OverviewChild = z.object({
  number: z.number().int(),
  title: z.string(),
  closed: z.boolean(),
  pulls: z.array(z.object({ number: z.number().int(), state: z.enum(["OPEN", "CLOSED", "MERGED"]) })),
  /** The first and last time the Task's record named this child (ms); null = never named. */
  firstAt: z.number().nullable(),
  lastAt: z.number().nullable(),
  /** The open child the record named last. At most one child has it. */
  current: z.boolean(),
});
export type OverviewChild = z.infer<typeof OverviewChild>;

/** The stored Backlog content of the Issue a Task runs: the sections' own words, not a summary. */
export const OverviewBacklog = z.object({
  number: z.number().int(),
  kind: z.enum(["pbi", "task", "request"]),
  aim: z.string(),
  criteria: z.array(z.object({ n: z.number().int(), checked: z.boolean(), text: z.string() })),
  children: z.array(OverviewChild),
  /** When the stored Issue was last read from the service (ms); null = never read as current. */
  fetchedAt: z.number().nullable(),
});
export type OverviewBacklog = z.infer<typeof OverviewBacklog>;

export const OverviewNotable = z.object({
  ts: z.number(),
  seq: z.number(),
  kind: z.enum(["stop", "denied", "error", "user", "tool-failures"]),
  text: z.string(),
});
export type OverviewNotable = z.infer<typeof OverviewNotable>;

export const OverviewTurn = z.object({
  n: z.number().int(),
  startedAt: z.number(),
  /** null = the turn is running. */
  endedAt: z.number().nullable(),
  tools: z.number().int(),
  request: z.string(),
  result: z.string(),
  endedBy: z.enum(["ok", "error", "aborted", "stop"]).nullable(),
});
export type OverviewTurn = z.infer<typeof OverviewTurn>;

/** What a cheap model wrote after reading the Task's record: where the work is, what is next, what is done, and when the approach changed. */
export const OverviewSummary = z.object({
  now: z.string(),
  next: z.string(),
  done: z.array(z.string()).max(5),
  /** `at` is "HH:MM" as the record shows it, or "" when the model gave none. */
  changes: z.array(z.object({ at: z.string(), text: z.string() })),
  /**
   * What the person is asked in the last reply and the answers that can be sent as it is (0 to 4), read at the end of a turn only (with a background and a recommendation where the reply writes them);
   * null = the reply asks nothing, absent = the reply was not read (a summary made mid-turn, or before this was read).
   */
  ask: z.object({
    question: z.string(),
    choices: z.array(z.string()),
    /** What it is about and the choice the reply recommends with why: only as the reply says them. */
    background: z.string().optional(),
    recommendation: z.object({ choice: z.string(), why: z.string() }).optional(),
    /** Present and true when the person has to prepare, do or check something outside the screen before answering. */
    hands: z.boolean().optional(),
  }).nullable().optional(),
});
export type OverviewSummary = z.infer<typeof OverviewSummary>;

/** The newest summary of a Task as stored: `seq` is the last record it read; `error` is why the last try failed (`summary` then stays the one before it). */
export const StoredTaskSummary = z.object({
  summary: OverviewSummary.nullable(),
  seq: z.number().int(),
  at: z.number(),
  by: z.object({ runner: RunnerId, model: z.string() }).nullable(),
  error: z.string().nullable(),
  errorAt: z.number().nullable(),
});
export type StoredTaskSummary = z.infer<typeof StoredTaskSummary>;

/**
 * One step of the way from a Task's wait to what holds it, as the record gives it (core's wait-chain.ts): a kind and values,
 * never a sentence (the screen words it). `task` = a Task on the way, in the list's four states; `wait` = what the Task waits
 * for (`url` = the PR / Issue, null = none stored); `job` = a job it asked for (`position` = its place among the runs waiting
 * for a heavy slot, from 1; null = not waiting for one); `holder` = a run using a slot (`taskId` null = no Task named); `ask` =
 * the person is asked: open the Task that holds the question, or the Issue when no Task does; `pbi` = the PBI the way
 * ends at when no Task holds it any more (`status` = its stored Project Status, null = none; `unchecked` = its unchecked
 * acceptance criteria; `url` = its Issue, null = no web page); `end` = nothing more is known
 * (`unknown`), the way came back to a Task already on it (`loop`), or the steps' limit was reached (`depth`).
 */
export const ChainStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task"), taskId: z.string(), title: z.string(), state: z.enum(["needs", "active", "waits", "ended"]), since: z.number() }),
  z.object({ kind: z.literal("wait"), wait: z.object({ kind: WaitKind, key: z.string(), label: z.string(), since: z.number() }), url: z.string().nullable() }),
  z.object({ kind: z.literal("job"), id: z.number().int(), jobKind: JobKind, pr: z.number().int(), status: JobStatus, position: z.number().int().nullable(), since: z.number(), endedAt: z.number().nullable(), verdict: z.enum(["none", "normal", "long"]) }),
  z.object({ kind: z.literal("holder"), name: z.string(), taskId: z.string().nullable(), title: z.string().nullable(), since: z.number() }),
  z.object({ kind: z.literal("ask"), taskId: z.string().nullable(), url: z.string().nullable() }),
  z.object({ kind: z.literal("pbi"), number: z.number().int(), title: z.string(), url: z.string().nullable(), status: z.string().nullable(), unchecked: z.number().int() }),
  z.object({ kind: z.literal("end"), why: z.enum(["unknown", "loop", "depth"]) }),
]);
export type ChainStep = z.infer<typeof ChainStep>;

/** The way from one wait of a Task (`key`: the wait's key) to what holds it, the Task's own wait first. */
export const WaitChain = z.object({ /** What the way starts from: the Task's own wait, or the wait of the PBI the Task ran (it is the newest stage Task and has ended). */ from: z.enum(["task", "pbi"]).default("task"), key: z.string(), steps: z.array(ChainStep) });
export type WaitChain = z.infer<typeof WaitChain>;

/**
 * What a Task is to the development flow: a stage of the Issue `issue`, a request about it that is no stage, or a request
 * of no stage and no Issue from the conductor's conversation.
 */
export const OverviewKind = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("stage"), issue: z.number().int(), action: BacklogAction }),
  z.object({ kind: z.literal("about"), issue: z.number().int() }),
  z.object({ kind: z.literal("plain") }),
]);
export type OverviewKind = z.infer<typeof OverviewKind>;

/** `GET /api/tasks/:id/overview`: the Task's situation, built from its whole record each time it is asked for. */
export const TaskOverview = z.object({
  what: z.object({
    firstRequest: z.string(),
    /** null = none of the three (nothing is said). */
    kind: OverviewKind.nullable(),
    runner: RunnerId,
    model: z.string().nullable(),
    backlog: OverviewBacklog.nullable(),
    /** The Task runs an Issue but none is stored for it: `firstRequest` stands in. */
    backlogMissing: z.boolean(),
  }),
  /** Only while the Task is working. */
  now: z.object({
    turn: z.number().int(),
    lastTool: z.object({ name: z.string(), summary: z.string(), ts: z.number() }).nullable(),
    lastSaid: z.object({ text: z.string(), ts: z.number() }).nullable(),
  }).nullable(),
  counts: z.object({
    turns: z.number().int(),
    tools: z.number().int(),
    toolFailures: z.number().int(),
    elapsedMs: z.number(),
    waitedMs: z.number(),
    stops: z.number().int(),
    denials: z.number().int(),
  }),
  notable: z.array(OverviewNotable),
  turns: z.array(OverviewTurn),
  /** The seq of the last record read. */
  lastSeq: z.number().int(),
  /** The stored summary; null = none was made yet. */
  summary: StoredTaskSummary.nullable(),
  /** Tool calls recorded after the summary's `seq` (all of them when there is no summary). */
  sinceSummary: z.number().int(),
  /** The way from each of the Task's waits for a PR, an Issue, a job, a date or a stop to what holds it; made from the record only, never from the summary. */
  chains: z.array(WaitChain),
  /** The jobs its open stops' `job#<id>` conditions name, as the jobs table records them now (never the stop's own sentence); empty = none named. `startedAt` is the job's start (ms). `position` is its place in the line for a heavy-process slot (1 = next), null when it is not waiting for one (`memoryOnly`, ended, or the slots' state cannot be read). */
  jobs: z.array(z.object({ id: z.number().int(), kind: JobKind, pr: z.number().int(), status: JobStatus, startedAt: z.number(), endedAt: z.number().nullable(), position: z.number().int().positive().nullable(), verdict: z.enum(["none", "normal", "long"]) })),
  /**
   * For a 要対応 stage Task: the queued PBIs its PBI holds back (`pbis`), by what (`refs`, a holder's `ref`), from the queue's
   * record; `at` = when the queue counted them (ms). null = none, the Task is no such Task, or the queue is disabled.
   */
  holding: z.object({ pbis: z.array(z.number().int()), refs: z.array(z.string()), at: z.number() }).nullable(),
  /** A stop report the Task wrote in its last turn that could not be read (`at` ms); null = none. */
  stopUnread: z.object({ at: z.number(), why: z.string() }).nullable(),
});
export type TaskOverview = z.infer<typeof TaskOverview>;
