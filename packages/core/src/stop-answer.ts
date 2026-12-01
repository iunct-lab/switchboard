import type { Ask, AskAnswer, StopRecord } from "@switchboard/protocol";
import { stopAskId } from "./asks.ts";
import { NEEDS_PERSON, reduceStops, stopKey } from "./stops.ts";

/** The grant a stop shows on its question (as the list gives it): only a stop that waits for the person shows one. */
const shownGrant = (s: { reason: StopRecord["reason"]; grant?: string | null }): string | null => (NEEDS_PERSON.has(s.reason) ? (s.grant ?? null) : null);

/**
 * The one check of an answer to a Task's stop against the stop as its records say it now: which of the Task's stops
 * the answer is an answer to, or null when the question the person saw is no longer the one that stands — nothing is
 * then sent or recorded. Asked when the answer comes in, again once the head of a PR is read, and last right before the
 * reply is handed to the Task (the grant is recorded after that), with the Task's records read anew each time.
 *
 * `ask` = the question as listed when the answer came in; `answer` = what was sent for it. The grant the person saw is
 * the one the answer carries (`grant`), or for any other answer the one the screen sent with it (`seenGrant`, null =
 * it showed none; left out = the listed question's own, for a caller that is not a screen). It has to be the listed
 * question's grant, and:
 *  - a stop's own question (`stop:`): the series' newest stop still has this id (its op, reason and grant did not move —
 *    the id names the time they took their present form), is not resolved, and shows that same grant. This also tells
 *    apart two grants that came within one millisecond, which share an id. A stop with no grant of its own that
 *    another stop of the Task folded into carries that stop's grant, checked as on a folded question below;
 *  - a question the stop folded into (a check, whose id does not move with the stop): a pressed grant needs a stop that
 *    still asks the person and shows that grant. An answer in words needs its `seenGrant` to be the grant the check shows now and still asked, and answers the stops that were there showing no grant or that grant.
 * A pressed grant also needs the stop to be still asking (not answered meanwhile).
 * The returned test is `tasks.send`'s `answers`: for a pressed grant the stops that show that grant (the stop's own
 * series, or, folded, the Task's stops that say the same grant) and no other — the card's own stop, which asked
 * something else, stays open; for words to a stop's question (or to a check) the stops that were there when the answer
 * came in (`there`, their ids) and only those, so a stop that came while the reply was sent stays open. A stop that
 * changed meanwhile and shows another grant stays open too.
 */
export function stopsAnswered(ask: Pick<Ask, "id" | "kind" | "grant">, answer: AskAnswer, records: StopRecord[], there?: ReadonlySet<string>, seenGrant?: string | null): ((s: StopRecord) => boolean) | null {
  const pressed = answer.kind === "grant";
  const seen = answer.kind === "grant" ? answer.grant : (seenGrant === undefined ? ask.grant : seenGrant);
  if (seen !== ask.grant || (pressed && seen === null)) return null;
  const was = (r: StopRecord) => !there || there.has(r.id);
  const asking = (s: ReturnType<typeof reduceStops>[number]) => s.next === "decide" && !s.answered;
  if (ask.kind === "stop") {
    const all = reduceStops(records);
    const s = all.find((x) => stopAskId(x) === ask.id);
    if (!s || s.state === "resolved") return null;
    const own = (r: StopRecord) => stopKey(r) === s.key && (r.grant ?? null) === s.grant;
    // the card is all the Task asks folded into one (`dedupeAsks`): besides this stop, words are to the stops the
    // card stood for — those that show no grant of their own, and the one whose grant the card showed — that were there
    // when the answer came in. A stop that shows another grant (it came, or changed, since) or came later was not on the card
    const carded = (r: StopRecord) => was(r) && (own(r) || !shownGrant(r) || shownGrant(r) === seen);
    if (shownGrant(s) === seen) return pressed ? (asking(s) ? own : null) : carded;
    // the grant on the card is another stop's, folded into this one: as on a check, a stop that still asks has to show
    // it. The press answers the stop that shows the grant, not the card's own stop: that one asked something else
    if (seen === null || shownGrant(s) !== null || !all.some((x) => asking(x) && shownGrant(x) === seen)) return null;
    return pressed ? (r) => shownGrant(r) === seen : carded;
  }
  // words to a check: the grant seen has to be still asked, and they answer the stops that were there showing no grant or
  // that grant (an empty grant offers none) — a stop showing another grant (or the same stop, reported again with another) was not what the card showed
  if (seen !== null && !reduceStops(records).some((s) => asking(s) && shownGrant(s) === seen)) return null;
  if (!pressed) return (r) => was(r) && (!shownGrant(r) || shownGrant(r) === seen);
  return (r) => shownGrant(r) === seen;
}
