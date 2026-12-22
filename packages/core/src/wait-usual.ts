import { JobKind, slowDue, waitNamesCondition, type Ask, type StopRecord, type StopSummary, type Task, type TaskStopMark, type WaitRecord } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import { JOB_KEY, PROMOTED_KEY, spanText } from "./stops.ts";
import { answerableWait, siblingWaitLabels, stopsMakingWait, WAIT_KEEP_CHOICE, WAIT_KEPT_ACTION, WAIT_RETRYING_NEXT, WAIT_STOP_CHOICE, waitAnswerAction, waitAnswerNext } from "./waits.ts";

/**
 * How long each kind of wait usually takes, from the records of the ones that ended, and so which wait on a running one is
 * longer than usual. A wait is compared only with its own kind: a job the daemon ran for the Task (`jobs.kind`) or a
 * promotion (`promoted#<sha>`); a PR or an Issue is someone else's work, so what is usual for it means nothing.
 */

/** Which ended waits are compared with: those of the last 30 days, the newest 50, and a kind needs 20 of them to be compared at all. */
export const USUAL_WINDOW_MS = 30 * 86_400_000;
export const USUAL_LATEST = 50;
export const USUAL_MIN = 20;
/** A wait is longer than usual once it passes this many times the 90th percentile of its kind (3 times the median would mark one wait in three). */
export const SLOW_FACTOR = 3;

const PROMOTION = "promotion" as const;
/** What stops the Task, in one word of the screen's (`Ask.wait.unexpected.word`). */
// keyed by every job kind, so a new kind cannot go without its word
export const WORD: Record<JobKind | typeof PROMOTION, string> & Record<string, string> = { review: "見直し", "local-ci": "ローカル CI", recheck: "再チェック", "tag-ci": "タグの CI", gate: "マージ判定", outline: "全体像", "test-changed": "関係するテスト", [PROMOTION]: "昇格" };

export type WaitUsual = { medianMs: number; p90Ms: number; n: number };
type UsualEntry = NonNullable<TaskStopMark["usual"]>[number];

/** The median and the 90th percentile (nearest rank) of the spans; null when there are too few to compare with. */
export function usualOf(spans: number[]): WaitUsual | null {
  if (spans.length < USUAL_MIN) return null;
  const s = [...spans].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return { medianMs: s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2, p90Ms: s[Math.ceil(0.9 * s.length) - 1]!, n: s.length };
}

/** How long each promotion wait took (from the stop's first record with the condition unmet to the one that met it), the newest 50 that met within the window. */
function promotionSpans(records: StopRecord[]): number[] {
  const opened = new Map<string, number>();
  const done: Array<{ at: number; ms: number }> = [];
  for (const r of records)
    for (const c of r.conditions) {
      if (!PROMOTED_KEY.test(c.key)) continue;
      const k = `${r.id}\u0000${c.key}`;
      if (!c.met) opened.set(k, opened.get(k) ?? r.at);
      else if (opened.has(k)) {
        done.push({ at: r.at, ms: r.at - opened.get(k)! });
        opened.delete(k);
      }
    }
  return done.sort((a, b) => b.at - a.at).slice(0, USUAL_LATEST).map((d) => d.ms);
}

/** The usual of each kind of wait with enough records, by `jobs.kind` and `promotion`: five reads of the newest 50 jobs and one of the promotion stops. */
export function usualWaits(db: Pick<Db, "recentJobSpans" | "listPromotionStopRecords">, now: number): Map<string, WaitUsual> {
  const since = now - USUAL_WINDOW_MS;
  const out = new Map<string, WaitUsual>();
  const spans: Array<[string, number[]]> = [...JobKind.options.map((k): [string, number[]] => [k, db.recentJobSpans(k, since, USUAL_LATEST)]), [PROMOTION, promotionSpans(db.listPromotionStopRecords(since))]];
  for (const [kind, s] of spans) {
    const u = usualOf(s);
    if (u) out.set(kind, u);
  }
  return out;
}

/**
 * The newest open stop of the Task that names the condition `key` unmet: when it first did, and when the person last answered
 * 待ち続ける to that wait (0 = never). A stop resolved and reported again is a new wait, timed from its new first record, and
 * an answer from before that is not one to it; a stop resolved and not reported again names nothing.
 */
export function stopFacts(records: StopRecord[], key: string): { since: number | null; keptAt: number } {
  const open = new Map<string, { first: number; kept: number; seen: number }>();
  records.forEach((r, i) => {
    if (r.state === "resolved") {
      open.delete(r.id);
      return;
    }
    if (!r.conditions.some((c) => c.key === key && !c.met)) return;
    const o = open.get(r.id) ?? { first: r.at, kept: 0, seen: i };
    o.seen = i;
    // a job's wait is keyed by the condition, a date's by `after:<value>`, a promotion's by `<stop id>:<condition>` (`waits.ts`)
    const keys = [key, `${r.id}:${key}`, ...r.conditions.filter((c) => c.key === key).map((c) => `${key}:${c.value}`)];
    for (const k of keys) for (const a of r.actions) if (a.what === waitAnswerAction(WAIT_KEPT_ACTION, k) && a.at >= o.first) o.kept = Math.max(o.kept, a.at);
    open.set(r.id, o);
  });
  const newest = [...open.values()].sort((a, b) => b.seen - a.seen)[0];
  return { since: newest?.first ?? null, keptAt: Math.max(0, ...[...open.values()].map((o) => o.kept)) };
}

