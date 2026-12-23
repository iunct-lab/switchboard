import type { Ask, HolderOwner, StallRow } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { common } from "./i18n/common.ts";
import { home } from "./i18n/home.ts";
import { waitSpan } from "./taskList.ts";
import type { IssueRef } from "./issueLink.ts";

/** The id every notice of a stalled backlog queue starts with (`notice:queue-stall@<since>`). */
const STALL_PREFIX = "notice:queue-stall@";

/** The notice of a stalled backlog queue among the questions, or null: at most one is listed. */
export function stallAskOf(asks: Ask[]): Ask | null {
  return asks.find((a) => a.id.startsWith(STALL_PREFIX)) ?? null;
}

/** How many rows Home's card shows; the rest are counted. */
export const STALL_ROWS_SHOWN = 3;

export type StallRowView = {
  /** `#<PBI> <title>` of what an owner holds with; with no owner, what holds (its ref). */
  title: string;
  /** The owner's lane word and how long it has been in it; null with no owner. */
  state: string | null;
  since: string | null;
  /** What holds (`PR #1239`, then `#1237` after another PR), each opening where it is; empty when the title is the ref. */
  refs: Array<{ text: string; href: IssueRef | null }>;
  count: string;
  badge: string | null;
  /** The button's words. */
  action: string;
  /** Where the button goes: the Task `taskId`, else the page `href`, else the questions (`openAsks`), else no button. */
  taskId: string | null;
  href: IssueRef | null;
  openAsks: boolean;
  workspace: { id: string; name: string } | null;
};

const LANE: Record<HolderOwner["state"], keyof typeof common> = { needs: "laneNeeds", active: "laneActive", waits: "laneWaits", ended: "laneEnded" };

/** How an owner is worded wherever it holds something: its lane word, how long it has been in it, and its button's words. */
export function ownerWords(owner: Pick<HolderOwner, "state" | "since">, now: number): { state: string; since: string; action: string } {
  return { state: t(common[LANE[owner.state]]), since: waitSpan(now - owner.since), action: t(owner.state === "needs" ? home.stallGoAsk : home.stallOpen) };
}

/**
 * A ref's link: an Issue (`#n …` / `Task #n …`) opens its page by the ref's number, also with no url (a backlog kept here);
 * a PR goes to its url on GitHub; nothing when there is no url to go to.
 */
export function holderLink(h: { workspace: { id: string }; ref: string; url: string | null }): IssueRef | null {
  if (h.url === null) return null;
  const m = /^(?:(PR|Task|Issue) )?#(\d+)/.exec(h.ref);
  const number = m && m[1] !== "PR" ? Number(m[2]) : undefined;
  if (h.url === "" && number === undefined) return null;
  return { workspaceId: h.workspace.id, ...(number === undefined ? {} : { number }), url: h.url };
}

/**
 * Where a row's button goes. A row with an owner opens that Task; but a `## 判断待ち` (`decision:`) is asked on the Issue,
 * so unless its owner is the one that needs the person (its Task has often ended) the row opens the PBI's page, where
 * the question is. Other questions are answered in their Task. With no owner: the PBI's page for a question, else the ref's.
 */
function destination(r: StallRow): Pick<StallRowView, "taskId" | "href" | "openAsks"> {
  const elsewhere = r.askId !== null && r.askId.startsWith("decision:") && r.owner?.state !== "needs";
  if (r.owner && !elsewhere) return { taskId: r.owner.taskId, href: null, openAsks: false };
  const ref = r.refs[0];
  const href = r.askId !== null
    ? r.pbi && { workspaceId: r.workspace.id, number: r.pbi.number, url: r.pbi.url }
    : ref ? holderLink({ workspace: r.workspace, ref: ref.ref, url: ref.url }) : null;
  return { taskId: null, href, openAsks: r.askId !== null && href === null };
}

/**
 * The rows of a stalled queue's notice, as Home and the questions' card show them: one per owner of what holds the queue,
 * in the order the daemon gives (the most held first). `shown` keeps that many and counts the rest in `more`. A row names
 * its workspace only when the rows shown name two or more. A notice without `stall` has no rows.
 */
export function stallRows(a: Ask, opts?: { shown?: number; now?: number }): { rows: StallRowView[]; more: number } {
  const all = a.stall?.rows ?? [];
  const kept = opts?.shown === undefined ? all : all.slice(0, opts.shown);
  const named = new Set(kept.map((r) => r.workspace.id)).size >= 2;
  const now = opts?.now ?? Date.now();
  const rows = kept.map((r): StallRowView => {
    const first = r.refs[0]?.ref ?? "";
    // with no owner the title is the ref; a question's own `#<PBI>` is named with the PBI's title
    const title = r.owner
      ? r.pbi ? `#${r.pbi.number} ${r.pbi.title}` : r.owner.title
      : r.pbi && first === `#${r.pbi.number}` ? `${first} ${r.pbi.title}` : first;
    const words = r.owner ? ownerWords(r.owner, now) : null;
    return {
      title,
      state: words?.state ?? null,
      since: words?.since ?? null,
      refs: r.owner
        ? r.refs.map((x, i) => ({
            text: x.ref.startsWith("PR ") && r.refs[i - 1]?.ref.startsWith("PR ") ? x.ref.slice(3) : x.ref,
            href: holderLink({ workspace: r.workspace, ref: x.ref, url: x.url }),
          }))
        : [],
      count: t(home.stallOwnerHeld, { n: r.held }),
      badge: r.headMoved ? t(home.stallHeadMoved) : null,
      action: words?.action ?? t(home.stallOpen),
      ...destination(r),
      workspace: named ? r.workspace : null,
    };
  });
  return { rows, more: all.length - rows.length };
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
