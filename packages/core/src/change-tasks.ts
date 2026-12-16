/**
 * Which Tasks a local change (or a pull request) closes, and the mark a local merge leaves on its change. Shared by the
 * merge (scripts/local-merge.ts closes these Tasks), the GitHub report (scripts/forge-resync-report.ts), the app's pages
 * (which link a change to its Tasks) and the Issue sync (scripts/task-paths.ts re-exports `linkedIssues`). No imports:
 * the merge gate reads through this file too.
 */

const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #(\d+)|^Backlog-Task: (\d+)\s*$/gim;
const BACKLOG_TASK = /^Backlog-Task: (\d+)\s*$/gm;

/** The Issues a PR is linked to: its body's `Closes #n` (close / fix / resolve and their -s / -d forms) or the line `Backlog-Task: n` of a backlog kept in Switchboard (no `#n`, it would be a GitHub Issue), and its branch `sb/<n>-`. */
export function linkedIssues(pr: { body: string | null; headRefName: string | null }): number[] {
  const linked = [...(pr.body ?? "").matchAll(CLOSES)].map((m) => Number(m[1] ?? m[2]));
  const branch = /^sb\/(\d+)-/.exec(pr.headRefName ?? "");
  if (branch) linked.push(Number(branch[1]));
  return linked;
}

/** The record local-merge leaves on a change it merged: the commits `base..tip` are that change's, as judged. */
export const LOCAL_MERGE = /^\[local-merge\] merged ([0-9a-f]{40}) base=([0-9a-f]{40})\b/;
export const localMergeMark = (tip: string, base: string) => `[local-merge] merged ${tip} base=${base}`;

/** The Tasks a change closes: its body's `Closes #n` and `Backlog-Task: n`, and its branch `sb/<n>-`; not itself. Sorted, once each. */
export function changeTasksOf(n: number, body: string, head: string): number[] {
  const all = [...linkedIssues({ body, headRefName: head }), ...[...body.matchAll(BACKLOG_TASK)].map((m) => Number(m[1]))];
  return [...new Set(all)].filter((x) => x !== n).sort((a, b) => a - b);
}
