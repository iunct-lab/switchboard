import { z } from "zod";
import { BacklogAction } from "./shared.ts";

/** Of a section: how many there are; the list beside it holds the first 20. */
const count = z.number().int().min(0);

const PbiRef = z.object({ workspaceId: z.string(), number: z.number().int(), title: z.string() });

export const WatchQueueWorkspace = z.object({
  workspaceId: z.string(),
  name: z.string(),
  /** Queued items a stage Task is on. `action` is the stage. */
  running: z.object({ count, tasks: z.array(PbiRef.extend({ action: BacklogAction, taskId: z.string() })) }),
  /** What the queue starts next here, with the stage; null = nothing. */
  next: PbiRef.extend({ action: BacklogAction }).nullable(),
  /** Queued items at rest for a decision, a prerequisite, an overlap or the gate; `why` in the words of the queue's record. */
  stopped: z.object({ count, items: z.array(PbiRef.extend({ why: z.string() })) }),
  /** How many questions of the workspace wait for the person. */
  asks: z.number().int().min(0),
});
export type WatchQueueWorkspace = z.infer<typeof WatchQueueWorkspace>;

/**
 * GET /api/conductor/watch: what the conductor watches, from the app's own records. `at` is when the backlog behind
 * `queue` and `stalled` was read (ms); null = not read yet since the daemon started, and both are empty. The other
 * sections are of the time of the request.
 */
export const ConductorWatch = z.object({
  at: z.number().nullable(),
  queue: z.object({ enabled: z.boolean(), stalledSince: z.number().nullable(), workspaces: z.array(WatchQueueWorkspace) }),
  working: z.object({ count, tasks: z.array(z.object({ taskId: z.string(), title: z.string(), workspaceId: z.string().nullable(), status: z.string(), since: z.number() })) }),
  stalled: z.object({ count, tasks: z.array(z.object({ taskId: z.string(), title: z.string(), workspaceId: z.string().nullable(), detail: z.string(), at: z.number() })) }),
  /** Enabled schedules whose last Task failed, or that keep stopping at one place. `streak`: how many times in a row. */
  schedules: z.object({ count, failed: z.array(z.object({ scheduleId: z.string(), title: z.string(), workspaceId: z.string(), taskId: z.string(), streak: z.number().int().positive(), why: z.string(), at: z.number() })) }),
  /** The Tasks asked for through the conductor: those not over, and those over within a day. */
  asked: z.object({ count, tasks: z.array(z.object({ taskId: z.string(), title: z.string(), workspaceId: z.string().nullable(), status: z.string(), ended: z.boolean(), at: z.number() })) }),
});
export type ConductorWatch = z.infer<typeof ConductorWatch>;

/**
 * The conductor's patrols: when it last looked around, when it looks next (null = this daemon starts none) and why the last
 * one failed (null = it did not).
 */
export const PatrolState = z.object({ lastAt: z.number().nullable(), nextAt: z.number().nullable(), error: z.string().nullable() });
export type PatrolState = z.infer<typeof PatrolState>;

/** What `GET /api/conductor/watch` answers. */
export const ConductorWatchReply = ConductorWatch.extend({ patrol: PatrolState });
export type ConductorWatchReply = z.infer<typeof ConductorWatchReply>;
