import { isWorkingStatus, type OverviewChild, type OverviewNotable, type Task, type TaskOverview } from "@switchboard/protocol";
import { fmtDuration } from "./evals.ts";
import { t } from "./i18n.ts";
import { task as m } from "./i18n/task.ts";
import { jstClock } from "./time.ts";

/** An unchecked criterion line beyond this many is folded into 開く. */
export const UNCHECKED_SHOWN = 3;
/** A Task that is working is read again this often while the tab is open. */
export const RELOAD_MS = 60_000;

export type ChildMark = "done" | "now" | "todo";

const markOf = (c: OverviewChild): ChildMark => (c.closed ? "done" : c.current ? "now" : "todo");
const markWord = (k: ChildMark) => (k === "done" ? t(m.ovDone) : k === "now" ? t(m.ovCurrent) : t(m.ovTodo));
const pullWord = (p: OverviewChild["pulls"][number]) => t(p.state === "OPEN" ? m.ovPullOpen : p.state === "MERGED" ? m.ovPullMerged : m.ovPullClosed, { n: p.number });
const kindWord = (k: OverviewNotable["kind"]) => t(k === "stop" ? m.ovKindStop : k === "denied" ? m.ovKindDenied : k === "error" ? m.ovKindError : k === "user" ? m.ovKindUser : m.ovKindToolFailures);

/** The Task's situation as the words and rows the 状況 tab draws: the daemon's numbers, only phrased here. */
export function overviewRows(o: TaskOverview, now: number) {
  const b = o.what.backlog;
  const checked = b ? b.criteria.filter((c) => c.checked) : [];
  const unchecked = b ? b.criteria.filter((c) => !c.checked) : [];
  const head = new Set(unchecked.slice(0, UNCHECKED_SHOWN).map((c) => c.n));
  const lines = (list: NonNullable<typeof b>["criteria"]) => list.map((c) => ({ n: c.n, checked: c.checked, text: c.text }));
  return {
    what: {
      /** The Issue's own words; with no stored Backlog, the head of the first request. */
      aim: b ? b.aim : o.what.firstRequest,
      /** One line saying the stored value is missing (the Task runs an Issue but none is stored); null = nothing to say. */
      note: !b && o.what.backlogMissing ? t(m.ovNoBacklog) : null,
      storedAt: b?.fetchedAt != null ? t(m.ovStoredAt, { time: jstClock(b.fetchedAt, now) }) : null,
      children: (b?.children ?? []).map((c) => {
        const mark = markOf(c);
        return {
          number: c.number,
          title: c.title,
          mark,
          markWord: markWord(mark),
          pulls: c.pulls.map(pullWord),
          touched: c.firstAt === null || c.lastAt === null ? t(m.ovNotTouched) : t(m.ovTouched, { first: jstClock(c.firstAt, now), last: jstClock(c.lastAt, now) }),
        };
      }),
      criteria: b && b.criteria.length > 0
        ? {
            label: t(m.ovCriteria, { n: checked.length, m: b.criteria.length }),
            shown: lines(b.criteria.filter((c) => c.checked || head.has(c.n))),
            rest: lines(unchecked.slice(UNCHECKED_SHOWN)),
            /** Every line in the Issue's order: what the opened list shows. */
            all: lines(b.criteria),
          }
        : null,
    },
    now: o.now && {
      turn: t(m.ovTurnNow, { n: o.now.turn }),
      tool: o.now.lastTool ? `${o.now.lastTool.name} ${o.now.lastTool.summary}`.trim() : null,
      said: o.now.lastSaid?.text ?? null,
    },
    notable: o.notable.map((n) => ({ key: n.seq, time: jstClock(n.ts, now), kind: n.kind, kindWord: kindWord(n.kind), text: n.text })),
    counts: [
      [t(m.ovCountTurns), String(o.counts.turns)],
      [t(m.ovCountTools), String(o.counts.tools)],
      [t(m.ovCountFailures), String(o.counts.toolFailures)],
      [t(m.ovCountElapsed), fmtDuration(o.counts.elapsedMs)],
      [t(m.ovCountWaited), fmtDuration(o.counts.waitedMs)],
      [t(m.ovCountStops), String(o.counts.stops)],
      [t(m.ovCountDenials), String(o.counts.denials)],
    ] as Array<[string, string]>,
    turns: o.turns.map((x) => ({
      n: x.n,
      span: x.endedAt === null ? `${jstClock(x.startedAt, now)} – ${t(m.ovRunning)}` : `${jstClock(x.startedAt, now)} – ${jstClock(x.endedAt, now)}`,
      running: x.endedAt === null,
      tools: t(m.ovTurnTools, { n: x.tools }),
      request: x.request,
      // a turn that ended in a stop carries the reason as its result; an error or abort without words says so
      result: x.result || (x.endedBy === "error" ? t(m.ovEndError) : x.endedBy === "aborted" ? t(m.ovEndAborted) : ""),
    })),
  };
}

/** What the last read of the tab saw: when it was read, and the status time it was read at. */
export interface OverviewRead { at: number; statusAt: number }

/**
 * Read the overview again? Never read yet, or the Task's state changed since (it stopped, started, was answered): at
 * once. A Task that is working: every minute. A Task that is not: only a change.
 */
export function shouldReload(task: Pick<Task, "status" | "statusAt">, last: OverviewRead | null, now: number): boolean {
  if (!last) return true;
  if (task.statusAt !== last.statusAt) return true;
  return isWorkingStatus(task.status) && now - last.at >= RELOAD_MS;
}

/**
 * Reads one Task's overview when `shouldReload` says so, one read at a time. A read counts as done only when its answer
 * is taken: an answer that comes after `drop` (the tab was hidden) is thrown away and a failed read is not counted, so
 * both are read again on the next call.
 */
export class OverviewReader {
  private last: OverviewRead | null = null;
  private gen = 0;
  private busy = false;
  constructor(private readonly fetch: () => Promise<TaskOverview>) {}

  /** Throw away the answers still on their way. */
  drop(): void {
    this.gen++;
    this.busy = false;
  }

  read(task: Pick<Task, "status" | "statusAt">, now: number, take: (o: TaskOverview) => void, fail: (e: unknown) => void): void {
    if (this.busy || !shouldReload(task, this.last, now)) return;
    const gen = this.gen;
    this.busy = true;
    this.fetch().then(
      (o) => {
        if (gen !== this.gen) return;
        this.busy = false;
        this.last = { at: now, statusAt: task.statusAt };
        take(o);
      },
      (e) => {
        if (gen !== this.gen) return;
        this.busy = false;
        fail(e);
      },
    );
  }
}
