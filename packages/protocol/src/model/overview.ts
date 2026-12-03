import { z } from "zod";
import { RunnerId } from "../events.ts";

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

/** `GET /api/tasks/:id/overview`: the Task's situation, built from its whole record each time it is asked for. */
export const TaskOverview = z.object({
  what: z.object({
    firstRequest: z.string(),
    stage: z.string().nullable(),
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
});
export type TaskOverview = z.infer<typeof TaskOverview>;
