/**
 * A local change's diff, read from its checkout when its page is opened (`GET /api/backlog/:number?change=1&diff=1`). Nothing
 * is kept: an open or unmerged change is the branch against where its base is (`git diff base...head`); a merged one is what
 * its merge record names (`[local-merge] merged <tip> base=<base>`, change-tasks.ts), `base tip`, so the diff stays the
 * change's after the branch is gone or the base moved on. Read-only: no fetch, no write to the repository.
 */
import type { BacklogChange, BacklogCommentData, ChangeDiff } from "@switchboard/protocol";
import { LOCAL_MERGE } from "./change-tasks.ts";
import { branchTip } from "./backlog-local.ts";
import { landedTip } from "./landing.ts";

/** A file with more changed lines than this is sent folded (the screen folds it; the patch is still sent). */
export const FOLD_LINES = 500;

/**
 * The changed files as `git diff -z --numstat` lists them: the path (the new side), the old path of a rename, the added and
 * removed lines (0 for a binary file). The names are git's own bytes, NUL-separated and never quoted, read as UTF-8 (a name
 * that is not valid UTF-8 shows replacement characters).
 */
export function parseNumstat(text: string): Array<{ path: string; oldPath: string | null; additions: number; deletions: number }> {
  const parts = text.split("\0");
  const out: Array<{ path: string; oldPath: string | null; additions: number; deletions: number }> = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]!);
    if (!m) continue;
    const count = (v: string) => (v === "-" ? 0 : Number(v));
    // a rename leaves the name empty here and gives the old and the new path as the next two fields
    if (m[3] === "") {
      out.push({ path: parts[i + 2] ?? "", oldPath: parts[i + 1] ?? "", additions: count(m[1]!), deletions: count(m[2]!) });
      i += 2;
    } else out.push({ path: m[3]!, oldPath: null, additions: count(m[1]!), deletions: count(m[2]!) });
  }
  return out;
}

/** The status letter of each changed file as `git diff -z --raw` lists them (`M`, `A`, `D`, `R`, `T`…), in git's order. */
export function rawStatuses(text: string): string[] {
  // a record is `:<modes> <shas> <status>` then its path (two paths for a rename or a copy), each field ending in NUL: read
  // in that order, so a path that starts with `:` is a path, not a record
  const fields = text.split("\0");
  const out: string[] = [];
  for (let i = 0; i < fields.length && fields[i] !== ""; ) {
    const status = fields[i]!.split(" ").at(-1)!.charAt(0);
    out.push(status);
    i += status === "R" || status === "C" ? 3 : 2;
  }
  return out;
}

/**
 * The per-file parts of a `git diff --patch` output, paired with its files: a part starts at a line `diff --git ` (a line
 * of a file's content never starts so: a hunk's lines start with ` `, `+`, `-` or `\`; a name with a line break is quoted).
 * git prints the files in one order for `--raw`, `--numstat` and `--patch`; a path whose type changed (`T`, such as a file
 * that became a symlink) is printed as two parts, every other file as one. Null when the parts do not add up.
 */
export function pairParts(text: string, statuses: string[]): string[] | null {
  const parts: string[][] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) parts.push([line]);
    else parts.at(-1)?.push(line);
  }
  const out: string[] = [];
  let at = 0;
  for (const status of statuses) {
    const take = status === "T" ? 2 : 1;
    if (at + take > parts.length) return null;
    out.push(parts.slice(at, at + take).flat().join("\n"));
    at += take;
  }
  return at === parts.length ? out.map((p) => p.replace(/\n$/, "")) : null;
}

/** The diff of `change` in the checkout `dir`; `comments` = the change's comments (its merge record is among them when merged). */
export async function changeDiff(dir: string, change: BacklogChange, comments: BacklogCommentData[]): Promise<ChangeDiff> {
  const fail = (error: string): ChangeDiff => ({ files: [], error });
  let range: string[];
  if (change.mergeCommit !== null) {
    // the record of the merge: the marks among the comments that name the change's merge commit as their tip. They are the
    // merge's only when they agree on one base (the merge writes one; written again it names the same pair); marks that
    // disagree (a comment in that shape written before or after the merge) give no diff, not a chosen one
    const bases = new Set(comments.map((c) => LOCAL_MERGE.exec(c.body.trim())).flatMap((m) => (m && m[1] === change.mergeCommit ? [m[2]!] : [])));
    if (bases.size === 0) return fail("マージの記録がありません");
    if (bases.size > 1) return fail("マージの記録が食い違います");
    range = [[...bases][0]!, change.mergeCommit];
  } else {
    const head = branchTip(dir, change.head);
    if (!head) return fail(`枝 ${change.head} がありません`);
    const base = landedTip(dir, change.base)?.sha;
    if (!base) return fail(`枝 ${change.base} がありません`);
    range = [`${base}...${head}`];
  }
  // three reads of the same diff, in git's one order: the statuses (--raw), the paths and counts (--numstat; names are never
  // given back to git), and the patch. A submodule is one part (`--submodule=short`, never ignored by the checkout's
  // settings). Read without blocking the daemon
  const git = async (args: string[]) => {
    const p = Bun.spawn(["git", "-C", dir, "-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=none", "--src-prefix=a/", "--dst-prefix=b/", "-M", ...args, ...range], { stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return code === 0 ? out : null;
  };
  const [raw, stat, patch] = await Promise.all([git(["-z", "--raw"]), git(["-z", "--numstat"]), git(["--patch"])]);
  if (raw === null || stat === null || patch === null) return fail("差分を読めません");
  const files = parseNumstat(stat);
  const statuses = rawStatuses(raw);
  const parts = statuses.length === files.length ? pairParts(patch, statuses) : null;
  if (!parts) return fail("差分を読めません");
  return { files: files.map((f, i) => ({ ...f, patch: parts[i]!, folded: f.additions + f.deletions > FOLD_LINES })), error: null };
}
