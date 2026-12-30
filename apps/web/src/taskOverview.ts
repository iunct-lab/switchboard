import { isWorkingStatus, type BacklogAction, type OverviewChild, type OverviewNotable, type StoredTaskSummary, type Task, type TaskOverview } from "@switchboard/protocol";
import { fmtDuration } from "./evals.ts";
import { t } from "./i18n.ts";
import { backlog as backlogMsg } from "./i18n/backlog.ts";
import { task as m } from "./i18n/task.ts";
import { jstClock } from "./time.ts";

/** An unchecked criterion line beyond this many is folded into 開く. */
export const UNCHECKED_SHOWN = 3;
/** A Task that is working is read again this often while the tab is open. */
export const RELOAD_MS = 60_000;
/** After a change of state, the tab keeps reading this long: the summary of a turn that just ended is saved after the change. */
export const SETTLE_MS = 3 * 60_000;

export type ChildMark = "done" | "now" | "todo";

const markOf = (c: OverviewChild): ChildMark => (c.closed ? "done" : c.current ? "now" : "todo");
const markWord = (k: ChildMark) => (k === "done" ? t(m.ovDone) : k === "now" ? t(m.ovCurrent) : t(m.ovTodo));
const pullWord = (p: OverviewChild["pulls"][number]) => t(p.state === "OPEN" ? m.ovPullOpen : p.state === "MERGED" ? m.ovPullMerged : m.ovPullClosed, { n: p.number });
type NotableKind = OverviewNotable["kind"] | "switch";
const kindWord = (k: NotableKind) => t(k === "switch" ? m.ovKindSwitch : k === "stop" ? m.ovKindStop : k === "denied" ? m.ovKindDenied : k === "error" ? m.ovKindError : k === "user" ? m.ovKindUser : m.ovKindToolFailures);

const HOUR = 3_600_000;
/** An "HH:MM" the summary wrote (JST) as the latest such time not after `ref` (a minute of slack); null = not a clock time. */
export function clockToTs(at: string, ref: number): number | null {
  const x = /^(\d{1,2}):(\d{2})$/.exec(at.trim());
  if (!x || Number(x[1]) > 23 || Number(x[2]) > 59) return null;
  const dayStart = Math.floor((ref + 9 * HOUR) / (24 * HOUR)) * 24 * HOUR - 9 * HOUR;
  const cand = dayStart + Number(x[1]) * HOUR + Number(x[2]) * 60_000;
  return cand > ref + 60_000 ? cand - 24 * HOUR : cand;
}

export type NotableRow = { key: string; time: string; kind: NotableKind; kindWord: string; text: string; from: "record" | "summary"; fromWord: string };

/**
 * The record's notable lines and the summary's changes of course in one list by time. A change with no time the summary
 * gave (or one that is not a clock time) goes last, in the order it was written. Each row says where it came from.
 */
export function mergedNotable(o: TaskOverview, now: number): NotableRow[] {
  const rec = o.notable.map((n) => ({ ts: n.ts as number | null, row: { key: `r${n.seq}`, time: jstClock(n.ts, now), kind: n.kind as NotableKind, kindWord: kindWord(n.kind), text: n.text, from: "record" as const, fromWord: t(m.ovFromRecord) } }));
  const sum = (o.summary?.summary?.changes ?? []).map((c, i) => {
    const ts = clockToTs(c.at, o.summary!.at);
    return { ts, row: { key: `s${i}`, time: ts !== null ? jstClock(ts, now) : c.at, kind: "switch" as const, kindWord: kindWord("switch"), text: c.text, from: "summary" as const, fromWord: t(m.ovFromSummary) } };
  });
  const timed = [...rec, ...sum.filter((x) => x.ts !== null)].sort((a, b) => a.ts! - b.ts!);
  return [...timed, ...sum.filter((x) => x.ts === null)].map((x) => x.row);
}

/** Who wrote the summary and when it read to, and how far the record has gone since. */
export function summaryStamp(s: StoredTaskSummary, sinceSummary: number, now: number): { by: string; since: string | null } {
  const time = t(m.ovSummaryAt, { time: jstClock(s.at, now) });
  return { by: [s.by?.model || s.by?.runner, time].filter(Boolean).join(" · "), since: sinceSummary > 0 ? t(m.ovSummarySince, { n: sinceSummary }) : null };
}

