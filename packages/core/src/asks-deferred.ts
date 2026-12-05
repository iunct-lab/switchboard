import type { Ask } from "@switchboard/protocol";

/** The setting that keeps the confirmations the person put off ("あとで"): question id → when (ms). */
export const LATER_KEY = "asks.later";
export type Later = Record<string, number>;

const isPersons = (a: Ask) => a.needs === "person" && (a.state === "open" || a.state === "held");

/**
 * Marks the person's open or held questions that cannot be answered now (`Ask.deferred`); `needs` stays `person`.
 * - due: a confirmation before its 期日 (marked where it is read); it takes no answer.
 * - later: a confirmation whose id is in `later`; held, and it takes the same answers as before (a hold takes it back).
 * - blocked: a stop or check no answer can reach (no answer kinds) because a PR / Issue or a condition still stands
 *   in the way. One only the runner refused has no mark: the person acts on it (a login, say). A Task's question has
 *   no mark either while any open question of that Task carries a grant (a merge permission), whatever stands in its
 *   way: a question about safety stays in view. That is read from `before`, the questions as they were before
 *   `dedupeAsks` folded a Task's stops into one — the fold drops the grant of a stop that takes no answer.
 * Nothing but a confirmation is ever `later`: an approval, a stop, a decision and a question with a grant stay as they are.
 */
export function withDeferred(asks: Ask[], later: Later, before: Ask[] = asks): Ask[] {
  const hasGrant = (a: Ask) => !!a.grant || a.grants.some(Boolean);
  const granted = new Set(before.filter((a) => isPersons(a) && hasGrant(a) && a.task).map((a) => a.task!.id));
  return asks.map((a) => {
    if (!isPersons(a)) return a;
    if (a.deferred === "due") return { ...a, answers: [] };
    if (a.kind === "confirmation" && later[a.id] !== undefined) return { ...a, state: "held", deferred: "later" };
    if ((a.kind === "stop" || a.kind === "check") && !hasGrant(a) && !(a.task && granted.has(a.task.id)) && a.answers.length === 0 && a.blockers.some((b) => b.kind === "depends" || b.kind === "condition")) return { ...a, deferred: "blocked" };
    return a;
  });
}

/**
 * The `later` setting after the person put a confirmation off (`release` false) or took it back (true). Ids that are not in
 * `present` (the questions there are now) are dropped, so a confirmation that was checked off leaves nothing behind.
 */
export function setLater(later: Later, ask: Pick<Ask, "id">, release: boolean, now: number, present: ReadonlySet<string>): Later {
  const next: Later = {};
  for (const [id, at] of Object.entries(later)) if (present.has(id) && id !== ask.id) next[id] = at;
  if (!release) next[ask.id] = now;
  return next;
}
