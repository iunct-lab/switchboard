import { z } from "zod";
import type { AgentEvent } from "../events.ts";
import { NotifyWhen } from "./nudge.ts";

/**
 * One operation the conductor asks the app for, written in its reply as a `switchboard-conduct` fence. The app carries it
 * out after the turn (the conductor itself writes nothing). Strict: a key that is none of these refuses the whole fence.
 */
const id = z.string().min(1);
const text = z.string().trim().min(1).max(20_000);
/** The longest fence read, in characters: the longest text with its escapes, and the rest of the operation. */
export const MAX_CONDUCT_FENCE = 60_000;
/** Every one of them is written out to each turn and patrol of the conductor. */
export const MAX_NOTIFY_TEXT = 200;
/** How many questions, or Issues of questions, one `show` names at most. */
const MAX_SHOW = 20;
export const ConductOp = z.union([
  /**
   * Puts questions, with their buttons, into the conversation; nothing is answered. An item is one question, or every
   * question of one Issue. `choice`: the one the person already said in words, shown as chosen for them to press.
   */
  z.strictObject({
    op: z.literal("show"),
    items: z.array(z.union([z.strictObject({ ask: id, choice: text.optional() }), z.strictObject({ workspaceId: id, issue: z.number().int().positive() })])).min(1).max(MAX_SHOW),
  }),
  /** A choice of the question `ask`: its whole line, or its short head (`A`). */
  z.strictObject({ op: z.literal("answer"), ask: id, choice: text }),
  z.strictObject({ op: z.literal("answer"), ask: id, text }),
  /** A check of the person's own, or a question the work went on from: true = checked / the recommendation stands, false = not so (`text` says why). */
  z.strictObject({ op: z.literal("answer"), ask: id, confirm: z.boolean(), text: text.optional() }),
  z.strictObject({ op: z.literal("request"), workspaceId: id, text }),
  /** A stage of the request or PBI `issue`, as its Backlog row's button starts it; with `advance` the app picks the stage. */
  z.strictObject({ op: z.literal("stage"), workspaceId: id, issue: z.number().int().positive(), do: z.enum(["advance", "check", "close"]), text }),
  /** A Task of no stage; `issue`: the request or PBI it is about. */
  z.strictObject({ op: z.literal("start"), workspaceId: id, text, issue: z.number().int().positive().optional() }),
  z.strictObject({ op: z.literal("send"), taskId: id, text }),
  /** What the person decided to be told of, in their words; `when`: the words as conditions the app can hold the nudges to. */
  z.strictObject({ op: z.literal("notify"), text: text.max(MAX_NOTIFY_TEXT), when: NotifyWhen.optional() }),
]);
export type ConductOp = z.infer<typeof ConductOp>;

/** One fence read: the operation, or why its body is not one — a broken fence is told in the conversation, not dropped. */
export type ConductFence = { ok: true; op: ConductOp } | { ok: false; why: string };

export function readConductFence(json: string): ConductFence {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { ok: false, why: "JSON として読めません" };
  }
  const r = ConductOp.safeParse(value);
  return r.success ? { ok: true, op: r.data } : { ok: false, why: "形に合いません" };
}

/**
 * Whether an event of the conductor's Task is something that arrived for the person: the end of a reply, and every record
 * the app puts into the conversation (`conduct.*`, kinds added later included) but the line where it is parted. What the
 * person wrote is not.
 */
export function countsAsUnread(ev: AgentEvent): boolean {
  return ev.t === "session.end" || (ev.t.startsWith("conduct.") && ev.t !== "conduct.cut");
}

/**
 * How far the person has seen the conductor's conversation: `readSeq` is the number of its event up to which they have,
 * `unread` how many of what arrived lies after it. `taskId` is null while there is no conversation.
 */
export const ConductorRead = z.object({ taskId: z.string().nullable(), readSeq: z.number().int().min(0), unread: z.number().int().min(0) });
export type ConductorRead = z.infer<typeof ConductorRead>;
