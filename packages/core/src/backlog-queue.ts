/**
 * The backlog queue: the PBIs the person chose to implement, in order, across the workspaces. One row of
 * `settings` (`QUEUE_KEY`), not part of `Settings`, so a settings PATCH and a queue PUT do not write over each other.
 */
import { BacklogQueue, type BacklogQueueEnded, type BacklogQueueEntry, type BacklogQueueInput, type BacklogQueuePlace } from "@switchboard/protocol";
import type { Db } from "./db.ts";

export const QUEUE_KEY = "backlogQueue";

/** How many of the PBIs that left the queue are kept. */
export const ENDED_KEEP = 20;

export const EMPTY_QUEUE: BacklogQueue = { enabled: false, concurrency: 1, items: [], limits: {}, ended: [], lastNote: null, lastNoteAt: null, stall: null };

const keyOf = (e: BacklogQueueEntry) => `${e.workspaceId}#${e.number}`;

/** The stored queue; none, or a row that does not parse, reads as the empty, disabled queue. */
export function readQueue(db: Db): BacklogQueue {
  const parsed = BacklogQueue.safeParse(db.getSetting<unknown>(QUEUE_KEY, null));
  return parsed.success ? parsed.data : EMPTY_QUEUE;
}

/** The entries in order, each PBI once (the first one stays). */
const unique = (items: BacklogQueueEntry[]): BacklogQueueEntry[] => {
  const seen = new Set<string>();
  return items.filter((e) => !seen.has(keyOf(e)) && seen.add(keyOf(e)));
};

const withEnded = (ended: BacklogQueueEnded[], add: BacklogQueueEnded[]): BacklogQueueEnded[] => [...add, ...ended].slice(0, ENDED_KEEP);

/**
 * The queue with `place` applied. The named entries (each once; a queued one that `running` answers for stays where it
 * is) go to the first or the last place, in the order named; the other entries keep their order. The places of the
 * queued entries that are running stay as they are, and the rest fill the other places in order. A named entry not
 * queued yet is added like any other named one, running or not. Drops nothing.
 */
export function placeEntries(items: BacklogQueueEntry[], place: BacklogQueuePlace, running: (e: BacklogQueueEntry) => boolean): BacklogQueueEntry[] {
  const queued = new Set(items.map(keyOf));
  const named = unique(place.entries).filter((e) => !(queued.has(keyOf(e)) && running(e)));
  const namedKeys = new Set(named.map(keyOf));
  const waiting = items.filter((e) => !running(e) && !namedKeys.has(keyOf(e)));
  const order = place.at === "first" ? [...named, ...waiting] : [...waiting, ...named];
  const fill = order[Symbol.iterator]();
  const out: BacklogQueueEntry[] = [];
  for (const e of items) {
    if (running(e)) out.push(e);
    else {
      const slot = fill.next();
      if (!slot.done) out.push(slot.value);
    }
  }
  return [...out, ...fill];
}

/**
 * The queue after `input` (the fields left out stay), stored. An entry dropped from `items` goes to `ended` as
 * "removed", with its title from `titleOf` (the number when not known). `add` appends the entries not queued yet, in the
 * order sent, and drops nothing. `place` moves the named entries (placeEntries, with `running`) and drops nothing.
 */
export function saveQueue(db: Db, input: BacklogQueueInput, titleOf: (e: BacklogQueueEntry) => string | null = () => null, now = Date.now(), running: (e: BacklogQueueEntry) => boolean = () => false): BacklogQueue {
  const before = readQueue(db);
  const items = input.place ? placeEntries(before.items, input.place, running) : input.items ? unique(input.items) : input.add ? unique([...before.items, ...input.add]) : before.items;
  const kept = new Set(items.map(keyOf));
  const removed = before.items.filter((e) => !kept.has(keyOf(e))).map((e): BacklogQueueEnded => ({ ...e, title: titleOf(e) ?? `#${e.number}`, at: now, reason: "removed" }));
  const enabled = input.enabled ?? before.enabled;
  // a queue turned on or off starts its stall afresh: the time it could start nothing is counted while it is enabled
  const stall = enabled === before.enabled ? before.stall : null;
  const queue: BacklogQueue = { ...before, enabled, concurrency: input.concurrency ?? before.concurrency, items, limits: input.limits ?? before.limits, ended: withEnded(before.ended, removed), stall };
  db.setSetting(QUEUE_KEY, queue);
  return queue;
}

/**
 * The queue without the PBIs closed since: an entry `closed` answers a title for goes to `ended` as "closed". Only what
 * the stored Issue says (closed) counts — an entry not stored or not read now stays. Returns the same object when
 * nothing moved.
 */
export function pruneClosed(queue: BacklogQueue, closed: (e: BacklogQueueEntry) => { title: string } | null, now = Date.now()): BacklogQueue {
  const gone = queue.items.flatMap((e) => {
    const c = closed(e);
    return c ? [{ e, title: c.title }] : [];
  });
  if (!gone.length) return queue;
  const goneKeys = new Set(gone.map((g) => keyOf(g.e)));
  return {
    ...queue,
    items: queue.items.filter((e) => !goneKeys.has(keyOf(e))),
    ended: withEnded(queue.ended, gone.map(({ e, title }) => ({ ...e, title, at: now, reason: "closed" as const }))),
  };
}

/**
 * The queue with each request that its 計画 Task made PBIs of taken out and those PBIs put in its place, in the order
 * `derivedOf` gives them (`numbers`, made in order), in the request's workspace. The request goes to `ended` as
 * "derived", with `title`. An entry `derivedOf` answers null for, or with no PBI, stays. A PBI already queued stays
 * where it is first (`unique`). A PBI the person took out (`ended` as "removed") is not put back, so a request whose
 * PBIs were all taken out goes with none of them. Returns the same object when nothing moved.
 */
export function withDerived(queue: BacklogQueue, derivedOf: (e: BacklogQueueEntry) => { title: string; numbers: number[] } | null, now = Date.now()): BacklogQueue {
  const ended: BacklogQueueEnded[] = [];
  const removed = new Set(queue.ended.filter((x) => x.reason === "removed").map(keyOf));
  const items = unique(
    queue.items.flatMap((e) => {
      const d = derivedOf(e);
      if (!d || !d.numbers.length) return [e];
      ended.push({ workspaceId: e.workspaceId, number: e.number, title: d.title, at: now, reason: "derived" });
      return d.numbers.map((number) => ({ workspaceId: e.workspaceId, number })).filter((x) => !removed.has(keyOf(x)));
    }),
  );
  return ended.length ? { ...queue, items, ended: withEnded(queue.ended, ended) } : queue;
}

/** Keeps what the queue's last start decided, on the queue as stored now; and its stall when given (left out, it stays). */
export function noteQueue(db: Db, lines: string[], now = Date.now(), stall?: BacklogQueue["stall"]): BacklogQueue {
  const before = readQueue(db);
  const queue = { ...before, lastNote: lines.join("\n"), lastNoteAt: now, stall: stall === undefined ? before.stall : stall };
  db.setSetting(QUEUE_KEY, queue);
  return queue;
}