/**
 * What a stop's unmet conditions usually take, one entry per condition that is a job or a promotion of a kind with enough
 * records: `slowAt` is when the wait passes `SLOW_FACTOR` times that kind's 90th percentile (a job counts from its own
 * start, so a wait in the queue is not one), `keptAt` when the person last answered 待ち続ける to it. `stats` is read only
 * when a condition needs it, so a call with none reads nothing.
 */
export function markUsual(db: Pick<Db, "getJob">, stats: () => Map<string, WaitUsual>, conditions: Array<{ key: string; met: boolean }>, records: StopRecord[]): UsualEntry[] {
  const out: UsualEntry[] = [];
  for (const c of conditions) {
    if (c.met) continue;
    const job = JOB_KEY.exec(c.key);
    if (!job && !PROMOTED_KEY.test(c.key)) continue;
    const facts = stopFacts(records, c.key);
    const j = job ? db.getJob(Number(job[1])) : null;
    // a job that ended waits on nothing more of its own (the stop's other conditions are other waits)
    if (j && j.endedAt !== null) continue;
    const kind = job ? j?.kind : PROMOTION;
    const since = job ? j?.startedAt : facts.since;
    const u = kind === undefined ? undefined : stats().get(kind);
    if (!u || since == null) continue;
    out.push({ key: c.key, medianMs: u.medianMs, since, slowAt: since + SLOW_FACTOR * u.p90Ms, n: u.n, word: WORD[kind!], ...(facts.keptAt ? { keptAt: facts.keptAt } : {}) });
  }
  return out;
}

export type AskBase = Omit<Ask, "id" | "kind" | "needs" | "state" | "at" | "changedAt" | "reason" | "question" | "next" | "source" | "route" | "wait">;

/**
 * What an unexpected wait is, for its question: `at` (what the question follows; in the question's id), `due` (when it was
 * raised, when not `at`), the sentence, and the `cause` / `word` the screen shows.
 */
export type OddWait = { at: number; due?: number; reason: string; cause: string; word: string };

/**
 * The question for an unexpected wait of the Task's wait record `w` (`waitodd:<task>:<wait key>@<at>`), of the same form as
 * one for a wait past its limit and answered the same way. null when the person is asked on the stop already.
 */
export function oddWaitAsk(base: AskBase, t: Task, w: WaitRecord, odd: OddWait, stops: StopSummary[], asksPersonOnStop: (s: StopSummary) => boolean): Ask | null {
  const answered = answerableWait(t, w);
  const makers = answered ? stopsMakingWait(stops, w.key) : [];
  if (makers.length && makers.every(asksPersonOnStop)) return null;
  const retrying = makers.length > 0 && makers.every((s) => s.state === "retrying");
  return {
    ...base,
    blockers: [],
    id: `waitodd:${t.id}:${w.key}@${odd.at}`,
    kind: "wait",
    needs: "person",
    state: "open",
    at: odd.due ?? odd.at,
    changedAt: odd.due ?? odd.at,
    reason: odd.reason,
    question: null,
    choices: answered ? (retrying ? [WAIT_STOP_CHOICE] : [WAIT_STOP_CHOICE, WAIT_KEEP_CHOICE]) : [],
    next: answered ? (retrying ? WAIT_RETRYING_NEXT : waitAnswerNext(siblingWaitLabels(makers, w.key))) : "Task を開いて、待ち続けるか・相手を進めるか・止めるかを決める",
    source: { label: "待ちの記録", url: null, taskId: t.id },
    route: "task",
    wait: { kind: w.kind, key: w.key, unexpected: { cause: odd.cause, word: odd.word } },
  };
}

/** The question for a wait longer than usual (`slow`); null when the Task has no such wait on record. */
export function slowWaitAsk(base: AskBase, t: Task, u: UsualEntry | undefined, stops: StopSummary[], asksPersonOnStop: (s: StopSummary) => boolean, now: number): Ask | null {
  const w: WaitRecord | undefined = u && t.waits?.find((x) => waitNamesCondition(x.key, u.key));
  if (!u || !w) return null;
  // the id names the wait record's start (its stop's opening, or the last 待ち続ける), not `slowAt`, which moves with the 90th
  // percentile, so a stop that comes back after 止める is a new question; the time is measured as the usual is: a job from
  // its own start, a promotion from its stop
  return oddWaitAsk(base, t, w, { at: w.since, due: slowDue(u), reason: `想定外の待ち: ${w.label} を ${spanText(now - (u.since ?? w.since))} 待っている（ふつうは ${spanText(u.medianMs)}、直近 ${u.n} 件）`, cause: "slow", word: u.word ?? w.label }, stops, asksPersonOnStop);
}