/** Why the last try failed, in words; null = it did not. */
export function summaryFailure(s: StoredTaskSummary | null): string | null {
  return s?.error ? t(m.ovSummaryFailed, { reason: s.error }) : null;
}

/** The line under 「作り直す」 when the daemon made nothing because no record is new since the summary; null = it made one. */
export function unchangedMessage(o: { unchanged?: boolean }): string | null {
  return o.unchanged ? t(m.ovSummaryUnchanged) : null;
}

/** What a failed or refused "要約を更新" gives back: the situation when the daemon sent it with the refusal, and the words for the person. */
export function refreshOutcome(e: unknown): { overview: TaskOverview | null; message: string } {
  const x = e as { status?: number; message?: string; body?: Partial<TaskOverview> & { error?: string } };
  if (x.status === 409) return { overview: null, message: t(m.ovSummaryBusy) };
  const overview = x.body && typeof x.body === "object" && "what" in x.body && "counts" in x.body ? (x.body as TaskOverview) : null;
  return { overview, message: t(m.ovSummaryFailed, { reason: x.body?.error ?? x.message ?? String(e) }) };
}

/** A stage in the words of the Backlog row's button. */
const actionWord = (a: BacklogAction): string =>
  t(({ "to-pbi": m.toPbi, "to-tasks": m.toTasks, complete: m.implement, check: m.checkStatus, close: backlogMsg.close, direct: m.direct } satisfies Record<BacklogAction, unknown>)[a]);

/** The line at the head of 「何の Task か」, in the words around the Issue's number (`number` null = it names none). */
function kindLine(o: TaskOverview): { before: string; number: number | null; after: string } | null {
  const k = o.what.kind;
  if (!k) return null;
  if (k.kind === "plain") return { before: t(m.ovKindLinePlain), number: null, after: "" };
  const stored = o.what.backlog?.kind;
  // a stage whose Issue is not stored: its sort is not known
  const type = stored === "pbi" ? "PBI" : stored === "request" ? t(m.ovTypeRequest) : stored === "task" ? "Task" : "Issue";
  // `{n}` is not given, so it stays where the number goes
  const [before, after] = (k.kind === "stage" ? t(m.ovKindLineStage, { type, action: actionWord(k.action) }) : t(m.ovKindLineAbout, { type })).split("{n}");
  return { before: before!, number: k.issue, after: after! };
}

/** The Task's situation as the words and rows the 状況 tab draws: the daemon's numbers, only phrased here. */
export function overviewRows(o: TaskOverview, now: number) {
  const b = o.what.backlog;
  const checked = b ? b.criteria.filter((c) => c.checked) : [];
  const unchecked = b ? b.criteria.filter((c) => !c.checked) : [];
  const head = new Set(unchecked.slice(0, UNCHECKED_SHOWN).map((c) => c.n));
  const lines = (list: NonNullable<typeof b>["criteria"]) => list.map((c) => ({ n: c.n, checked: c.checked, text: c.text }));
  return {
    what: {
      kind: kindLine(o),
      /** The Issue's own words; with no stored Backlog, or a body without the section they are read from, the head of the first request. */
      aim: b?.aim || o.what.firstRequest,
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
    notable: mergedNotable(o, now),
    /** The summary's own fields; every text is only text. `body` null = no summary yet (or none made). */
    summary: {
      body: o.summary?.summary ?? null,
      stamp: o.summary?.summary ? summaryStamp(o.summary, o.sinceSummary, now) : null,
      failure: summaryFailure(o.summary),
    },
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
 * once. A Task that is working, or whose state changed less than `SETTLE_MS` ago: every minute. Otherwise only a change.
 */
export function shouldReload(task: Pick<Task, "status" | "statusAt">, last: OverviewRead | null, now: number): boolean {
  if (!last) return true;
  if (task.statusAt !== last.statusAt) return true;
  return (isWorkingStatus(task.status) || now - task.statusAt < SETTLE_MS) && now - last.at >= RELOAD_MS;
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
