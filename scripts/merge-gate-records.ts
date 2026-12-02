/**
 * What the merge verdict reads of the jobs the app ran (GET /api/merge-records): CI, the main review, the attacking
 * review and the arbiter. Only a job's record counts, at the head the PR has or at one that has the PR's commits with the
 * same diff (`covers`): a comment, an argument or a mark is no part of it. These are pure functions of the jobs; the
 * caller reads the jobs (`mergeRecords`) and decides what `covers` and `moved` ask git.
 */
import type { MergeRecordJob } from "../ops-kit/src/merge-records.ts";
import type { MergeKind } from "./merge-gate.ts";
import { newestCiRecord } from "./local-ci.ts";
import { stepsNotConfirmed, type HeldSettings } from "./workspace-settings.ts";

/** A commit id as git writes it: what a record's head and base must be before they go into a git argument (anything else is no record). */
export const isSha = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);

/** Whether a job's head stands for the PR's head now: the same commit, or the PR's commits are in it with the same diff (`inPass`). */
export type Covers = (jobHead: string) => boolean | Promise<boolean>;

/** The kinds whose pass was once a command's job of kind `recheck`; the gate no longer reads them (only `review-rounds.ts` counts the old records). */
export const COMMAND_RECHECKS = ["migration", "rescue", "security:lockfile"];

/**
 * Every kind a recheck was once recorded for, the removed ones too: what a reader of old records (the rounds table, the weekly audit)
 * counts. The gate's current kinds are `RECHECK_KINDS` in merge-gate.ts; this list only grows smaller when the records it reads are gone.
 */
export const HISTORICAL_RECHECK_KINDS: readonly MergeKind[] = ["security:docs", "security:tests", "security:lockfile", "security:gate-support", "size", "responsibility", "migration", "rescue", "design-rules"];

type Review = { findings: { severity: string; path?: string; line?: number; repeat?: boolean }[]; unreadable?: unknown; rulings?: { reviewerSide?: unknown; missing?: unknown; unreadable?: unknown } };
/** The findings a review job's end recorded; none when its output had no Findings section. */
const reviewOf = (j: MergeRecordJob): Review | undefined => {
  const r = (j.result as { review?: Review } | null)?.review;
  return r && Array.isArray(r.findings) ? r : undefined;
};

/**
 * Whether a job is an arbiter's pass: a review run as `arbiter` that ended, with its rulings recorded and none on the reviewer's
 * side, no viewpoint missing and no line it could not read. A record with no rulings, or rulings of another shape, is no pass.
 */
export const arbiterPassOf = (j: MergeRecordJob): boolean => {
  const g = reviewOf(j)?.rulings;
  const none = (l: unknown) => Array.isArray(l) && l.length === 0;
  return j.kind === "review" && j.status === "pass" && j.as === "arbiter" && !!g && none(g.reviewerSide) && none(g.missing) && none(g.unreadable);
};
/** Whether a job is a passing recheck command of `kind` (old records only; the gate does not read it). */
export const commandPassOf = (j: MergeRecordJob, kind: string): boolean => j.kind === "recheck" && j.status === "pass" && j.kinds.includes(kind);

/** A review job that passed and left its findings (its output had the Findings section), by `as`, at a head the PR's head is covered by. */
async function someReview(jobs: MergeRecordJob[], covers: Covers, ok: (j: MergeRecordJob, r: Review) => boolean): Promise<boolean> {
  for (const j of jobs) {
    const r = reviewOf(j);
    if (j.kind === "review" && j.status === "pass" && r && isSha(j.head) && ok(j, r) && await covers(j.head)) return true;
  }
  return false;
}

/** The main review: a review job with no reason to be another (`as` none), or standing in for it at a usage limit (`fallback`). */
export const reviewedOf = (jobs: MergeRecordJob[], covers: Covers): Promise<boolean> => someReview(jobs, covers, (j) => j.as === null || j.as === "fallback");

/** The attacking-side review: a review job run as `attack`. */
export const attackedOf = (jobs: MergeRecordJob[], covers: Covers): Promise<boolean> => someReview(jobs, covers, (j) => j.as === "attack");

