/**
 * For tests: the app's record of the tag CI jobs, as the jobs that left these Release bodies would have recorded it (the
 * commit and the result of each body's result line). The real record is `tagCiRecords`; a test that needs the record and
 * the body to disagree builds its own.
 */
import { failedIn, type FollowDeps, type TagResults } from "./tag-ci";

/** A result's line in a Release's body: pass or fail, then the tag's commit. */
export const TAG_CI_RESULT = /^\[tag-ci\] (pass|fail) ([0-9a-f]{40})(?=\s|$)/m;

export function recordsOf(bodies: () => Iterable<string | null | undefined>): TagResults {
  return async (_repo, shas) => {
    const out = new Map<string, "pass" | "fail">();
    for (const b of bodies()) {
      const m = TAG_CI_RESULT.exec(b ?? "");
      if (m && shas.includes(m[2]!)) out.set(m[2]!, m[1] as "pass" | "fail");
    }
    return out;
  };
}

/** The last result of a commit and the one before it, from the same bodies (every result line in them, in order), with the failed step and lines each was written with: what the ended jobs recorded. */
export function historyOf(bodies: () => Iterable<string | null | undefined>): FollowDeps["history"] {
  return async (_repo, sha) => {
    const all = [...bodies()].flatMap((b) => (b ?? "").split(/^## CI$/m)).flatMap((s) => {
      const m = TAG_CI_RESULT.exec(s);
      return m?.[2] === sha ? [{ result: m[1] as "pass" | "fail", failed: failedIn(s) ?? undefined }] : [];
    });
    const [last, before] = [all.at(-1), all.at(-2)];
    return { last: last?.result ?? null, before: before?.result ?? null, lastFailed: last?.failed, beforeFailed: before?.failed };
  };
}
