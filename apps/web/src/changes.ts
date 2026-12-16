import type { Backlog, BacklogIssueDetail } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { common } from "./i18n/common.ts";
import { backlog as m } from "./i18n/backlog.ts";

/**
 * What the screen shows of a local change: the marks of its comments, for display only (the screen does not judge: merge-gate
 * reads the app's job records, not these marks). `LOCAL_CI_RESULT` is the pattern of scripts/local-ci.ts: that module runs git and
 * cannot go in the web bundle, so it is written here and changes.test.ts holds them equal. `RECHECK_PASS`'s kinds are held equal to merge-gate's `RECHECK_KINDS` by the same test; `REVIEW` is the screen's alone.
 */
export const LOCAL_CI_RESULT = /^\[local-ci\] (pass|fail) ([0-9a-f]{40}) base=([0-9a-f]{40})(?=\s|$)/;
export const RECHECK_PASS = /^\[recheck\] (security:docs|security:tests|security:gate-support|responsibility|rescue|design-rules) pass ([0-9a-f]{40})\b/;
/** A main review: the other runner's. */
export const REVIEW = /^\[(codex|claude)\] review/;

export interface ChangeMarks {
  /** The newest main review: who and when; null = none. */
  review: { runner: string; at: string } | null;
  /** The newest local-ci result: fail (whatever it was of, as merge-gate says it first), a pass of the head and base now, `stale` = a pass of another head or base; null = none. */
  localCi: "pass" | "fail" | "stale" | null;
  /** The recheck kinds passed for the head now. */
  rechecks: string[];
}

export function changeMarks(comments: Array<{ body: string; createdAt: string }>, refs: BacklogIssueDetail["changeRefs"]): ChangeMarks {
  const sorted = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const review = sorted.map((c) => ({ m: REVIEW.exec(c.body), at: c.createdAt })).filter((x) => x.m).at(-1);
  const ci = sorted.map((c) => LOCAL_CI_RESULT.exec(c.body)).filter((m): m is RegExpExecArray => m !== null).at(-1);
  const localCi = !ci ? null : ci[1] === "fail" ? "fail" : refs?.head === ci[2] && refs?.base === ci[3] ? "pass" : "stale";
  const rechecks = [...new Set(sorted.flatMap((c) => {
    const m = RECHECK_PASS.exec(c.body);
    return m && refs?.head && m[2] === refs.head ? [m[1]!] : [];
  }))];
  return { review: review ? { runner: review.m![1]!, at: review.at } : null, localCi, rechecks };
}

/** 開いている / マージ済み / 閉じた (closed without a merge). */
export function changeStateLabel(change: Pick<Backlog["changes"][number], "state" | "mergeCommit">): string {
  return change.state === "OPEN" ? t(common.changeOpen) : change.mergeCommit ? t(common.changeMerged) : t(common.changeClosed);
}

/** A sha's first 7, or なし. */
export const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : t(common.shaNone));

/** A merged change's `reviewed → merged` (7 digits each; なし for one merged before the head was kept): the head that was judged, and the commit it became on the base. null = not merged. */
export function mergedPair(change: { mergeCommit: string | null; reviewedHead: string | null }): string | null {
  return change.mergeCommit ? `${short(change.reviewedHead)} → ${short(change.mergeCommit)}` : null;
}

/**
 * The 「変更」 line of a workspace that keeps its changes in the app: what a send would send, or why it cannot be sent (origin's
 * main moved elsewhere). null = nothing unsent, or the setting is off. The sha of origin is the one this machine last knew.
 */
export function unsentLine(unsent: Backlog["syncs"][number]["unsent"]): string | null {
  if (!unsent) return null;
  const sha = { local: short(unsent.local), origin: short(unsent.origin) };
  if (unsent.diverged) return t(m.unsentDiverged, sha);
  return unsent.commits > 0 ? t(m.unsentCommits, { n: unsent.commits, ...sha }) : null;
}