/**
 * A blocker or should-fix a review round left, with the place the round named (empty path and line 0 when it named none).
 * `unreadable`: the round had that many blocking lines its record could not keep (off the format); it stands for them.
 */
export type OpenFinding = { severity: "blocker" | "should-fix"; path: string; line: number; repeat: boolean; unreadable?: number };

/** Whether job `b` started after job `a` ended, so it could read what `a` said: the order of the request (`id`) is not that. */
const after = (b: MergeRecordJob, a: MergeRecordJob): boolean => a.endedAt !== null && b.startedAt >= a.endedAt;

/**
 * The blockers and should-fixes the main review (`main`) or the attacking review (`attack`) left open. Of this PR's review jobs
 * that passed and left their findings (at any head), a round stands until another round of the same side started after it
 * ended at the PR's head (`covers`) or at the same head as that round; the rounds that stand leave their blockers and
 * should-fixes (several when they ran at the same time). A round that does not cover the PR's head stands too, so a new head
 * that no round has read does not drop what the last round said, and a round at another commit does not drop a round's
 * findings at this head. Limit: a clean round at an older head of a direct PR stops replacing a round of a still older head
 * once a commit comes after it (the earlier findings come back until a round reads the new head).
 * A finding the round marked `repeat` (one the implementer's answer and the reviewer split on) is left out when an arbiter's
 * pass (`arbiterPassOf`) at a covered head started after that round ended; a finding that is not a repeat is never lifted by it.
 * A round whose record counts blocking lines it could not keep (`unreadable`) leaves one entry for them. None when there is no round.
 */
export async function openFindingsOf(jobs: MergeRecordJob[], covers: Covers, as: "main" | "attack"): Promise<OpenFinding[]> {
  const mine = (j: MergeRecordJob) => as === "attack" ? j.as === "attack" : j.as === null || j.as === "fallback";
  const rounds = jobs.filter((j) => j.kind === "review" && j.status === "pass" && reviewOf(j) && isSha(j.head) && mine(j)).sort((a, b) => a.id - b.id);
  // a later round replaces one only when it read the PR's head (`covers`, as `reviewedOf` asks) or the same head as that round:
  // a round from a checkout at another commit says nothing of this PR's code
  const read = new Map<string, boolean>();
  for (const r of rounds) if (!read.has(r.head!)) read.set(r.head!, await covers(r.head!));
  const standing = rounds.filter((r) => !rounds.some((s) => s !== r && after(s, r) && (read.get(s.head!) || s.head === r.head)));
  const out: OpenFinding[] = [];
  for (const round of standing) {
    const review = reviewOf(round)!;
    const open = review.findings
      .filter((f) => f.severity === "blocker" || f.severity === "should-fix")
      .map((f) => ({ severity: f.severity as OpenFinding["severity"], path: f.path ?? "", line: f.line ?? 0, repeat: f.repeat === true }));
    const arbitrated = open.some((f) => f.repeat) && await someReview(jobs, covers, (j) => arbiterPassOf(j) && after(j, round));
    out.push(...(arbitrated ? open.filter((f) => !f.repeat) : open));
    const unreadable = review.unreadable;
    if (typeof unreadable === "number" && unreadable > 0) out.push({ severity: "blocker", path: "", line: 0, repeat: false, unreadable });
  }
  return out;
}

/**
 * The recheck kinds (of `kinds`, the table's) the jobs satisfy at `head`. Every kind is read by the supervisor: an arbiter's pass
 * (`arbiterPassOf`) at a covered head lifts all of them (`_head` stays for the callers that pass it). A command's recheck job decides nothing here; the gate does not read one.
 * An arbiter's comment on the PR is no record: only the app's job is read.
 */
export async function rechecksOf(jobs: MergeRecordJob[], _head: string, covers: Covers, kinds: readonly string[]): Promise<string[]> {
  return (await someReview(jobs, covers, (j) => arbiterPassOf(j))) ? [...kinds] : [];
}

