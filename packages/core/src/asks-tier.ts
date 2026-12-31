import { myTurnAsks, type Ask, type StopSummary } from "@switchboard/protocol";
import { stopReasonOf, type SummaryAsk } from "./asks.ts";
import { NEEDS_PERSON } from "./stops.ts";

/**
 * Which tier a question of the person's turn is in (`Ask.tier`): answerable now, needs their hands first, or no question
 * found. It is worked out each time from the questions themselves and what the summary read, never stored.
 */

/** `read`, called once for each id: the value is kept, undefined included. */
export function onceEach<T>(read: (id: string) => T): (id: string) => T {
  const kept = new Map<string, T>();
  return (id) => {
    if (!kept.has(id)) kept.set(id, read(id));
    return kept.get(id)!;
  };
}

export interface TierFacts {
  /** What the summary read the person is asked in a Task's last reply: null = it read that reply and nothing is asked, undefined = it has not read it. */
  summaryAsk: (taskId: string) => SummaryAsk | null | undefined;
}

/** The keys a question is about, in its Workspace: its PBI, the Issue it is asked on and its stage Task's Issue. */
const keysOf = (a: Ask): string[] => [a.pbi?.number, a.issue?.number, a.task?.stageIssue].filter((n) => typeof n === "number").map((n) => `${a.workspace?.id}#${n}`);

function tierOf(a: Ask, confirming: ReadonlySet<string>, { summaryAsk }: TierFacts): NonNullable<Ask["tier"]> {
  // what allows something is always answerable now: hiding it behind another tier could leave it unseen
  if (a.kind === "approval" || a.questions.length > 0 || a.grant !== null || a.grants.some((g) => g !== null)) return "now";
  if (a.kind === "confirmation") return "hands";
  if (a.kind === "wait" && a.wait) return a.wait.key.endsWith(":user") ? "hands" : "now";
  if (a.kind !== "stop" && a.kind !== "check") return "now";
  if (a.kind === "stop" && a.answers.length === 0 && a.blockers.some((b) => b.kind === "runner")) return "hands";
  // a stop for a permission with no sentence to press still asks to be allowed
  const reason = stopReasonOf(a) as StopSummary["reason"] | null;
  if (reason === "permission") return "now";
  if (keysOf(a).some((k) => confirming.has(k))) return "hands";
  const read = a.task ? summaryAsk(a.task.id) : undefined;
  if (read?.hands) return "hands";
  // only a reply the summary read and found nothing asked in: one not read yet stays answerable now
  if (read === null && a.choices.length === 0 && !(reason !== null && NEEDS_PERSON.has(reason))) return "none";
  return "now";
}

/** The questions with their tier: the ones of the person's turn get one, the others null. None is added or dropped. */
export function withTier(asks: Ask[], facts: TierFacts): Ask[] {
  const mine = new Set(myTurnAsks(asks));
  // every unanswered confirmation counts, one the person put off too
  const confirming = new Set(asks.filter((a) => a.kind === "confirmation" && a.pbi && (a.state === "open" || a.state === "held")).map((a) => `${a.workspace?.id}#${a.pbi!.number}`));
  return asks.map((a) => ({ ...a, tier: mine.has(a) ? tierOf(a, confirming, facts) : null }));
}
