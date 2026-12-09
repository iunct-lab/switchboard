import type { BacklogItem, BacklogQueue, BacklogQueueEntry, BacklogQueueInput } from "@switchboard/protocol";

import { keyOf } from "./backlogQueue.ts";

const same = (a: BacklogQueueEntry, b: BacklogQueueEntry) => keyOf(a) === keyOf(b);
/** The entry as a selection names it: a PBI by its number (a row still waiting for its number keeps its local id). */
const entryOf = (e: BacklogQueueEntry): BacklogQueueEntry => (e.number !== null ? { workspaceId: e.workspaceId, number: e.number } : { workspaceId: e.workspaceId, number: null, localId: e.localId });

/** Whether a row can be selected: an open PBI, not a decision card (a question to answer, not something to push forward); or a request at its stage (the queue takes it). */
export const selectable = (item: BacklogItem): boolean => (item.type === "pbi" ? item.stage !== "needs-decision" : item.stage === "request");

/** `selected` (in the order chosen) with `entry` taken out when it is in, or put at the end when it is not. Compared by workspace and number. */
export function toggleSelected(selected: BacklogQueueEntry[], entry: BacklogQueueEntry): BacklogQueueEntry[] {
  return selected.some((e) => same(e, entry)) ? selected.filter((e) => !same(e, entry)) : [...selected, entryOf(entry)];
}

/**
 * What 「先頭へ」「末尾へ」「先頭に入れる」「末尾に入れる」 send: the selected entries the queue has, in the queue's order, then
 * the selected ones it does not have, in the order chosen. The server puts them (`place`); nothing else is sent, so what
 * another writer put in since the queue was read stays. Compared by workspace and number.
 */
export const queuePlaceInput = (queue: BacklogQueue, selected: BacklogQueueEntry[], at: "first" | "last"): BacklogQueueInput => {
  const queued = queue.items.filter((q) => selected.some((e) => same(e, q)));
  const outside = selected.filter((e) => !queue.items.some((q) => same(q, e)));
  // the queue's own rows go as they are (an `auto` row keeps it, and a row waiting for its number its local id)
  return { place: { entries: [...queued, ...outside], at } };
};

/** Whether every selected entry is a row of the queue that is waiting (no stage Task running on it): the bar then moves or takes them out. */
export const allWaiting = (queue: BacklogQueue, items: BacklogItem[], selected: BacklogQueueEntry[]): boolean =>
  selected.length > 0 && selected.every((e) => queue.items.some((q) => same(q, e)) && !items.some((i) => same(i, e) && i.activeTaskId));

/** The selection to show after an add that failed: the entries sent, in the order chosen, then what is selected now that was not sent. Compared by workspace and number. */
export const selectedAfterFailure = (sent: BacklogQueueEntry[], selected: BacklogQueueEntry[]): BacklogQueueEntry[] => [...sent.map(entryOf), ...selected.filter((e) => !sent.some((s) => same(s, e))).map(entryOf)];

/** The rows as a selection, in the same order. */
export const selectedOf = (items: BacklogItem[]): BacklogQueueEntry[] => items.map(entryOf);

/** The selection without what the list no longer has (a PBI closed since it was chosen) or no longer lets be chosen (it now waits for a decision: its row has no box to untick). */
export const keepOpen = (selected: BacklogQueueEntry[], items: BacklogItem[]): BacklogQueueEntry[] => {
  const kept = selected.filter((e) => items.some((i) => same(i, e) && selectable(i)));
  return kept.length === selected.length ? selected : kept;
};

/** The selected entries as the list's rows, in the order chosen (what the list no longer has is left out). */
export const rowsOf = (selected: BacklogQueueEntry[], items: BacklogItem[]): BacklogItem[] => selected.flatMap((e) => items.find((i) => same(i, e)) ?? []);

/** Whether two lists of rows are the same PBIs in the same order (what a confirmation showed against what is chosen now). */
export const sameRows = (a: BacklogQueueEntry[], b: BacklogQueueEntry[]): boolean => a.length === b.length && a.every((e, i) => same(e, b[i]!));
