import type { Ask, BacklogItem } from "@switchboard/protocol";
import { heldByUnconfirmed, isWaiting, notResumed } from "./backlog-pick.ts";

/**
 * Which PBIs a question holds (`Ask.holds`), and which questions are not urgent. Worked out each time from the stored
 * items, never stored.
 */

/** The numbers a question is about: its PBI, the Issue it is asked on and its stage Task's Issue. */
export const askNumbers = (a: Ask): Set<number> => new Set([a.pbi?.number, a.issue?.number, a.task?.stageIssue].filter((n): n is number => typeof n === "number"));

/**
 * Of the PBIs that name the question (`unblocks` and `waiting`), those that go on with no hand of the person once it is
 * done: one with a user check left is the same flow going on, one put on hold, with a decision open or held by another
 * question whose recommendation is not confirmed waits for the person all the same, as does one whose last stage Task
 * waits for a reply or stopped the same way again; one with another prerequisite or wait unmet, or a date not come, does
 * not start yet. A PBI that names none of the question's numbers itself is not added.
 */
export function holdsOf(a: Ask, items: BacklogItem[]): Ask["holds"] {
  const own = askNumbers(a);
  return [...a.unblocks, ...a.waiting].filter((p) => {
    const i = items.find((x) => x.workspaceId === a.workspace?.id && x.number === p.number);
    if (!i || i.userChecks?.length || i.onHold || i.stage === "needs-decision") return false;
    if (heldByUnconfirmed(i) && i.unconfirmed.some((n) => !own.has(n))) return false;
    // the item as it is once the question's work is done, judged as the queue judges it; what the gate holds it for now is
    // let go by that work's end, which is an event
    const met = <T extends { number: number; state: string }>(w: T): T => (own.has(w.number) ? { ...w, state: "met" } : w);
    const then: BacklogItem = { ...i, waits: i.waits.map(met), prereqs: i.prereqs.map(met), autoHeld: null };
    return !isWaiting(then) && !notResumed(then);
  });
}

/**
 * A question nothing is urged about again: no question was found in it, or it needs the person's hands and holds no work
 * that would go on by itself. One with no tier is as one answerable now.
 */
export const quietAsk = (a: Ask): boolean => a.tier === "none" || (a.tier === "hands" && a.holds.length === 0);