/**
 * `rechecksOf` as the gate read the records before the command rechecks were removed, for the history readers: a kind in `COMMAND_RECHECKS`
 * passes with a passing recheck job of the kind at exactly `head`; every other kind with the arbiter's pass. `rescue` needed
 * both then and needs the arbiter's pass alone now, so it counts by the arbiter's pass: every old rescue merge had it too.
 */
export async function historicalRechecksOf(jobs: MergeRecordJob[], head: string, covers: Covers, kinds: readonly string[]): Promise<string[]> {
  const arbitrated = await someReview(jobs, covers, (j) => arbiterPassOf(j));
  return kinds.filter((k) => {
    if (k === "rescue" || !COMMAND_RECHECKS.includes(k)) return arbitrated;
    return jobs.some((j) => commandPassOf(j, k) && j.head === head);
  });
}

const shortSha = (s: string) => s.slice(0, 7);

/** The newest local CI job of `pr` that left a result, and the hash of the steps it ran when they came from the workspace's settings. */
function newestCi(jobs: MergeRecordJob[], pr: number) {
  const own = jobs.filter((j) => j.pr === pr);
  const rec = newestCiRecord(own);
  if (!rec || !isSha(rec.head) || !isSha(rec.base)) return undefined;
  const hash = (own.find((j) => j.id === rec.id)?.result as { ci?: { stepsHash?: string } } | null)?.ci?.stepsHash;
  return { ...rec, stepsHash: hash ?? null };
}

/**
 * Whether the newest recorded local CI run of the stack's top `top` (the PR itself when alone) passed, with the steps the
 * person confirmed, at a head the PR's commits are in (`covers`), and with no shared file the PR touches moved on the
 * base since (`moved`); else why not. A run that left no record (from a terminal, or whose head moved before it posted) is
 * not counted. The base's tip is not compared: a conflict with another PR is mergeStateStatus's, a fault of two
 * PRs together the tag CI's.
 */
export async function ciOf(jobs: MergeRecordJob[], top: number, covers: Covers, moved: (passHead: string, passBase: string) => Promise<string[]>, held?: HeldSettings): Promise<{ pass: boolean; note?: string }> {
  const newest = newestCi(jobs, top);
  if (!newest) return { pass: false };
  if (newest.outcome !== "pass") return { pass: false, note: `一番上の PR #${top} の local-ci の最新が fail` };
  const steps = stepsNotConfirmed(newest.stepsHash, held);
  if (steps) return { pass: false, note: steps };
  if (!await covers(newest.head)) return { pass: false, note: `この PR のコミットが #${top} の pass（${shortSha(newest.head)}）に同じ差分で入っていない（一番上で回し直す）` };
  const files = await moved(newest.head, newest.base);
  if (files.length) return { pass: false, note: `#${top} の pass（${shortSha(newest.head)}）の後に、この PR の触る合流ファイルが base で進んだ: ${files.join(", ")}（最新の base に合わせて一番上で回し直す）` };
  return { pass: true };
}

/**
 * `ciOf` for a local change and a GitLab MR: the newest recorded run counts only for the head and the base's tip now (there
 * is no tag CI after the merge to catch a fault of two changes together, so a base that moved runs it again).
 */
export function ciAtTips(jobs: MergeRecordJob[], pr: number, head: string, baseTip: string, held?: HeldSettings): { pass: boolean; note?: string } {
  const newest = newestCi(jobs, pr);
  if (!newest) return { pass: false };
  if (newest.outcome !== "pass") return { pass: false, note: "local-ci の最新が fail" };
  const steps = stepsNotConfirmed(newest.stepsHash, held);
  if (steps) return { pass: false, note: steps };
  if (newest.head !== head) return { pass: false, note: `local-ci の pass（${shortSha(newest.head)}）は今の head（${shortSha(head)}）のものでない（回し直す）` };
  if (newest.base !== baseTip) return { pass: false, note: `local-ci の pass の base（${shortSha(newest.base)}）が今の base の先端（${shortSha(baseTip)}）でない（回し直す）` };
  return { pass: true };
}
