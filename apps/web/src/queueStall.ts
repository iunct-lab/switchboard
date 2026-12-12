import type { Ask } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { home } from "./i18n/home.ts";
import type { IssueRef } from "./issueLink.ts";

/** The id every notice of a stalled backlog queue starts with (`notice:queue-stall@<since>`). */
const STALL_PREFIX = "notice:queue-stall@";

/** The notice of a stalled backlog queue among the questions, or null: at most one is listed. */
export function stallAskOf(asks: Ask[]): Ask | null {
  return asks.find((a) => a.id.startsWith(STALL_PREFIX)) ?? null;
}

/** How many of the person's rows Home's card shows; the rest are counted (the same size as the holders' top 3). */
export const STALL_PERSON_SHOWN = 3;

export type StallPersonRow = {
  text: string;
  count: string;
  badge: string | null;
  /** The PBI's Issue (the app's page), null when the PBI has no url. */
  link: IssueRef | null;
  taskId: string | null;
  /** No Task and no link to open: Home sends the person to the questions. */
  openAsks: boolean;
  workspace: { id: string; name: string } | null;
};
export type StallHolderRow = { text: string; link: IssueRef | null; workspace: { id: string; name: string } | null };

/**
 * A holder's link: an Issue (`#n …` / `Task #n …`) opens its page by the ref's number, also with no url (a backlog kept here);
 * a PR goes to its url on GitHub; nothing when there is no url to go to.
 */
function holderLink(h: { workspace: { id: string }; ref: string; url: string | null }): IssueRef | null {
  if (h.url === null) return null;
  const m = /^(?:(PR|Task) )?#(\d+)/.exec(h.ref);
  const number = m && m[1] !== "PR" ? Number(m[2]) : undefined;
  if (h.url === "" && number === undefined) return null;
  return { workspaceId: h.workspace.id, ...(number === undefined ? {} : { number }), url: h.url };
}

/**
 * The lines of a stalled queue's notice, as Home and the questions' card show them: what waits for the person
 * (`#<PBI> <label>`, its count `<n> 件待ち` apart, marked when the head moved after the person's answer; it opens its
 * Task, else its Issue) and the holders (`<ref> — <n> 件（作業中 | 作業していない）`; a place waited for has no work, so
 * no brackets). `shown` keeps that many of the person's rows and counts the rest in `more`. A row names its workspace
 * only when the rows shown (the person's kept rows and the holders) name two or more. A notice without `stall` has no lines.
 */
export function stallRows(a: Ask, opts?: { shown?: number }): { person: StallPersonRow[]; more: number; holders: StallHolderRow[] } {
  const s = a.stall;
  if (!s) return { person: [], more: 0, holders: [] };
  const kept = opts?.shown === undefined ? s.person : s.person.slice(0, opts.shown);
  const ids = new Set<string>();
  for (const r of [...kept, ...s.holders]) if (r.workspace) ids.add(r.workspace.id);
  const named = ids.size >= 2;
  const wsOf = (r: { workspace: { id: string; name: string } | null }) => (named && r.workspace ? { id: r.workspace.id, name: r.workspace.name } : null);
  const person = kept.map((p) => ({
    text: t(home.stallPersonRow, { pbi: p.pbi.number, label: p.label }),
    count: t(home.stallPersonCount, { n: p.held }),
    badge: p.headMoved ? t(home.stallHeadMoved) : null,
    link: p.url === null ? null : { workspaceId: p.workspace.id, number: p.pbi.number, url: p.url },
    taskId: p.taskId,
    openAsks: p.taskId === null && p.url === null,
    workspace: wsOf(p),
  }));
  return {
    person,
    more: s.person.length - person.length,
    holders: s.holders.map((h) => ({
      text: h.working === null ? t(home.stallHolderRow, { ref: h.ref, n: h.held }) : t(home.stallHolderRowWork, { ref: h.ref, n: h.held, work: t(h.working ? home.stallWorking : home.stallIdle) }),
      link: holderLink(h),
      workspace: wsOf(h),
    })),
  };
}

/**
 * After the limit, one more read this long past it: the browser's clock may run ahead of the daemon's. A clock ahead by
 * more than this is not covered: the open Home then shows the card on its next signal (a Task's row, a stop record) or
 * when it is opened again, not at the limit.
 */
export const STALL_RECHECK_GRACE_MS = 60_000;

/**
 * How long until the queue's stall reaches the limit and its notice is due (ms), or null when none is: the queue is
 * off or not stalled, or the stall is past the limit by more than the grace (the notice is read with the queue then).
 * Before the limit the wait ends 1 s past it; within the grace after it, once more at its end, for a browser clock that
 * runs ahead of the daemon's. `now` is taken before the read, so a read that crosses the limit still sets a clock.
 */
export function stallRecheckIn(q: { enabled: boolean; stall: { since: number } | null }, limitMs: number, now: number): number | null {
  if (!q.enabled || !q.stall) return null;
  const due = q.stall.since + limitMs;
  if (due > now) return due - now + 1000;
  if (due + STALL_RECHECK_GRACE_MS > now) return due + STALL_RECHECK_GRACE_MS - now;
  return null;
}

/** How long a read of the queue stands for the next read of the questions: the several one Task's start brings read it once. */
export const STALL_REUSE_MS = 30_000;

/** When the queue was read (`at`) and the clock it set: the time it is due (`readStall`'s wait from `at`), or null for none. */
export type StallRead = { at: number; due: number | null };

/**
 * The clock of an earlier read that still stands at `now` (ms until it is due; after a read that found no stall, until the
 * window ends, when the queue is read again), or null when the queue must be read: none yet, read `STALL_REUSE_MS` ago or more, or its clock has run out (the read that follows it is the one that
 * reads the limit again).
 */
export function stallReused(last: StallRead | null, now: number): { wait: number | null } | null {
  if (!last || now - last.at >= STALL_REUSE_MS) return null;
  // no stall then: one that begins inside the window is looked for when it ends
  if (last.due === null) return { wait: last.at + STALL_REUSE_MS - now };
  return last.due > now ? { wait: last.due - now } : null;
}

/**
 * Home's read of the stall, from the questions it has just read (`asks`): the notice when the queue is stalled and it is
 * listed, and otherwise how long until the queue is read again (`stallRecheckIn`). The limit (Settings) is read only then;
 * a failed limit read only leaves no clock, the card is still cleared. `at` is the time before the questions were read.
 */
export async function readStall(
  api: {
    backlogQueue(): Promise<{ enabled: boolean; stall: { since: number } | null }>;
    settings(): Promise<{ quotaAndResume: { queueStallMs: number } }>;
  },
  at: number,
  asks: Ask[],
): Promise<{ ask: Ask | null; wait: number | null }> {
  const q = await api.backlogQueue();
  if (!q.enabled || !q.stall) return { ask: null, wait: null };
  const ask = stallAskOf(asks);
  if (ask) return { ask, wait: null };
  const limit = await api.settings().then((s) => s.quotaAndResume.queueStallMs, () => null);
  return { ask: null, wait: limit === null ? null : stallRecheckIn(q, limit, at) };
}
