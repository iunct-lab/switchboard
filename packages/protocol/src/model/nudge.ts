import { z } from "zod";

/**
 * What moved that the person is told about: a Task ended (`done`) or failed, a question became theirs (`turn`), a Task is
 * stalled (a wait past its limit, or stopped again after being woken), or the backlog queue starts nothing.
 */
export const NudgeKind = z.enum(["done", "turn", "failed", "stalled", "queue"]);
export type NudgeKind = z.infer<typeof NudgeKind>;

/** One line telling the person that something moved. Reading it or closing it changes no Task, question or permission. */
export const Nudge = z.object({
  /** `<kind>:<question id>` for turn / stalled / queue, `<kind>:<Task id>@<statusAt>` for done / failed. */
  id: z.string(),
  kind: NudgeKind,
  taskId: z.string().nullable(),
  /** The question it is about; null for done / failed. */
  askId: z.string().nullable(),
  scheduleId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  /** The question, the reason of the failure, or the head of the last reply, on one line. */
  detail: z.string(),
  /** Of a Task a schedule or the app's own stage start began. */
  auto: z.boolean(),
  /** When what it tells of happened (ms). */
  at: z.number(),
  /** When it was last raised (ms). */
  raisedAt: z.number(),
  /** How many times it was raised. */
  raises: z.number().int().positive(),
  /** When the person opened it (ms); null = unread. */
  readAt: z.number().nullable(),
  /** When the person closed it, or the app did because what it tells of moved on (ms); null = open. */
  doneAt: z.number().nullable(),
});
export type Nudge = z.infer<typeof Nudge>;

/** GET /api/conductor/nudges: the open ones, newest raised first. `unread` counts the ended Tasks that ran by themselves as one. */
export const NudgeList = z.object({ nudges: z.array(Nudge), unread: z.number().int().min(0) });
export type NudgeList = z.infer<typeof NudgeList>;

/** POST /api/conductor/nudges/read and /done. */
export const NudgeIds = z.object({ ids: z.array(z.string().min(1)).min(1).max(2_000) });
export type NudgeIds = z.infer<typeof NudgeIds>;

/**
 * The conditions of a way of telling. `kinds`, `workspaceId` and `schedule` (of a Task a schedule ran) narrow the nudges
 * it is about. Of those, `streak` hides a schedule's failures until that many in a row, `only: "morning"` hides all of
 * them and leaves them to the morning's patrol. With neither it hides nothing.
 */
export const NotifyWhen = z.strictObject({
  kinds: z.array(NudgeKind).min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  schedule: z.literal(true).optional(),
  streak: z.number().int().min(2).max(20).optional(),
  only: z.literal("morning").optional(),
});
export type NotifyWhen = z.infer<typeof NotifyWhen>;

/** What the person decided to be told of. It hides lines and patrols' words only, never a question or a permission. */
export const NotifyRule = z.object({ id: z.string(), text: z.string(), when: NotifyWhen.nullable(), at: z.number() });
export type NotifyRule = z.infer<typeof NotifyRule>;

/** GET /api/conductor/rules (oldest first), and what DELETE /api/conductor/rules/:id leaves. */
export const NotifyRuleList = z.object({ rules: z.array(NotifyRule) });
export type NotifyRuleList = z.infer<typeof NotifyRuleList>;
